import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  graphId,
  nodeId,
  pluginSetSha,
  runId,
  skillName,
  skillSetSha,
  type Executor,
  type GraphDef,
  type Node,
  type NodeId,
  type RunCtx,
  type RunEvent,
  type RunRequest,
  type SkillRef,
  type SpawnResult,
} from '@wh/contracts'
import { readOnly } from '@wh/sandbox'
import { readBoard } from '../src/board.ts'
import { Cas } from '../src/cas.ts'
import { createSpawnRuntime, type SpawnRuntime } from '../src/host.ts'
import { casRoot, nodeDir } from '../src/layout.ts'
import { SessionPool } from '../src/lease.ts'
import { Scheduler, type SchedulerOptions } from '../src/schedule.ts'
import { DEFAULT_SPAWN_LIMITS, type SpawnLimits } from '../src/spawn.ts'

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
  defaultModel: 'deep/m',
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
        await waitAbort(ctx.signal)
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

async function harness(
  def: GraphDef,
  executor: Executor,
  concurrency = 4,
  tools?: SchedulerOptions['tools'],
  skills?: SchedulerOptions['skills'],
  pluginSetSha?: string,
): Promise<Harness> {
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
    ...(tools === undefined ? {} : { tools }),
    ...(skills === undefined ? {} : { skills }),
    ...(pluginSetSha === undefined ? {} : { pluginSetSha }),
  })
  return { scheduler, runtime, dataRoot }
}

/** 运行期 spawn 真的走调度器：launch 指到当前 scheduler。 */
async function liveHarness(
  def: GraphDef,
  executor: Executor,
  concurrency = 4,
  limits: Partial<SpawnLimits> = {},
  replay?: readonly { readonly spawner: NodeId; readonly requestSha: string }[],
): Promise<Harness> {
  const dataRoot = await workspace()
  const pool = new SessionPool(concurrency)
  let scheduler: Scheduler | null = null
  const runtime = createSpawnRuntime({
    dataRoot,
    runId: rid,
    pool,
    launch: (spawned, request) => {
      if (scheduler === null) throw new Error('调度器没先建好')
      return scheduler.launchSpawned(spawned, request)
    },
    limits: { ...DEFAULT_SPAWN_LIMITS, maxSessions: 200, ...limits },
    ...(replay === undefined ? {} : { replay }),
  })
  scheduler = new Scheduler({
    dataRoot,
    runId: rid,
    graph: { ...def, concurrency: { ...def.concurrency, maxConcurrentSessions: concurrency } },
    runtime,
    executor,
  })
  return { scheduler, runtime, dataRoot }
}

/** 父节点 spawn 一次、把返回值记下来再收尾。 */
function spawnThenWait(request: (ctx: RunCtx) => Promise<SpawnResult>): {
  readonly executor: Executor
  readonly seen: { result?: SpawnResult }
} {
  const seen: { result?: SpawnResult } = {}
  const executor: Executor = {
    kind: 'stub',
    capabilities: () => [],
    async cancel() {},
    async *run(req: RunRequest, ctx: RunCtx): AsyncIterable<RunEvent> {
      await mkdir(join(req.paths.work, '..', 'out'), { recursive: true })
      if ((req.nodeId as string) === 'root') {
        seen.result = await request(ctx)
        await writeFile(
          join(req.paths.work, '..', 'out', 'summary.md'),
          `${seen.result.state}\n`,
          'utf8',
        )
      } else {
        await writeFile(join(req.paths.work, '..', 'out', 'summary.md'), '子产物\n', 'utf8')
      }
      yield { kind: 'done', stopReason: 'completed' }
    },
  }
  return { executor, seen }
}

const kinds = async (root: string) => (await readBoard(root, rid)).map((line) => line.event)

/**
 * 等 abort。`cancel()` 可能赶在监听器挂上之前就打了 abort —— 只挂 `addEventListener`
 * 会永远等下去（CI 上真撞过 20s 超时），所以先看有没有已经 abort。
 */
const waitAbort = (signal: AbortSignal): Promise<void> => {
  if (signal.aborted) return Promise.resolve()
  return new Promise<void>((resolve) =>
    signal.addEventListener('abort', () => resolve(), { once: true }),
  )
}

