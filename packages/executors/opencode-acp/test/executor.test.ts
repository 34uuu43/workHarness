import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { nodeId, runId, type RunEvent, type RunRequest } from '@wh/contracts'
import { openSpawnBridge } from '../src/bridge.ts'
import { checkModel, tierFor } from '../src/config.ts'
import { AcpExecutor } from '../src/index.ts'
import { SPAWN_TOOL } from '../src/mcp.ts'

const rid = runId('r1')
const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function workspace() {
  const root = await mkdtemp(join(tmpdir(), 'wh-acp-'))
  roots.push(root)
  const node = join(root, 'nodes', 'web')
  await mkdir(join(node, 'work'), { recursive: true })
  await mkdir(join(node, 'inbox'), { recursive: true })
  await mkdir(join(node, 'out'), { recursive: true })
  await writeFile(join(node, 'brief.md'), '# 契约\n目标：核对\n', 'utf8')
  return {
    root,
    node,
    work: join(node, 'work'),
    inbox: join(node, 'inbox'),
    out: join(node, 'out'),
    agent: join(node, 'agent'),
  }
}

const request = (paths: RunRequest['paths'], depth = 0): RunRequest => ({
  runId: rid,
  nodeId: nodeId('web'),
  graph: { id: 'g' as RunRequest['graph']['id'], version: 1 },
  depth,
  paths,
  pack: { node: nodeId('web'), depth, createdAt: 0, entries: [], totalBytes: 0, manifestSha: 'x' },
  contract: { objective: '核对', format: 'markdown', boundaries: ['只读'] },
  skills: [],
  budget: { tokens: 1000, wallMs: 10_000, diskBytes: 1024 },
  env: {},
})

async function collect(
  executor: AcpExecutor,
  req: RunRequest,
  signal = new AbortController().signal,
): Promise<RunEvent[]> {
  const events: RunEvent[] = []
  for await (const event of executor.run(req, {
    signal,
    log: () => {},
    spawn: async () => ({ state: 'rejected', code: 'bad-name', message: '桩' }),
  })) {
    events.push(event)
  }
  return events
}

const fake = (root: string, mode: string, outside = resolve(tmpdir(), 'wh-acp-outside')) => ({
  command: process.execPath,
  args: [join(import.meta.dirname, 'fake-acp.mjs')],
  model: 'my_deepseek/deepseek-v4-pro',
  // 显式给 root：不给的话策略会从 work 往上数六层，Linux 上数到 `/`，什么都没法判成越界。
  root,
  env: { FAKE_MODE: mode, WH_FAKE_LOG: join(root, 'in.log'), FAKE_OUTSIDE: outside },
})

