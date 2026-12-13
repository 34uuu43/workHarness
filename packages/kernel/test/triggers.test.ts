import { graphId, MAX_INBOX_FILES, runId } from '@wh/contracts'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createHmac } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Cas, casRoot } from '@wh/runs'
import { Queue, queueToken } from '@wh/queue'
import { startTriggers, type Triggers } from '../src/triggers.ts'

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function until(check: () => Promise<boolean>, ms = 4000): Promise<void> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await check()) return
    await sleep(25)
  }
  throw new Error('等超时')
}

let root = ''
let data = ''
let triggers: Triggers | undefined

const GRAPH = (
  id: string,
  trigger: string,
  options: { readonly input?: boolean } = {},
): string => `id: ${id}
version: 1
schemaVersion: 1
defaultModel: deep/m
title: ${id}
trigger:
${trigger}
concurrency:
  maxConcurrentSessions: 1
  sharedLevel: serial
${options.input === true ? 'inputs:\n  - name: body\n' : ''}onFailure: abort
budget:
  tokens: 1000
  wallMs: 1000
  diskBytes: 100000
nodes:
  - id: root
    kind: agent
    executor: opencode-acp
${
  options.input === true
    ? '    inputs:\n      - from:\n          kind: graph\n          name: body\n'
    : ''
}    outputs:
      - path: summary.md
        mediaType: text/markdown
    contract:
      objective: 写
      format: markdown
      boundaries: [别编]
`

async function boot(
  files: Readonly<Record<string, string>>,
  options: { readonly now?: () => number; readonly debounce?: number } = {},
): Promise<{
  readonly queue: Queue
  readonly cas: Cas
  readonly logs: string[]
}> {
  root = await mkdtemp(join(tmpdir(), 'wh-triggers-'))
  data = join(root, 'data')
  for (const [id, text] of Object.entries(files)) {
    const dir = join(root, 'graphs', id)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'v1.yaml'), text, 'utf8')
  }
  const queue = new Queue(data)
  const cas = new Cas(casRoot(data))
  const logs: string[] = []
  triggers = await startTriggers({
    dataRoot: data,
    graphsRoot: join(root, 'graphs'),
    queue,
    cas,
    port: 0,
    scanMs: 40,
    debounceMs: 60,
    tickMs: 40,
    ...(options.now === undefined ? {} : { now: options.now }),
    log: (line) => logs.push(line),
  })
  return { queue, cas, logs }
}