/** 机器慢，等条件而不是死等固定毫秒。 */
async function until(check: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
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
    // root spawn 完先停在 `hold`，好让测试在它挂 abort 监听之前就取消 ——
    // 这正是 CI 上偶发 20s 超时的那条时序，靠闸门钉死才能稳定复盘。
    let release = (): void => {}
    const hold = new Promise<void>((resolve) => {
      release = resolve
    })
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
          await hold
        }
        const target = req.paths
        await mkdir(join(target.work, '..', 'out'), { recursive: true })
        await writeFile(join(target.work, '..', 'out', 'summary.md'), 'x\n', 'utf8')
        await waitAbort(ctx.signal)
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
    // 取消之后才放 root 往下走：abort 早于监听器，`waitAbort` 必须照样醒。
    release()
    await done
    expect(h.scheduler.state(nodeId('root'))).toBe('cancelled')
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
    // `#move` 先于 board 落盘，等事件本身，不等状态。
    await until(async () =>
      (await kinds(h.dataRoot)).some((event) => event.kind === 'node-awaiting'),
    )
    expect((await kinds(h.dataRoot)).some((event) => event.kind === 'node-awaiting')).toBe(true)

    await h.scheduler.approve(nodeId('root'))
    await done
    expect(h.scheduler.state(nodeId('root'))).toBe('succeeded')
  })

  it('跑中要批准：放行后同一会话照常收尾', async () => {
    let release = (): void => {}
    const answered = new Promise<void>((resolve) => {
      release = resolve
    })
    const exec: Executor = {
      kind: 'stub',
      capabilities: () => ['stream'],
      async cancel() {},
      async *run(req) {
        yield { kind: 'needs-approval', summary: '看一眼' }
        // 真执行器是会话自己停在那里等答复；这里用一句显式放行模拟，别让状态窗口一瞬就过。
        await answered
        const out = join(req.paths.work, '..', 'out')
        await mkdir(out, { recursive: true })
        await writeFile(join(out, 'summary.md'), 'ok\n', 'utf8')
        yield { kind: 'done', stopReason: 'completed' }
      },
    }
    const h = await harness(graph([node('root')]), exec)
    const done = h.scheduler.start()
    await until(() => h.scheduler.state(nodeId('root')) === 'awaiting-approval')
    expect(h.scheduler.approvals()).toEqual([nodeId('root')])
    await h.scheduler.approve(nodeId('root'))
    release()
    await done
    expect(h.scheduler.state(nodeId('root'))).toBe('succeeded')
    expect((await kinds(h.dataRoot)).some((event) => event.kind === 'node-awaiting')).toBe(true)
  })

  it('已经收尾的节点再点放行不炸', async () => {
    const h = await harness(graph([node('root')]), stub({ writes: { root: 'summary.md' } }))
    await h.scheduler.start()
    expect(h.scheduler.state(nodeId('root'))).toBe('succeeded')
    await expect(h.scheduler.approve(nodeId('root'))).resolves.toBeUndefined()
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
    await until(() => h.scheduler.state(nodeId('a')) === 'running')
    await until(() => h.scheduler.state(nodeId('b')) === 'running')
    h.scheduler.cancel()
    await done
    expect(h.scheduler.state(nodeId('a'))).toBe('cancelled')
    expect((await kinds(h.dataRoot)).at(-1)).toEqual({ kind: 'run-end', status: 'cancelled' })
  })

  it('取消挂在闸门上的 spawn 子节点会回传给父节点的 await', async () => {
    const { executor, seen } = spawnThenWait((ctx) =>
      ctx.spawn({
        name: 'verify',
        kind: 'agent',
        await: true,
        gate: { kind: 'human', summary: '看一下' },
        contract: { objective: '核对', format: 'markdown', boundaries: ['只读'] },
      }),
    )
    const h = await liveHarness(graph([node('root')]), executor)
    const done = h.scheduler.start()
    await until(() => h.scheduler.state(nodeId('root/verify-1')) === 'awaiting-approval')
    h.scheduler.cancel()
    await done
    expect(h.scheduler.state(nodeId('root/verify-1'))).toBe('cancelled')
    expect(h.scheduler.state(nodeId('root'))).toBe('succeeded')
    expect(seen.result).toMatchObject({ state: 'cancelled' })
  }, 20_000)

  it('静态节点先占满会话配额，spawn 回 session-limit-reached', async () => {
    const { executor, seen } = spawnThenWait((ctx) =>
      ctx.spawn({
        name: 'verify',
        kind: 'agent',
        await: true,
        contract: { objective: '核对', format: 'markdown', boundaries: ['只读'] },
      }),
    )
    const h = await liveHarness(graph([node('root')]), executor, 4, { maxSessions: 1 })

    await h.scheduler.start()
    expect(seen.result).toMatchObject({ state: 'rejected', code: 'session-limit-reached' })
    expect(h.scheduler.state(nodeId('root'))).toBe('succeeded')
  }, 20_000)

  it('out+work 超过 diskBytes 就在收尾时判 budget-exceeded', async () => {
    const executor: Executor = {
      kind: 'stub',
      capabilities: () => [],
      async cancel() {},
      async *run(req: RunRequest): AsyncIterable<RunEvent> {
        await mkdir(join(req.paths.work, '..', 'out'), { recursive: true })
        await writeFile(join(req.paths.work, '..', 'out', 'summary.md'), 'x'.repeat(4096), 'utf8')
        yield { kind: 'done', stopReason: 'completed' }
      },
    }
    const h = await harness(graph([node('root', { budget: { diskBytes: 1024 } })]), executor)

    await h.scheduler.start()
    expect(h.scheduler.state(nodeId('root'))).toBe('budget-exceeded')
    const events = await kinds(h.dataRoot)
    expect(events).toContainEqual(
      expect.objectContaining({ kind: 'node-failed', code: 'budget-exceeded' }),
    )
  }, 20_000)

  it('run 进行中 `nodes/` 与 `cas/` 父目录封住，agent 建不了假节点、塞不进 store', async () => {
    let dataRoot = ''
    const tryWrite = async (target: string): Promise<string> => {
      const mark = await writeFile(target, 'x', 'utf8').then(
        () => 'wrote',
        () => 'blocked',
      )
      await rm(target, { force: true })
      return mark
    }
    const executor: Executor = {
      kind: 'stub',
      capabilities: () => [],
      async cancel() {},
      async *run(req: RunRequest): AsyncIterable<RunEvent> {
        const out = join(req.paths.work, '..', 'out')
        await mkdir(out, { recursive: true })
        const sibling = await tryWrite(join(req.paths.work, '..', '..', 'evil'))
        const store = await tryWrite(join(dataRoot, 'cas', 'evil'))
        await writeFile(join(out, 'summary.md'), `${sibling}/${store}`, 'utf8')
        yield { kind: 'done', stopReason: 'completed' }
      },
    }
    const h = await harness(graph([node('root')]), executor)
    dataRoot = h.dataRoot

    await h.scheduler.start()
    expect(h.scheduler.state(nodeId('root'))).toBe('succeeded')
    const expectBlocked = process.platform === 'win32' ? 'blocked' : 'wrote'
    const summary = await readFile(
      join(h.dataRoot, 'runs', 'r1', 'nodes', 'root', 'out', 'summary.md'),
      'utf8',
    )
    expect(summary).toBe(`${expectBlocked}/${expectBlocked}`)
  }, 20_000)

  it('执行器自己报的错误码原样记进 board，不被 summary-missing 盖掉', async () => {
    const executor: Executor = {
      kind: 'stub',
      capabilities: () => [],
      async cancel() {},
      async *run(): AsyncIterable<RunEvent> {
        yield {
          kind: 'done',
          stopReason: 'failed',
          error: { code: 'executor-spawn-failed', message: '作业对象嵌套，拒绝挂载' },
        }
      },
    }
    const h = await harness(graph([node('root')]), executor)

    await h.scheduler.start()
    expect(h.scheduler.state(nodeId('root'))).toBe('failed')
    const events = await kinds(h.dataRoot)
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: 'node-failed',
        code: 'executor-spawn-failed',
        message: '作业对象嵌套，拒绝挂载',
      }),
    )
  }, 20_000)

  it('回放入参对不上就掐掉节点，记 replay-diverged 而不是让它凑合收尾', async () => {
    // 执行器照真机来：spawn 报错时模型往往自己换个说法把它当返回值读完，再照常写 summary。
    const seen: { error?: unknown } = {}
    const executor: Executor = {
      kind: 'stub',
      capabilities: () => [],
      async cancel() {},
      async *run(req: RunRequest, ctx: RunCtx): AsyncIterable<RunEvent> {
        await mkdir(join(req.paths.work, '..', 'out'), { recursive: true })
        try {
          await ctx.spawn({
            name: 'child',
            kind: 'agent',
            contract: { objective: '做事', format: 'markdown', boundaries: ['只读'] },
          })
        } catch (error) {
          seen.error = error
        }
        await writeFile(join(req.paths.work, '..', 'out', 'summary.md'), '凑合\n', 'utf8')
        yield { kind: 'done', stopReason: 'completed' }
      },
    }
    const recorded = [{ spawner: nodeId('root'), requestSha: 'f'.repeat(64) }]
    const h = await liveHarness(graph([node('root')]), executor, 4, {}, recorded)

    await h.scheduler.start()
    expect(seen.error).toMatchObject({ code: 'replay-diverged' })
    expect(h.scheduler.state(nodeId('root'))).toBe('failed')
    const events = await kinds(h.dataRoot)
    expect(events).toContainEqual(
      expect.objectContaining({ kind: 'node-failed', code: 'replay-diverged' }),
    )
    expect(events).toContainEqual({ kind: 'run-end', status: 'failed' })
  }, 20_000)
})

