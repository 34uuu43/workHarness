import { graphId, runId } from '@wh/contracts'
import { spawnSync } from 'node:child_process'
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
      env: { ...process.env, WH_GRAPHS: join(root, 'graphs'), ...env },
      encoding: 'utf8',
    },
  )
  return { code: result.status, out: `${result.stdout}${result.stderr}` }
}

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
  if (root !== '') await rm(root, { recursive: true, force: true })
  root = ''
})

describe('daemon', () => {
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
})