const lines = async (root: string) =>
  (await readFile(join(root, 'in.log'), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>)

describe('执行一轮', () => {
  it('set_mode 头一次被拒会自动重试，整轮照常完成', async () => {
    const { root, work, inbox, out } = await workspace()
    const executor = new AcpExecutor(fake(root, 'flaky-mode'))

    const events = await collect(executor, request({ work, inbox, out }))
    expect(events.at(-1)).toMatchObject({ kind: 'done', stopReason: 'completed' })

    const sent = await lines(root)
    expect(sent.filter((message) => message['method'] === 'session/set_mode')).toHaveLength(2)
  })

  it('流式事件、用量、完成都能出来，并回会话 id', async () => {
    const { root, node, work, inbox, out } = await workspace()
    const executor = new AcpExecutor({
      ...fake(root, 'ok'),
      providers: new Map([
        ['my_deepseek', { baseURL: 'http://127.0.0.1:1/v1', models: ['deepseek-v4-pro'] }],
      ]),
    })

    const events = await collect(executor, request({ work, inbox, out }))
    const kinds = events.map((event) => event.kind)
    expect(kinds).toContain('text')
    expect(events.filter((event) => event.kind === 'text')).toHaveLength(1)
    const usage = events.find((event) => event.kind === 'usage')
    expect(usage).toMatchObject({ usage: { inputTokens: 123, outputTokens: 45 } })
    expect(events.at(-1)).toMatchObject({
      kind: 'done',
      stopReason: 'completed',
      resumeToken: 'sess-1',
    })

    const config = JSON.parse(await readFile(join(node, 'agent', 'opencode.json'), 'utf8')) as {
      default_agent: string
      provider: Record<string, unknown>
    }
    expect(config.default_agent).toBe('wh-node')
    expect(config.provider['my_deepseek']).toMatchObject({ models: { 'deepseek-v4-pro': {} } })

    const sent = await lines(root)
    expect(sent.map((message) => message['method'])).toContain('session/new')
    const created = sent.find((message) => message['method'] === 'session/new') as {
      params: { mcpServers: { env: { name: string; value: string }[] }[] }
    }
    expect(created.params.mcpServers[0]?.env.some((item) => item.name === 'WH_SPAWN_URL')).toBe(
      true,
    )
  })

  it('权限回调按路径策略答：bash 与 inbox 放行，越界拒绝', async () => {
    const { root, work, inbox, out } = await workspace()
    const executor = new AcpExecutor(fake(root, 'ask'))
    await collect(executor, request({ work, inbox, out }))

    const answers = (await lines(root)).filter((message) => message['result'] !== undefined)
    expect(answers).toHaveLength(4)
    expect(answers[0]).toEqual({
      jsonrpc: '2.0',
      id: 9001,
      result: { outcome: { outcome: 'selected', optionId: 'allow_once' } },
    })
    expect(answers[1]).toEqual({
      jsonrpc: '2.0',
      id: 9002,
      result: { outcome: { outcome: 'selected', optionId: 'reject' } },
    })
    expect(answers[2]).toEqual({
      jsonrpc: '2.0',
      id: 9003,
      result: { outcome: { outcome: 'selected', optionId: 'allow_once' } },
    })
    // 根节点（depth 0）可以推。
    expect(answers[3]).toEqual({
      jsonrpc: '2.0',
      id: 9004,
      result: { outcome: { outcome: 'selected', optionId: 'allow_once' } },
    })
  })

  it('子节点（depth ≥ 1）不许 git push，其余命令照放', async () => {
    const { root, work, inbox, out } = await workspace()
    const executor = new AcpExecutor(fake(root, 'ask'))
    await collect(executor, request({ work, inbox, out }, 1))

    const answers = (await lines(root)).filter((message) => message['result'] !== undefined)
    expect(answers[3]).toEqual({
      jsonrpc: '2.0',
      id: 9004,
      result: { outcome: { outcome: 'selected', optionId: 'reject' } },
    })
    expect(answers[0]).toEqual({
      jsonrpc: '2.0',
      id: 9001,
      result: { outcome: { outcome: 'selected', optionId: 'allow_once' } },
    })
  })

  it('被拒后模型若直接收尾，执行器补一句话续上，且只补一次', async () => {
    const { root, work, inbox, out } = await workspace()
    const executor = new AcpExecutor(fake(root, 'nudge'))
    const events = await collect(executor, request({ work, inbox, out }))

    const prompts = (await lines(root)).filter((message) => message['method'] === 'session/prompt')
    expect(prompts).toHaveLength(2)
    expect(JSON.stringify(prompts[1])).toContain('被权限闸门拒了')
    expect(events.at(-1)).toMatchObject({ kind: 'done' })
    expect(events.at(-1)).not.toHaveProperty('error')
  })

  it('取消发的是无 id 通知，并以 cancelled 收尾', async () => {
    const { root, work, inbox, out } = await workspace()
    const executor = new AcpExecutor(fake(root, 'hang'))
    const controller = new AbortController()

    const running = collect(executor, request({ work, inbox, out }), controller.signal)
    // 机器慢时 300ms 可能还开不出会话，等 prompt 真发出去再中断。
    for (let i = 0; i < 250; i += 1) {
      const seen = await lines(root).catch(() => [] as Record<string, unknown>[])
      if (seen.some((message) => message['method'] === 'session/prompt')) break
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    controller.abort()

    const events = await running
    expect(events.at(-1)).toMatchObject({ kind: 'done', stopReason: 'cancelled' })

    const cancel = (await lines(root)).find((message) => message['method'] === 'session/cancel')
    expect(cancel).toEqual({
      jsonrpc: '2.0',
      method: 'session/cancel',
      params: { sessionId: 'sess-1' },
    })
  })

  it('depth 决定初始档', async () => {
    const { work, inbox } = await workspace()
    expect(tierFor(0)).toBe('wh-node')
    expect(tierFor(2)).toBe('wh-deep')
    expect(tierFor(4)).toBe('wh-leaf')
    expect(() => checkModel('bad')).toThrow(/provider\/model/)
    expect(work).not.toBe(inbox)
  })

  it('已给 resumeToken 时走 session/load', async () => {
    const { root, work, inbox, out } = await workspace()
    const executor = new AcpExecutor(fake(root, 'ok'))
    await collect(executor, { ...request({ work, inbox, out }), resumeToken: 'old-sess' })
    expect((await lines(root)).map((message) => message['method'])).toContain('session/load')
  })
})

describe('MCP 回调口', () => {
  it('列出 wh_spawn，工具调用能打回父进程', async () => {
    const seen: unknown[] = []
    const bridge = await openSpawnBridge(async (req) => {
      seen.push(req)
      return { state: 'spawned', nodeId: nodeId('web/verify-1') }
    })

    const child = spawn(
      process.execPath,
      ['--import', 'tsx', join(import.meta.dirname, '../src/mcp-entry.ts')],
      {
        env: { ...process.env, WH_SPAWN_URL: bridge.url },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      },
    )
    const messages = new Map<number, (value: Record<string, unknown>) => void>()
    let buffer = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk
      let index: number
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (line === '') continue
        const message = JSON.parse(line) as Record<string, unknown>
        const id = message['id'] as number
        messages.get(id)?.(message)
        messages.delete(id)
      }
    })
    const send = (payload: Record<string, unknown>) =>
      child.stdin.write(`${JSON.stringify(payload)}\n`)
    const call = (id: number, method: string, params?: unknown) =>
      new Promise<Record<string, unknown>>((resolve) => {
        messages.set(id, resolve)
        send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })
      })

    try {
      await call(1, 'initialize', { protocolVersion: '2025-06-18' })
      const listed = (await call(2, 'tools/list')) as {
        result: { tools: { name: string }[] }
      }
      expect(listed.result.tools.map((tool) => tool.name)).toEqual([SPAWN_TOOL])

      const called = (await call(3, 'tools/call', {
        name: SPAWN_TOOL,
        arguments: {
          name: 'verify',
          kind: 'agent',
          contract: { objective: 'x', format: 'md', boundaries: ['y'] },
        },
      })) as { result: { content: { text: string }[] } }
      expect(JSON.parse(called.result.content[0]?.text ?? '{}')).toEqual({
        state: 'spawned',
        nodeId: 'web/verify-1',
      })
      expect(seen).toHaveLength(1)
    } finally {
      child.kill()
      await bridge.close()
    }
  })
})