describe('宿主内节点', () => {
  it('join 拼接输入、tool 再拼一次，两者都不占执行器会话', async () => {
    let calls = 0
    const counting: Executor = {
      kind: 'stub',
      capabilities: () => [],
      async cancel() {},
      async *run(req: RunRequest, _ctx: RunCtx): AsyncIterable<RunEvent> {
        calls += 1
        await mkdir(join(req.paths.work, '..', 'out'), { recursive: true })
        await writeFile(
          join(req.paths.work, '..', 'out', 'summary.md'),
          `来自 ${req.nodeId}\n`,
          'utf8',
        )
        yield { kind: 'done', stopReason: 'completed' }
      },
    }
    const h = await harness(
      graph([
        node('root'),
        node('digest', {
          kind: 'join',
          needs: [nodeId('root')],
          inputs: [{ from: { kind: 'node', node: nodeId('root'), path: 'summary.md' } }],
        }),
        node('publish', {
          kind: 'tool',
          tool: 'publish',
          needs: [nodeId('digest')],
          inputs: [{ from: { kind: 'node', node: nodeId('digest'), path: 'summary.md' } }],
        }),
      ]),
      counting,
    )

    await h.scheduler.start()
    expect(calls).toBe(1)
    expect(h.scheduler.state(nodeId('digest'))).toBe('succeeded')
    expect(h.scheduler.state(nodeId('publish'))).toBe('succeeded')
    const digest = await readFile(
      join(h.dataRoot, 'runs', rid, 'nodes', 'digest', 'out', 'summary.md'),
      'utf8',
    )
    expect(digest).toContain('# 汇总：1 份输入')
    expect(digest).toContain('来自 root')
    const publish = await readFile(
      join(h.dataRoot, 'runs', rid, 'nodes', 'publish', 'out', 'summary.md'),
      'utf8',
    )
    expect(publish).toContain('publish')
    expect(publish).toContain('# 汇总：1 份输入')
    const log = await readFile(join(h.dataRoot, 'runs', rid, 'nodes', 'publish', 'acp.log'), 'utf8')
    expect(log).toContain('旧兜底')
  })

  it('有工具面时 tool 节点按全名派发，args 是物化后的 inbox 路径', async () => {
    const seen: { name: string; args: Record<string, unknown> }[] = []
    const tools: SchedulerOptions['tools'] = (_node, _paths) => ({
      list: () => [{ name: 'echo.a', description: '回声', parameters: { type: 'object' } }],
      call: async (name, args) => {
        seen.push({ name, args })
        return `回声 ${(args['inputs'] as readonly string[]).length} 份\n`
      },
    })
    const h = await harness(
      graph([
        node('root'),
        node('publish', {
          kind: 'tool',
          tool: 'echo.a',
          needs: [nodeId('root')],
          inputs: [{ from: { kind: 'node', node: nodeId('root'), path: 'summary.md' } }],
        }),
      ]),
      stub({ writes: { root: 'summary.md' } }),
      4,
      tools,
    )

    await h.scheduler.start()
    expect(h.scheduler.state(nodeId('publish'))).toBe('succeeded')
    expect(seen).toHaveLength(1)
    expect(seen[0]?.name).toBe('echo.a')
    const inputs = seen[0]?.args['inputs'] as string[]
    expect(inputs).toHaveLength(1)
    expect(inputs[0]).toMatch(/nodes[\\/]publish[\\/]inbox[\\/]summary\.md$/)
    const out = await readFile(
      join(h.dataRoot, 'runs', rid, 'nodes', 'publish', 'out', 'summary.md'),
      'utf8',
    )
    expect(out).toContain('回声 1 份')
  })

  it('工具面里没有这个名字就是 tool-not-found', async () => {
    const tools: SchedulerOptions['tools'] = () => ({
      list: () => [{ name: 'echo.a', description: '回声', parameters: { type: 'object' } }],
      call: async () => 'x',
    })
    const h = await harness(
      graph([
        node('root'),
        node('publish', { kind: 'tool', tool: 'ghost.z', needs: [nodeId('root')] }),
      ]),
      stub({ writes: { root: 'summary.md' } }),
      4,
      tools,
    )

    await h.scheduler.start()
    expect(h.scheduler.state(nodeId('publish'))).toBe('failed')
    const events = await kinds(h.dataRoot)
    expect(events).toContainEqual(
      expect.objectContaining({ kind: 'node-failed', code: 'tool-not-found' }),
    )
  })

  it('没有点又不是全名，就照旧拼 inbox，不报 tool-not-found', async () => {
    const tools: SchedulerOptions['tools'] = () => ({
      list: () => [{ name: 'echo.a', description: '回声', parameters: { type: 'object' } }],
      call: async () => 'x',
    })
    const h = await harness(
      graph([
        node('root'),
        node('publish', {
          kind: 'tool',
          tool: 'echo',
          needs: [nodeId('root')],
          inputs: [{ from: { kind: 'node', node: nodeId('root'), path: 'summary.md' } }],
        }),
      ]),
      stub({ writes: { root: 'summary.md' } }),
      4,
      tools,
    )

    await h.scheduler.start()
    expect(h.scheduler.state(nodeId('publish'))).toBe('succeeded')
    const log = await readFile(join(h.dataRoot, 'runs', rid, 'nodes', 'publish', 'acp.log'), 'utf8')
    expect(log).toContain('旧兜底')
  })

  it('常开名是全名，tool 节点也按名字派发', async () => {
    const seen: string[] = []
    const tools: SchedulerOptions['tools'] = () => ({
      list: () => [{ name: 'wh_plugin', description: '装插件', parameters: { type: 'object' } }],
      call: async (name) => {
        seen.push(name)
        return '已装载'
      },
    })
    const h = await harness(
      graph([node('publish', { kind: 'tool', tool: 'wh_plugin' })]),
      stub(),
      4,
      tools,
    )

    await h.scheduler.start()
    expect(seen).toEqual(['wh_plugin'])
    const out = await readFile(
      join(h.dataRoot, 'runs', rid, 'nodes', 'publish', 'out', 'summary.md'),
      'utf8',
    )
    expect(out).toBe('已装载')
  })

  it('工具抛错按其错误码收口', async () => {
    const tools: SchedulerOptions['tools'] = () => ({
      list: () => [{ name: 'echo.a', description: '回声', parameters: { type: 'object' } }],
      call: async () => {
        throw Object.assign(new Error('超过 60000ms 被掐断'), { code: 'plugin-timeout' })
      },
    })
    const h = await harness(
      graph([
        node('root'),
        node('publish', { kind: 'tool', tool: 'echo.a', needs: [nodeId('root')] }),
      ]),
      stub({ writes: { root: 'summary.md' } }),
      4,
      tools,
    )

    await h.scheduler.start()
    expect(h.scheduler.state(nodeId('publish'))).toBe('failed')
    const events = await kinds(h.dataRoot)
    expect(events).toContainEqual(
      expect.objectContaining({ kind: 'node-failed', code: 'plugin-timeout' }),
    )
  })

  it('board 的 node-running 记下本节点的工具面，agent 才能拿到', async () => {
    const tools: SchedulerOptions['tools'] = (node) =>
      node.kind === 'agent'
        ? {
            list: () => [
              { name: 'echo.b', description: '乙', parameters: { type: 'object' } },
              { name: 'echo.a', description: '甲', parameters: { type: 'object' } },
            ],
            call: async () => '',
          }
        : undefined
    let received: readonly string[] | undefined
    const probe: Executor = {
      kind: 'stub',
      capabilities: () => [],
      async cancel() {},
      async *run(req: RunRequest, ctx: RunCtx): AsyncIterable<RunEvent> {
        received = ctx.tools?.list().map((item) => item.name)
        await mkdir(req.paths.out, { recursive: true })
        await writeFile(join(req.paths.out, 'summary.md'), 'x\n', 'utf8')
        yield { kind: 'done', stopReason: 'completed' }
      },
    }
    const h = await harness(graph([node('root')]), probe, 4, tools)

    await h.scheduler.start()
    expect(received).toEqual(['echo.b', 'echo.a'])
    const events = await kinds(h.dataRoot)
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: 'node-running',
        node: 'root',
        tools: ['echo.a', 'echo.b'],
      }),
    )
  })

  it('上游摘要超过声明上限时按字节截断，留一行说明', async () => {
    const fat: Executor = {
      kind: 'stub',
      capabilities: () => [],
      async cancel() {},
      async *run(req: RunRequest, _ctx: RunCtx): AsyncIterable<RunEvent> {
        await mkdir(join(req.paths.out), { recursive: true })
        await writeFile(join(req.paths.out, 'summary.md'), `${'长'.repeat(400)}\n`, 'utf8')
        yield { kind: 'done', stopReason: 'completed' }
      },
    }
    const h = await harness(
      graph([
        node('root', { outputs: [{ path: 'summary.md', mediaType: 'text/markdown' }] }),
        node('digest', {
          kind: 'join',
          needs: [nodeId('root')],
          inputs: [{ from: { kind: 'node', node: nodeId('root'), path: 'summary.md' } }],
          outputs: [{ path: 'summary.md', mediaType: 'text/markdown', maxBytes: 512 }],
        }),
      ]),
      fat,
    )

    await h.scheduler.start()
    expect(h.scheduler.state(nodeId('digest'))).toBe('succeeded')
    const body = await readFile(
      join(h.dataRoot, 'runs', rid, 'nodes', 'digest', 'out', 'summary.md'),
      'utf8',
    )
    expect(Buffer.byteLength(body, 'utf8')).toBeLessThanOrEqual(512)
    expect(body).toContain('已截断')
    expect(body).not.toContain('\uFFFD')
  })
})

