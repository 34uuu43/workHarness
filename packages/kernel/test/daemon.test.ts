import { graphId, runId } from '@wh/contracts'
import { spawn, spawnSync } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { daemonLock, Queue } from '@wh/queue'

let root = ''

function cli(
  data: string,
  args: readonly string[],
  env: Record<string, string> = {},
): { code: number | null; out: string } {
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'packages/kernel/src/cli.ts', 'daemon', '--data', data, ...args],
    {
      cwd: process.cwd(),
      env: { ...process.env, WH_GRAPHS: join(root, 'graphs'), WH_NO_TOAST: '1', ...env },
      encoding: 'utf8',
    },
  )
  return { code: result.status, out: `${result.stdout}${result.stderr}` }
}

/** 通知用例要让测试进程的 HTTP server 能收请求，不能用阻塞的 `spawnSync`。 */
function cliAsync(
  data: string,
  args: readonly string[],
  env: Record<string, string> = {},
): Promise<{ code: number | null; out: string }> {
  return new Promise((done) => {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', 'packages/kernel/src/cli.ts', 'daemon', '--data', data, ...args],
      {
        cwd: process.cwd(),
        env: { ...process.env, WH_GRAPHS: join(root, 'graphs'), WH_NO_TOAST: '1', ...env },
      },
    )
    let out = ''
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8')
    })
    child.on('close', (code) => done({ code, out }))
  })
}

async function notifyHook(
  status = 200,
): Promise<{ url: string; bodies: string[]; sigs: string[] }> {
  const bodies: string[] = []
  const sigs: string[] = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8')
    })
    req.on('end', () => {
      bodies.push(body)
      sigs.push(String(req.headers['x-wh-signature']))
      res.statusCode = status
      res.end()
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()))
  hooks.push(server)
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('拿不到端口')
  return { url: `http://127.0.0.1:${address.port}/notify`, bodies, sigs }
}

const hooks: Server[] = []

/** 图目录名必须等于 id；预算给足，墙钟用例单独压。 */
async function writeGraph(id: string, body: string, wallMs = 1000): Promise<void> {
  const dir = join(root, 'graphs', id)
  await mkdir(dir, { recursive: true })
  await writeFile(
    join(dir, 'v1.yaml'),
    `id: ${id}
version: 1
schemaVersion: 1
title: ${id}
trigger:
  kind: manual
concurrency:
  maxConcurrentSessions: 1
  sharedLevel: serial
onFailure: abort
budget:
  tokens: 1000
  wallMs: ${wallMs}
  diskBytes: 100000
${body}`,
    'utf8',
  )
}

/** 必填入参缺席就能造出可重试失败，不用起真模型；不要入参时给 `false`。 */
const joinGraph = (input = true): string => `${input ? 'inputs:\n  - name: body\n' : ''}nodes:
  - id: a
    kind: tool
    tool: echo
${input ? '    inputs:\n      - from: { kind: graph, name: body }\n' : ''}    outputs:
      - path: summary.md
        mediaType: text/markdown
    contract:
      objective: 拼 a
      format: markdown
      boundaries: [别编]
  - id: b
    kind: tool
    tool: echo
    outputs:
      - path: summary.md
        mediaType: text/markdown
    contract:
      objective: 拼 b
      format: markdown
      boundaries: [别编]
  - id: root
    kind: join
    needs: [a, b]
    inputs:
      - from: { kind: node, node: a, path: summary.md }
        as: a.md
      - from: { kind: node, node: b, path: summary.md }
        as: b.md
    outputs:
      - path: summary.md
        mediaType: text/markdown
    contract:
      objective: 拼
      format: markdown
      boundaries: [别编]
`

afterEach(async () => {
  while (hooks.length > 0) {
    const server = hooks.pop()!
    await new Promise<void>((done) => server.close(() => done()))
  }
  if (root !== '') await rm(root, { recursive: true, force: true })
  root = ''
})

