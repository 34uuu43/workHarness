import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  graphId,
  nodeId,
  runId,
  type Executor,
  type GraphDef,
  type Node,
  type RunCtx,
  type RunEvent,
  type RunRequest,
} from '@wh/contracts'
import { readBoard } from '../src/board.ts'
import { createSpawnRuntime, type SpawnRuntime } from '../src/host.ts'
import { SessionPool } from '../src/lease.ts'
import { Scheduler } from '../src/schedule.ts'
import { DEFAULT_SPAWN_LIMITS } from '../src/spawn.ts'

const rid = runId('r1')
const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 })
})

const workspace = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'wh-sched-'))
  roots.push(root)
  return root
}

const OUTPUT = [{ path: 'summary.md', mediaType: 'text/markdown' }] as const

const node = (raw: string, over: Partial<Node> = {}): Node => ({
  id: nodeId(raw),
  kind: 'agent',
  contract: { objective: '做事', format: 'markdown', boundaries: ['只读'] },
  outputs: OUTPUT,
  executor: 'stub',
  ...over,
})

const graph = (nodes: readonly Node[], over: Partial<GraphDef> = {}): GraphDef => ({
  id: graphId('g'),
  version: 1,
  schemaVersion: 1,
  title: '测试图',
  trigger: { kind: 'manual' },
  concurrency: { maxConcurrentSessions: 4, sharedLevel: 'serial' },
  nodes,
  onFailure: 'abort',
  budget: { tokens: 10_000, wallMs: 20_000, diskBytes: 1 << 20 },
  ...over,
})

interface StubOptions {
  readonly fail?: readonly string[]
  readonly writes?: Readonly<Record<string, string>>
  readonly hang?: readonly string[]
  readonly usage?: readonly string[]
  readonly assertWrite?: boolean
}

function stub(options: StubOptions = {}): Executor {
  return {
    kind: 'stub',
    capabilities: () => ['stream'],
    async cancel() {},
    async *run(req: RunRequest, ctx: RunCtx): AsyncIterable<RunEvent> {
      const id = req.nodeId as string
      ctx.log(`跑 ${id}`)
      if (options.usage?.includes(id)) {
        yield { kind: 'usage', usage: { inputTokens: 9000, outputTokens: 2000, wallMs: 1 } }
      }
      if (options.hang?.includes(id)) {
        await new Promise<void>((resolve) =>
          ctx.signal.addEventListener('abort', () => resolve(), { once: true }),
        )
        yield { kind: 'done', stopReason: 'cancelled' }
        return
      }
      if (options.fail?.includes(id)) {
        yield { kind: 'done', stopReason: 'failed' }
        return
      }
      const target = options.writes?.[id]
      if (target !== undefined) {
        await mkdir(join(req.paths.work, '..', 'out'), { recursive: true })
        await writeFile(join(req.paths.work, '..', 'out', target), `来自 ${id}\n`, 'utf8')
      }
      yield { kind: 'done', stopReason: 'completed' }
    },
  }
}

interface Harness {
  readonly scheduler: Scheduler
  readonly runtime: SpawnRuntime
  readonly dataRoot: string
}

async function harness(def: GraphDef, executor: Executor, concurrency = 4): Promise<Harness> {
  const dataRoot = await workspace()
  const pool = new SessionPool(concurrency)
  const runtime = createSpawnRuntime({
    dataRoot,
    runId: rid,
    pool,
    launch: async () => {},
    limits: { ...DEFAULT_SPAWN_LIMITS, maxSessions: 200 },
  })
  const scheduler = new Scheduler({
    dataRoot,
    runId: rid,
    graph: { ...def, concurrency: { ...def.concurrency, maxConcurrentSessions: concurrency } },
    runtime,
    executor,
  })
  return { scheduler, runtime, dataRoot }
}

const kinds = async (root: string) => (await readBoard(root, rid)).map((line) => line.event)