describe('模型下发', () => {
  const seen = new Map<string, string | undefined>()
  const talker: Executor = {
    kind: 'stub',
    capabilities: () => ['stream'],
    async cancel() {},
    async *run(req: RunRequest, ctx: RunCtx): AsyncIterable<RunEvent> {
      const id = req.nodeId as string
      seen.set(id, req.model)
      if (id === 'root') {
        await ctx.spawn({
          name: 'child',
          kind: 'agent',
          contract: { objective: '做事', format: 'markdown', boundaries: ['只读'] },
          await: false,
        })
      }
      await mkdir(join(req.paths.work, '..', 'out'), { recursive: true })
      await writeFile(join(req.paths.work, '..', 'out', 'summary.md'), `来自 ${id}\n`, 'utf8')
      yield { kind: 'done', stopReason: 'completed' }
    },
  }

  it('静态节点用表里的模型，动态子节点继承父节点', async () => {
    const dataRoot = await workspace()
    const pool = new SessionPool(4)
    let scheduler: Scheduler | null = null
    const runtime = createSpawnRuntime({
      dataRoot,
      runId: rid,
      pool,
      launch: (spawned, request) => {
        if (scheduler === null) throw new Error('调度器没先建好')
        return scheduler.launchSpawned(spawned, request)
      },
      limits: { ...DEFAULT_SPAWN_LIMITS, maxSessions: 200 },
    })
    scheduler = new Scheduler({
      dataRoot,
      runId: rid,
      graph: graph([node('root')]),
      runtime,
      executor: talker,
      models: new Map([[nodeId('root'), 'deep/m']]),
    })

    await scheduler.start()
    expect(seen.get('root')).toBe('deep/m')
    expect(seen.get('root/child-1')).toBe('deep/m')
  })

  it('表里没有的节点不设模型，交给执行器兜底', async () => {
    const dataRoot = await workspace()
    const pool = new SessionPool(4)
    const runtime = createSpawnRuntime({ dataRoot, runId: rid, pool, launch: async () => {} })
    const scheduler = new Scheduler({
      dataRoot,
      runId: rid,
      graph: graph([node('root')]),
      runtime,
      executor: talker,
    })
    await scheduler.start()
    expect(seen.get('root')).toBeUndefined()
  })
})