// daemon 是「起执行面」的命令：暂缓平台（ADR-0002 §4）上 CLI 会直接拒（sandbox.bash 暂缓），
// 这些用例真起 CLI 子进程，只能在唯一支持项 win32-x64 上跑。
describe.skipIf(process.platform !== 'win32')('daemon', () => {
  it('空队列 --once 直接退出 0', async () => {
    root = await mkdtemp(join(tmpdir(), 'wh-daemon-'))
    const run = cli(join(root, 'data'), ['--once'])
    expect(run.code).toBe(0)
    expect(run.out).toContain('daemon 退出')
    await expect(readFile(daemonLock(join(root, 'data')), 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })

  it('图文件不在就落死信并退出 1', async () => {
    root = await mkdtemp(join(tmpdir(), 'wh-daemon-'))
    const data = join(root, 'data')
    const queue = new Queue(data)
    const { id } = await queue.enqueue({
      graph: { id: graphId('ghost'), version: 1 },
      source: 'manual',
      dedupeKey: 'ghost#1',
    })

    const run = cli(data, ['--once'])
    expect(run.code).toBe(1)
    expect(run.out).toContain('图文件不在')

    const file = await queue.get(id)
    expect(file.state).toBe('dead')
    expect(file.events.at(-1)).toMatchObject({ kind: 'interrupted', reason: '图文件不在' })
  })

  it('陈旧锁（pid 不在）会被接管', async () => {
    root = await mkdtemp(join(tmpdir(), 'wh-daemon-'))
    const data = join(root, 'data')
    const queue = new Queue(data)
    await queue.init()
    await writeFile(
      daemonLock(data),
      JSON.stringify({ pid: 999_999_999, startedAt: Date.now(), host: 'gone' }),
      'utf8',
    )

    const run = cli(data, ['--once'])
    expect(run.code).toBe(0)
    expect(run.out).toContain('接管')
    expect(run.out).toContain('daemon 退出')
  })

  it('可重试失败按退避重投，用完才落死信', async () => {
    root = await mkdtemp(join(tmpdir(), 'wh-daemon-'))
    await writeGraph('retryme', joinGraph())
    const data = join(root, 'data')
    const queue = new Queue(data)
    // 声明了必填入参却没给：runGraph 在起跑阶段抛错，按 daemon-error 重试。
    const { id } = await queue.enqueue({
      graph: { id: graphId('retryme'), version: 1 },
      source: 'manual',
      dedupeKey: 'retryme#1',
    })

    const started = Date.now()
    const run = cli(data, ['--once'], { WH_BACKOFF_MS: '150,0' })
    expect(Date.now() - started).toBeGreaterThanOrEqual(140)
    expect(run.code).toBe(1)
    expect(run.out).toContain('重试 1/2')
    expect(run.out).toContain('重试 2/2')

    const file = await queue.get(id)
    expect(file.state).toBe('dead')
    expect(file.events.filter((event) => event.kind === 'retried')).toHaveLength(2)
    expect(file.events.at(-1)).toMatchObject({ kind: 'dead' })
  })

  it('启动接管记 interrupted、按退避回投并清掉 tmp', async () => {
    root = await mkdtemp(join(tmpdir(), 'wh-daemon-'))
    await writeGraph('retryme', joinGraph())
    const data = join(root, 'data')
    const queue = new Queue(data)
    const { id } = await queue.enqueue({
      graph: { id: graphId('retryme'), version: 1 },
      source: 'manual',
      dedupeKey: 'retryme#crash',
    })
    await queue.claim(id)
    const deadRun = runId('crashed-run')
    await queue.start(id, deadRun)
    await mkdir(join(data, 'queue', 'tmp', 'junk'), { recursive: true })
    await writeFile(join(data, 'queue', 'tmp', 'junk', 'half'), 'x', 'utf8')
    await mkdir(join(data, 'runs', deadRun, 'nodes', 'root'), { recursive: true })

    const run = cli(data, ['--once'], { WH_BACKOFF_MS: '0' })
    expect(run.code).toBe(1)
    expect(run.out).toContain('接管')
    expect(run.out).toContain('节点 staging')

    const file = await queue.get(id)
    expect(file.state).toBe('dead')
    expect(file.events.map((event) => event.kind)).toEqual([
      'enqueued',
      'claimed',
      'started',
      'interrupted',
      'retried',
      'claimed',
      'started',
      'dead',
    ])
    expect(await readdir(join(data, 'queue', 'tmp'))).toHaveLength(0)
  })

  it('不可重试的失败一次就落死信', async () => {
    root = await mkdtemp(join(tmpdir(), 'wh-daemon-'))
    await writeGraph(
      'assertbad',
      `${joinGraph(false)}
    gate:
      kind: assert
      command: node -e "process.exit(1)"
`,
    )
    const data = join(root, 'data')
    const queue = new Queue(data)
    const { id } = await queue.enqueue({
      graph: { id: graphId('assertbad'), version: 1 },
      source: 'manual',
      dedupeKey: 'assertbad#1',
    })

    const run = cli(data, ['--once'], { WH_BACKOFF_MS: '150' })
    expect(run.code).toBe(1)
    expect(run.out).not.toContain('重试 1/')

    const file = await queue.get(id)
    expect(file.state).toBe('dead')
    expect(file.events.filter((event) => event.kind === 'retried')).toHaveLength(0)
    expect(file.events.at(-1)).toMatchObject({ kind: 'dead' })
    expect(file.events.at(-1)?.reason).toContain('assert-failed')
  })

  it('条目墙钟到点掐整跑，记 budget-exceeded 且不重试', async () => {
    root = await mkdtemp(join(tmpdir(), 'wh-daemon-'))
    await writeGraph(
      'slow',
      `${joinGraph(false)}
    gate:
      kind: assert
      command: node -e "setTimeout(()=>{}, 5000)"
`,
      100,
    )
    const data = join(root, 'data')
    const queue = new Queue(data)
    const { id } = await queue.enqueue({
      graph: { id: graphId('slow'), version: 1 },
      source: 'manual',
      dedupeKey: 'slow#1',
    })

    const run = cli(data, ['--once'], { WH_BACKOFF_MS: '0', WH_WALL_GRACE_MS: '50' })
    expect(run.code).toBe(1)
    expect(run.out).toContain('到墙钟')
    expect(run.out).not.toContain('重试 1/')

    const file = await queue.get(id)
    expect(file.state).toBe('dead')
    expect(file.events.at(-1)).toMatchObject({ kind: 'dead' })
    expect(file.events.at(-1)?.reason).toContain('budget-exceeded')
  })

  it('终态给 IM webhook 发带签名的通知', async () => {
    root = await mkdtemp(join(tmpdir(), 'wh-daemon-'))
    await writeGraph('ok', joinGraph(false))
    const hook = await notifyHook()
    const data = join(root, 'data')
    const queue = new Queue(data)
    await queue.init()
    await writeFile(
      join(data, 'queue', 'notify.json'),
      JSON.stringify({ url: hook.url, secret: 's3cret' }),
      'utf8',
    )
    const { id } = await queue.enqueue({
      graph: { id: graphId('ok'), version: 1 },
      source: 'manual',
      dedupeKey: 'ok#1',
    })

    const run = await cliAsync(data, ['--once'])
    expect(run.code).toBe(0)
    expect(hook.bodies).toHaveLength(1)
    const expected = createHmac('sha256', 's3cret').update(hook.bodies[0]!).digest('hex')
    expect(hook.sigs[0]).toBe(`sha256=${expected}`)
    expect(JSON.parse(hook.bodies[0]!)).toMatchObject({
      verdict: 'done',
      graph: 'ok',
      version: 1,
    })
    expect(Object.keys(JSON.parse(hook.bodies[0]!) as object).sort()).toEqual([
      'board',
      'graph',
      'runId',
      'verdict',
      'version',
    ])
    expect((await queue.get(id)).state).toBe('done')
  })

  it('通知一直 500 也不改判定', async () => {
    root = await mkdtemp(join(tmpdir(), 'wh-daemon-'))
    await writeGraph('ok', joinGraph(false))
    const hook = await notifyHook(500)
    const data = join(root, 'data')
    const queue = new Queue(data)
    await queue.init()
    await writeFile(
      join(data, 'queue', 'notify.json'),
      JSON.stringify({ url: hook.url, secret: 's3cret' }),
      'utf8',
    )
    const { id } = await queue.enqueue({
      graph: { id: graphId('ok'), version: 1 },
      source: 'manual',
      dedupeKey: 'ok#1',
    })

    const run = await cliAsync(data, ['--once'])
    expect(run.code).toBe(0)
    expect(hook.bodies).toHaveLength(2)
    expect((await queue.get(id)).state).toBe('done')
  })

  it('重排中的条目不通知，只在终态发一次', async () => {
    root = await mkdtemp(join(tmpdir(), 'wh-daemon-'))
    // 缺必填入参 → 可重试的 daemon-error；退避给 0，重试耗尽后落死信。
    await writeGraph('retryme', joinGraph())
    const hook = await notifyHook()
    const data = join(root, 'data')
    const queue = new Queue(data)
    await queue.init()
    await writeFile(
      join(data, 'queue', 'notify.json'),
      JSON.stringify({ url: hook.url, secret: 's3cret' }),
      'utf8',
    )
    const { id } = await queue.enqueue({
      graph: { id: graphId('retryme'), version: 1 },
      source: 'manual',
      dedupeKey: 'retryme#notify',
    })

    const run = await cliAsync(data, ['--once'], { WH_BACKOFF_MS: '0,0' })
    expect(run.code).toBe(1)
    expect((await queue.get(id)).events.filter((event) => event.kind === 'retried')).toHaveLength(2)
    expect(hook.bodies).toHaveLength(1)
    expect(JSON.parse(hook.bodies[0]!)).toMatchObject({ verdict: 'dead', graph: 'retryme' })
  }, 45_000)
})