/** 机器慢，等条件而不是死等固定毫秒。 */
async function until(check: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('等待超时')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

describe('放行与收尾', () => {
  it('按 needs 串行跑完，run-end 是 succeeded', async () => {
    const h = await harness(
      graph([
        node('root', { outputs: OUTPUT }),
        node('a', { needs: [nodeId('root')] }),
        node('b', { needs: [nodeId('a')] }),
      ]),
      stub({ writes: { root: 'summary.md', a: 'summary.md', b: 'summary.md' } }),
    )

    await h.scheduler.start()
    expect(h.scheduler.state(nodeId('b'))).toBe('succeeded')
    const events = await kinds(h.dataRoot)
    expect(events.at(-1)).toEqual({ kind: 'run-end', status: 'succeeded' })
    expect(
      events.filter((event) => event.kind === 'node-running').map((event) => event.node),
    ).toEqual([nodeId('root'), nodeId('a'), nodeId('b')])
  })

  it('上游失败，下游变 blocked，run 是 failed', async () => {
    const h = await harness(
      graph([node('root'), node('a', { needs: [nodeId('root')] })]),
      stub({ fail: ['root'] }),
    )

    await h.scheduler.start()
    expect(h.scheduler.state(nodeId('root'))).toBe('failed')
    expect(h.scheduler.state(nodeId('a'))).toBe('blocked')
    expect((await kinds(h.dataRoot)).at(-1)).toEqual({ kind: 'run-end', status: 'failed' })
  })

  it('图上的 maxConcurrentSessions 就是池宽，超了排队', async () => {
    const h = await harness(
      graph([node('a'), node('b'), node('c')]),
      stub({ hang: ['a', 'b', 'c'] }),
      1,
    )
    const done = h.scheduler.start()
    await until(() => h.scheduler.state(nodeId('a')) === 'running')
    expect(h.runtime.controller.pool.max).toBe(1)
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(h.scheduler.state(nodeId('b'))).toBe('pending')
    h.scheduler.cancel()
    await done
  })

  it('运行期 spawn 的子节点和静态节点抢同一个池', async () => {
    const spawner: Executor = {
      kind: 'stub',
      capabilities: () => ['stream'],
      async cancel() {},
      async *run(req: RunRequest, ctx: RunCtx): AsyncIterable<RunEvent> {
        if ((req.nodeId as string) === 'root') {
          const result = await ctx.spawn({
            name: 'child',
            kind: 'agent',
            contract: { objective: '做事', format: 'markdown', boundaries: ['只读'] },
            await: false,
          })
          expect(result.state).toBe('spawned')
        }
        const target = req.paths
        await mkdir(join(target.work, '..', 'out'), { recursive: true })
        await writeFile(join(target.work, '..', 'out', 'summary.md'), 'x\n', 'utf8')
        await new Promise<void>((resolve) =>
          ctx.signal.addEventListener('abort', () => resolve(), { once: true }),
        )
        yield { kind: 'done', stopReason: 'cancelled' }
      },
    }
    // 池宽 1：root 持着会话 spawn 出 child，child 只能排队，静态 b 也进不来。
    const h = await harness(graph([node('root'), node('b')]), spawner, 1)
    const done = h.scheduler.start()
    await until(() => h.runtime.controller.pool.waiting === 1)

    expect(h.runtime.controller.pool.active).toBe(1)
    expect(h.scheduler.state(nodeId('b'))).toBe('pending')
    h.scheduler.cancel()
    await done
  }, 20_000)
})

describe('闸门', () => {
  it('human 闸门挂住，approve 后才跑', async () => {
    const h = await harness(
      graph([node('root', { gate: { kind: 'human', summary: '看一眼' } })]),
      stub({ writes: { root: 'summary.md' } }),
    )
    const done = h.scheduler.start()
    await until(() => h.scheduler.state(nodeId('root')) === 'awaiting-approval')
    expect((await kinds(h.dataRoot)).some((event) => event.kind === 'node-awaiting')).toBe(true)

    await h.scheduler.approve(nodeId('root'))
    await done
    expect(h.scheduler.state(nodeId('root'))).toBe('succeeded')
  })

  it('assert 闸门不过就 failed', async () => {
    const h = await harness(
      graph([node('root', { gate: { kind: 'assert', command: 'node -e "process.exit(1)"' } })]),
      stub({ writes: { root: 'summary.md' } }),
    )
    await h.scheduler.start()
    expect(h.scheduler.state(nodeId('root'))).toBe('failed')
    expect(await h.scheduler.logs(nodeId('root'))).toContain('跑 root')
  })

  it('token 触顶判 budget-exceeded', async () => {
    const h = await harness(
      graph([node('root', { budget: { tokens: 100 } })]),
      stub({ usage: ['root'], writes: { root: 'summary.md' } }),
    )
    await h.scheduler.start()
    expect(h.scheduler.state(nodeId('root'))).toBe('budget-exceeded')
  })
})

describe('产物传递', () => {
  it('下游 inbox 拿到上游 summary 的字节', async () => {
    const h = await harness(
      graph([
        node('root'),
        node('a', {
          needs: [nodeId('root')],
          inputs: [{ from: { kind: 'node', node: nodeId('root'), path: 'summary.md' } }],
        }),
      ]),
      stub({ writes: { root: 'summary.md', a: 'summary.md' } }),
    )
    await h.scheduler.start()
    const inbox = await readFile(
      join(h.dataRoot, 'runs', rid, 'nodes', 'a', 'inbox', 'summary.md'),
      'utf8',
    )
    expect(inbox).toBe('来自 root\n')
    expect((await h.runtime.ledger.outputs(nodeId('a'))).map(([path]) => path)).toEqual([
      'summary.md',
    ])
  })
})

describe('取消', () => {
  it('取消在跑的节点，run-end 是 cancelled', async () => {
    const h = await harness(graph([node('a'), node('b')]), stub({ hang: ['a', 'b'] }))
    const done = h.scheduler.start()
    await new Promise((resolve) => setTimeout(resolve, 100))
    h.scheduler.cancel()
    await done
    expect(h.scheduler.state(nodeId('a'))).toBe('cancelled')
    expect((await kinds(h.dataRoot)).at(-1)).toEqual({ kind: 'run-end', status: 'cancelled' })
  })
})