describe('skill', () => {
  const ref = (name: string): SkillRef => ({
    name: skillName(name),
    sha256: 'a'.repeat(64),
    root: `C:/skills/${name}`,
  })

  const line = (raw: string, skills: readonly string[] = []): Node =>
    node(raw, {
      contract: { objective: '做事', format: 'markdown', boundaries: ['只读'] },
      ...(skills.length === 0 ? {} : { skills: skills.map((name) => skillName(name)) }),
    })

  it('解析失败的节点直接落 failed，执行器不跑', async () => {
    let ran = 0
    const exec: Executor = {
      kind: 'stub',
      capabilities: () => ['stream'],
      async cancel() {},
      async *run() {
        ran += 1
        yield { kind: 'done', stopReason: 'completed' }
      },
    }
    const { scheduler, dataRoot } = await harness(
      graph([line('root', ['a'])]),
      exec,
      4,
      undefined,
      async () => {
        throw Object.assign(new Error('没有装 skill `a`'), { code: 'skill-not-found' })
      },
    )

    await scheduler.start()
    expect(ran).toBe(0)
    const events = (await readBoard(dataRoot, rid)).map((item) => item.event)
    expect(events.find((event) => event.kind === 'node-failed')).toMatchObject({
      node: 'root',
      code: 'skill-not-found',
    })
  })

  it('keep-work：别的节点照常跑，失败的只挡下游', async () => {
    const { scheduler, dataRoot } = await harness(
      graph(
        [line('root', ['a']), line('other'), { ...line('child', ['b']), needs: [nodeId('root')] }],
        { onFailure: 'keep-work' },
      ),
      stub({ writes: { other: 'summary.md' } }),
      4,
      undefined,
      async (target) => {
        if (target.id === 'root') throw Object.assign(new Error('坏'), { code: 'skill-drift' })
        return [ref('b')]
      },
    )

    await scheduler.start()
    const events = (await readBoard(dataRoot, rid)).map((item) => item.event)
    const done = events.flatMap((event) => (event.kind === 'node-done' ? [event.node] : []))
    expect(done).toEqual(['other'])
    expect(scheduler.state(nodeId('child'))).toBe('blocked')
  })

  it('没有任何 skill 时 run-start 带空集哈希', async () => {
    const { scheduler, dataRoot } = await harness(graph([line('root')]), stub())
    await scheduler.start()
    const start = (await readBoard(dataRoot, rid)).find((item) => item.event.kind === 'run-start')
    expect(start?.event).toMatchObject({ skillSetSha: skillSetSha([]) })
  })

  it('run-start 记的是成功解析出来的那一版，且交给执行器', async () => {
    const seen: SkillRef[][] = []
    const exec: Executor = {
      kind: 'stub',
      capabilities: () => ['stream'],
      async cancel() {},
      async *run(req) {
        seen.push([...req.skills])
        yield { kind: 'done', stopReason: 'completed' }
      },
    }
    const one = ref('a')
    const { scheduler, dataRoot } = await harness(
      graph([line('root', ['a'])]),
      exec,
      4,
      undefined,
      async () => [one],
    )

    await scheduler.start()
    expect(seen).toEqual([[one]])
    const start = (await readBoard(dataRoot, rid)).find((item) => item.event.kind === 'run-start')
    expect(start?.event).toMatchObject({ skillSetSha: skillSetSha([one]) })
  })

  it('同名 skill 在两个节点只算一次哈希', async () => {
    const one = ref('a')
    const { scheduler, dataRoot } = await harness(
      graph([line('root', ['a']), line('other', ['a'])]),
      stub(),
      4,
      undefined,
      async () => [one],
    )

    await scheduler.start()
    const start = (await readBoard(dataRoot, rid)).find((item) => item.event.kind === 'run-start')
    expect(start?.event).toMatchObject({ skillSetSha: skillSetSha([one]) })
  })

  it('没接插件时 pluginSetSha 是空集哈希', async () => {
    const { scheduler, dataRoot } = await harness(graph([line('root')]), stub())
    await scheduler.start()
    const start = (await readBoard(dataRoot, rid)).find((item) => item.event.kind === 'run-start')
    expect(start?.event).toMatchObject({ pluginSetSha: pluginSetSha([]) })
  })

  it('装了插件就把集合哈希记进 run-start', async () => {
    const pins = [
      { name: 'echo', treeSha: 'a'.repeat(64) },
      { name: 'blur', treeSha: 'b'.repeat(64) },
    ]
    const { scheduler, dataRoot } = await harness(
      graph([line('root')]),
      stub(),
      4,
      undefined,
      undefined,
      pluginSetSha(pins),
    )
    await scheduler.start()
    const start = (await readBoard(dataRoot, rid)).find((item) => item.event.kind === 'run-start')
    expect(start?.event).toMatchObject({ pluginSetSha: pluginSetSha(pins) })
    expect(pluginSetSha(pins)).not.toBe(pluginSetSha([]))
  })
})