afterEach(async () => {
  await triggers?.stop()
  triggers = undefined
  if (root !== '') {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
  root = ''
})

interface Post {
  readonly path: string
  readonly body?: string
  readonly key?: string
  readonly stamp?: number
  readonly token?: string
}

async function post(input: Post): Promise<{ status: number; json: unknown }> {
  const port = triggers!.port()
  if (port === undefined) throw new Error('webhook 没起来')
  const token = input.token ?? ''
  const stamp = input.stamp ?? Math.floor(Date.now() / 1000)
  const body = input.body ?? ''
  const signature = createHmac('sha256', token).update(`${stamp}.${body}`).digest('hex')
  const response = await fetch(`http://127.0.0.1:${port}${input.path}`, {
    method: 'POST',
    headers: {
      'x-wh-timestamp': String(stamp),
      'x-wh-signature': `sha256=${signature}`,
      ...(input.key === undefined ? {} : { 'idempotency-key': input.key }),
    },
    body,
  })
  return { status: response.status, json: await response.json().catch(() => null) }
}

const tokenOf = async (): Promise<string> => (await readFile(queueToken(data), 'utf8')).trim()

const pending = async (queue: Queue): Promise<string[]> =>
  (await queue.list('pending')).entries.map((entry) => entry.id)

describe('webhook', () => {
  it('HMAC 通过才入队，同 Idempotency-Key 只留一个', async () => {
    const { queue, logs } = await boot({
      hook: GRAPH('hook', '  kind: webhook\n  path: /hook/topic\n', { input: true }),
    })
    const token = await tokenOf()
    expect(logs.some((line) => line.includes('已生成 webhook 密钥'))).toBe(true)

    const body = JSON.stringify({ inputs: { body: '你好' } })
    const first = await post({ path: '/hook/topic', body, key: 'k1', token })
    expect(first.status).toBe(202)
    for (let index = 0; index < 4; index += 1) {
      const again = await post({ path: '/hook/topic', body, key: 'k1', token })
      expect(again.status).toBe(200)
      expect(again.json).toMatchObject({ duplicate: true })
    }
    expect(await pending(queue)).toHaveLength(1)

    const entry = (await queue.list('pending')).entries[0]!
    expect(entry.inputs['body']).toMatchObject({ from: 'webhook' })
    expect(entry.inputs['body']!.bytes).toBe(Buffer.byteLength('你好'))
  })

  it('错签名、超窗、未知路径、缺必填入参都拒', async () => {
    const { queue } = await boot({
      hook: GRAPH('hook', '  kind: webhook\n  path: /hook/topic\n', { input: true }),
    })
    const token = await tokenOf()

    const wrong = await post({ path: '/hook/topic', body: '{}', token: 'nope' })
    expect(wrong.status).toBe(401)
    expect(wrong.json).toMatchObject({ code: 'bad-signature' })

    const stale = await post({
      path: '/hook/topic',
      body: '{}',
      token,
      stamp: Math.floor(Date.now() / 1000) - 600,
    })
    expect(stale.status).toBe(401)
    expect(stale.json).toMatchObject({ code: 'stale-timestamp' })

    expect((await post({ path: '/nope', token })).status).toBe(404)

    const missing = await post({ path: '/hook/topic', body: '{}', token })
    expect(missing.status).toBe(400)
    expect(missing.json).toMatchObject({ code: 'enqueue-invalid' })

    const extra = await post({
      path: '/hook/topic',
      body: JSON.stringify({ inputs: { body: 'x', nope: 'y' } }),
      token,
    })
    expect(extra.status).toBe(400)
    expect(extra.json).toMatchObject({ code: 'enqueue-invalid' })
    expect(await pending(queue)).toHaveLength(0)
  })

  it('跨图重复路径在启动时就拒', async () => {
    await expect(
      boot({
        a: GRAPH('a', '  kind: webhook\n  path: /same\n'),
        b: GRAPH('b', '  kind: webhook\n  path: /same\n'),
      }),
    ).rejects.toThrow(/路径重复/)
  })

  it('body 超过 256 KB 回 413，连接不被半截掐断', async () => {
    await boot({
      hook: GRAPH('hook', '  kind: webhook\n  path: /hook/topic\n', { input: true }),
    })
    const token = await tokenOf()
    const huge = JSON.stringify({ inputs: { body: 'x'.repeat(300 * 1024) } })
    const result = await post({ path: '/hook/topic', body: huge, token })
    expect(result.status).toBe(413)
    expect(result.json).toMatchObject({ code: 'pack-overflow' })
    expect(await post({ path: '/hook/topic', body: '{}', token })).toMatchObject({ status: 400 })
  })
})

describe('watch', () => {
  it('去抖后入队，同内容不重放，改内容才再投', async () => {
    const { queue } = await boot({
      watched: GRAPH('watched', '  kind: watch\n  glob: "*.md"\n', { input: true }),
    })
    const inbox = join(data, 'queue', 'inbox', 'watched')
    await mkdir(inbox, { recursive: true })
    const file = join(inbox, 'a.md')
    await writeFile(file, '第一版', 'utf8')

    await until(async () => (await pending(queue)).length === 1)
    const first = (await queue.list('pending')).entries[0]!
    expect(first.slot).toBe('a.md')
    expect(first.inputs['body']).toMatchObject({ from: 'watch' })

    await sleep(200)
    expect(await pending(queue)).toHaveLength(1)

    await writeFile(file, '第二版', 'utf8')
    await until(async () => {
      const { entries } = await queue.list()
      return entries.length === 2
    })
    expect((await queue.list()).entries.map((entry) => entry.dedupeKey)).toHaveLength(2)
  })

  it('文件数超过单包上限只投前 24 个并记一行日志', async () => {
    const { queue, logs } = await boot({
      watched: GRAPH('watched', '  kind: watch\n  glob: "*.md"\n', { input: true }),
    })
    const inbox = join(data, 'queue', 'inbox', 'watched')
    await mkdir(inbox, { recursive: true })
    for (let index = 0; index < MAX_INBOX_FILES + 2; index += 1) {
      await writeFile(join(inbox, `f${String(index).padStart(2, '0')}.md`), `x${index}`, 'utf8')
    }

    await until(async () => (await pending(queue)).length === MAX_INBOX_FILES, 20_000)
    await sleep(300)
    expect(await pending(queue)).toHaveLength(MAX_INBOX_FILES)
    expect(logs.some((line) => line.includes(`只看前 ${MAX_INBOX_FILES} 个`))).toBe(true)
  })
})

describe('event', () => {
  it('按 on 过滤，同 runId 只一次', async () => {
    const { queue } = await boot({
      chained: GRAPH(
        'chained',
        '  kind: event\n  event: run-finished\n  on: success\n  graph: src@1\n',
      ),
    })
    const ref = { id: graphId('src'), version: 1 }

    await triggers!.finished(ref, false, runId('r1'))
    expect(await pending(queue)).toHaveLength(0)

    await triggers!.finished(ref, true, runId('r1'))
    await triggers!.finished(ref, true, runId('r1'))
    expect(await pending(queue)).toHaveLength(1)
  })
})

describe('at 与 cron', () => {
  it('过去的 at 启动即补投一次，重启同键不重投', async () => {
    const { queue } = await boot({
      once: GRAPH('once', '  kind: at\n  at: "2020-01-01T00:00:00+08:00"\n'),
    })
    await until(async () => (await pending(queue)).length === 1)
    expect((await queue.list('pending')).entries[0]!.slot).toBe('2019-12-31T16:00:00.000Z')

    await triggers!.stop()
    triggers = undefined
    await startTriggers({
      dataRoot: data,
      graphsRoot: join(root, 'graphs'),
      queue,
      cas: new Cas(casRoot(data)),
      port: 0,
      scanMs: 40,
      debounceMs: 60,
      tickMs: 40,
      log: () => undefined,
    })
    await sleep(200)
    expect(await pending(queue)).toHaveLength(1)
  })

  it('cron 每 tick 只对同一槽投一次', async () => {
    const fixed = Date.parse('2026-12-11T09:00:30+08:00')
    const { queue } = await boot(
      { minutely: GRAPH('minutely', '  kind: cron\n  cron: "* * * * *"\n  tz: Asia/Shanghai\n') },
      { now: () => fixed },
    )
    await triggers!.stop()
    triggers = undefined
    await startTriggers({
      dataRoot: data,
      graphsRoot: join(root, 'graphs'),
      queue,
      cas: new Cas(casRoot(data)),
      port: 0,
      scanMs: 40,
      debounceMs: 60,
      tickMs: 20,
      now: () => fixed,
    })
    await sleep(300)
    const slots = (await queue.list('pending')).entries.map((entry) => entry.slot)
    expect(new Set(slots).size).toBe(slots.length)
    expect(slots).toContain('2026-12-11T09:00')
    expect(slots.length).toBeLessThanOrEqual(2)
  })

  it('睡眠后跳过的槽记 skippedSlots，只补最近一个', async () => {
    let at = Date.parse('2026-12-11T09:00:30+08:00')
    const { queue } = await boot(
      { minutely: GRAPH('minutely', '  kind: cron\n  cron: "* * * * *"\n  tz: Asia/Shanghai\n') },
      { now: () => at },
    )
    await until(async () =>
      (await queue.list('pending')).entries.some((each) => each.slot === '2026-12-11T09:00'),
    )

    at = Date.parse('2026-12-11T09:05:30+08:00')
    await until(async () =>
      (await queue.list('pending')).entries.some((each) => each.slot === '2026-12-11T09:05'),
    )

    const entries = (await queue.list('pending')).entries
    expect(entries.find((each) => each.slot === '2026-12-11T09:05')?.skippedSlots).toBe(4)
    expect(entries.some((each) => each.slot === '2026-12-11T09:01')).toBe(false)
  })

  it('时钟往回拨仍落在同一槽时不重投', async () => {
    let at = Date.parse('2026-12-11T09:01:30+08:00')
    const { queue } = await boot(
      { minutely: GRAPH('minutely', '  kind: cron\n  cron: "* * * * *"\n  tz: Asia/Shanghai\n') },
      { now: () => at },
    )
    await until(async () =>
      (await queue.list('pending')).entries.some((each) => each.slot === '2026-12-11T09:01'),
    )

    at = Date.parse('2026-12-11T09:01:05+08:00')
    await sleep(300)
    const slots = (await queue.list('pending')).entries.map((entry) => entry.slot).sort()
    expect(slots).toEqual(['2026-12-11T09:00', '2026-12-11T09:01'])
  })
})