describe('断点重来', () => {
  /** 同一 dataRoot 再起一遍：强杀之后接管的样子。节点有输入 —— 重物化会真的再写一次 inbox。 */
  const again = async (dataRoot: string): Promise<Scheduler> => {
    const blob = await new Cas(casRoot(dataRoot)).put(Buffer.from('topic 正文\n'))
    const runtime = createSpawnRuntime({
      dataRoot,
      runId: rid,
      pool: new SessionPool(1),
      launch: async () => {},
    })
    runtime.graphInput('topic', { sha256: blob.sha256, bytes: blob.size })
    return new Scheduler({
      dataRoot,
      runId: rid,
      graph: graph([
        node('root', { inputs: [{ from: { kind: 'graph', name: 'topic' }, as: 'topic.md' }] }),
      ]),
      runtime,
      executor: stub({ writes: { root: 'summary.md' } }),
    })
  }

  it('inbox 还冻着也能再跑一遍：起手先 reset，收尾再上锁', async () => {
    const dataRoot = await workspace()
    const first = await again(dataRoot)
    await first.start()
    expect(first.state(nodeId('root'))).toBe('succeeded')

    // 强杀的样子：收尾的 resetTree 没跑完，只读 ACL 还留在 inbox 上。
    await readOnly(join(nodeDir(dataRoot, rid, nodeId('root')), 'inbox'))

    const second = await again(dataRoot)
    await second.start()
    expect(second.state(nodeId('root'))).toBe('succeeded')
    // 真写进去了：第二次物化把 inbox 的字节重写了一遍（不是「没输入所以没写」的空跑）。
    expect(
      await readFile(join(nodeDir(dataRoot, rid, nodeId('root')), 'inbox', 'topic.md'), 'utf8'),
    ).toBe('topic 正文\n')
  }, 20_000)
})

describe('死锁兜底', () => {
  it('needs 成环时不会永远挂住：没跑成的落 blocked，run 收 failed', async () => {
    const h = await harness(
      graph([node('a', { needs: [nodeId('b')] }), node('b', { needs: [nodeId('a')] })]),
      stub(),
    )
    let timerId: NodeJS.Timeout | undefined
    const hung = new Promise<'hung'>((resolve) => {
      timerId = setTimeout(() => resolve('hung'), 5000)
    })
    const outcome = await Promise.race([h.scheduler.start().then(() => 'settled' as const), hung])
    if (timerId !== undefined) clearTimeout(timerId)
    expect(outcome).toBe('settled')
    expect(h.scheduler.state(nodeId('a'))).toBe('blocked')
    expect(h.scheduler.state(nodeId('b'))).toBe('blocked')
    const events = await kinds(h.dataRoot)
    expect(events.at(-1)).toEqual({ kind: 'run-end', status: 'failed' })
    expect(
      events.filter((event) => event.kind === 'node-failed').map((event) => event.code),
    ).toEqual(['needs-stalled', 'needs-stalled'])
  }, 20_000)
})

describe('onFailure', () => {
  it('abort：任一节点失败就掐整跑，还没跑的节点不再放行', async () => {
    const h = await harness(
      graph([node('root'), node('a')], { onFailure: 'abort' }),
      stub({ fail: ['root'], writes: { a: 'summary.md' } }),
      1,
    )
    await h.scheduler.start()
    expect(h.scheduler.state(nodeId('root'))).toBe('failed')
    expect(h.scheduler.state(nodeId('a'))).toBe('blocked')
    const events = await kinds(h.dataRoot)
    expect(events.at(-1)).toEqual({ kind: 'run-end', status: 'failed' })
    expect(
      events.some((event) => event.kind === 'node-running' && event.node === nodeId('a')),
    ).toBe(false)
    expect(
      events.find((event) => event.kind === 'node-failed' && event.node === nodeId('a')),
    ).toMatchObject({ code: 'aborted' })
  }, 20_000)

  it('abort：正在跑的节点收 abort，记 cancelled 而不是等它跑完', async () => {
    const h = await harness(
      graph([node('boom'), node('slow')], { onFailure: 'abort' }),
      stub({ fail: ['boom'], hang: ['slow'] }),
      2,
    )
    await h.scheduler.start()
    expect(h.scheduler.state(nodeId('boom'))).toBe('failed')
    expect(h.scheduler.state(nodeId('slow'))).toBe('cancelled')
    const events = await kinds(h.dataRoot)
    expect(events.at(-1)).toEqual({ kind: 'run-end', status: 'failed' })
  }, 20_000)
})
