import { exec } from 'node:child_process'
import { appendFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import {
  assertSummary,
  canTransitionNode,
  MAX_CONCURRENT_SESSIONS,
  pluginSetSha,
  skillSetSha,
  SUMMARY_MAX_BYTES,
  type ContextPack,
  type Executor,
  type GraphDef,
  type Node,
  type NodeId,
  type NodePaths,
  type NodeState,
  type RunEvent,
  type RunId,
  type SkillRef,
  type SpawnRequest,
  type ToolHost,
  type Usage,
} from '@wh/contracts'
import { readOnly, resetTree, seal, unseal, writable } from '@wh/sandbox'
import { commitOutputs } from './commit.ts'
import { ledgerResolver, type SpawnRuntime } from './host.ts'
import { casRoot, nodeDir, nodesRoot, outDir, runDir } from './layout.ts'
import type { SessionPool } from './lease.ts'
import { materialize } from './materialize.ts'
import { ReplayDivergedError, type SpawnNode } from './spawn.ts'

const run = promisify(exec)

/** 目录树总字节。读不全（文件正被删/写）就按已知的算。 */
async function treeBytes(dir: string): Promise<number> {
  let total = 0
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      total += await treeBytes(path).catch(() => 0)
    } else {
      total += await stat(path).then(
        (info) => info.size,
        () => 0,
      )
    }
  }
  return total
}

/**
 * 宿主节点没有模型可蒸馏，只能按节点声明的上限截断，截在 UTF-8 边界上。
 * 末尾留一行说明，别让截断变静默。
 */
function clampSummary(text: string, limit: number): string {
  if (Buffer.byteLength(text, 'utf8') <= limit) return text
  const marker = `\n\n…（超 ${limit} 字节，已截断）\n`
  const room = Math.max(0, limit - Buffer.byteLength(marker, 'utf8'))
  let head = Buffer.from(text, 'utf8').subarray(0, room).toString('utf8')
  if (head.endsWith('\uFFFD')) head = head.slice(0, -1)
  return `${head}${marker}`
}

export class NodeTransitionError extends Error {
  readonly code = 'illegal-transition'
  constructor(
    readonly node: NodeId,
    from: NodeState,
    to: NodeState,
  ) {
    super(`${node} 不能从 ${from} 走到 ${to}`)
    this.name = 'NodeTransitionError'
  }
}

export interface SchedulerOptions {
  readonly dataRoot: string
  readonly runId: RunId
  readonly graph: GraphDef
  /** 编译后图的内容哈希，写进 `run-start` 供复现定位。 */
  readonly graphSha?: string
  /** 本 run 装载的插件集合哈希；不接就是空集（没有插件）。 */
  readonly pluginSetSha?: string
  readonly runtime: SpawnRuntime
  readonly executor: Executor
  /** 回归重放：给节点就用这份冻结包，不再解析输入。 */
  readonly frozen?: (node: NodeId) => ContextPack | undefined
  /**
   * 每个 agent 节点这一跑用的模型，已经过连接表校验。
   * 不在表里的节点（host、动态子节点）由执行器兜底；动态子节点继承父节点的模型。
   */
  readonly models?: ReadonlyMap<NodeId, string>
  /**
   * 本节点能用的插件工具面；`undefined` = 只有执行器自己的入口。
   * `tool` 节点靠它派发，agent 节点靠它挂 MCP 目录。
   */
  readonly tools?: (
    node: Node,
    paths: NodePaths,
    log: (line: string) => void,
  ) => ToolHost | undefined
  /**
   * 解析一个节点声明的 skill。**`start()` 里一次全解完**，失败不烧 token。
   * 不接就等于没有 skill；装了扩展却没接是调用方的疏忽，退回空集合。
   */
  readonly skills?: (node: Node) => Promise<readonly SkillRef[]>
}

/**
 * 调度器。**放行只算 `needs`，并发只在会话那一层**：
 * 一次 `#drain()` 把当前能跑的都放出去，有节点落定就再算一轮。
 *
 * 三条硬规矩：
 * - ready 只由 `needs` 全成功决定，别的关系不算。
 * - 会话并发走池；`tool`/`join` 不占池。
 * - 失败向下传染成 `blocked`，已终态的不再动。
 */
export class Scheduler {
  readonly #states = new Map<NodeId, NodeState>()
  readonly #nodes = new Map<NodeId, Node>()
  readonly #aborts = new Map<NodeId, AbortController>()
  readonly #usage = new Map<NodeId, Required<Usage>>()
  readonly #budgetHit = new Set<NodeId>()
  readonly #diverged = new Map<NodeId, ReplayDivergedError>()
  readonly #errors = new Map<NodeId, { readonly code: string; readonly message: string }>()
  readonly #weighed = new Map<NodeId, number>()
  readonly #models = new Map<NodeId, string>()
  readonly #logs = new Map<NodeId, string[]>()
  readonly #skillRefs = new Map<NodeId, readonly SkillRef[]>()
  #settled: ((status: string) => void) | null = null
  #idleWait: (() => void) | null = null
  #version = 0
  readonly #inflight = new Set<NodeId>()
  #done = false
  #status: 'running' | 'cancelled' | 'aborted' = 'running'

  constructor(readonly options: SchedulerOptions) {}

  /**
   * 会话池只认 `SpawnController` 手上那一份：运行期 spawn 出来的子节点和静态节点
   * 必须抢同一个池，否则两套并发各算各的，限额形同虚设。
   */
  get #pool(): SessionPool {
    return this.options.runtime.controller.pool
  }

  state(id: NodeId): NodeState | undefined {
    return this.#states.get(id)
  }

  usage(id: NodeId): Required<Usage> | undefined {
    return this.#usage.get(id)
  }

  logs(id: NodeId): readonly string[] {
    return this.#logs.get(id) ?? []
  }

  /** 当前所有节点状态（供 CLI 收尾汇总）。 */
  states(): readonly (readonly [NodeId, NodeState])[] {
    return [...this.#states]
  }

  /** 停在人工闸门上、等着被放行的节点。 */
  approvals(): readonly NodeId[] {
    return [...this.#states].flatMap(([id, state]) => (state === 'awaiting-approval' ? [id] : []))
  }

  /** 闸门说明，供 CLI 展示。 */
  gateSummary(id: NodeId): string | undefined {
    const gate = this.#nodes.get(id)?.gate
    return gate?.kind === 'human' ? gate.summary : undefined
  }

  /** 把运行期 spawn 出来的节点挂进调度器并开跑。lease 已由 `SpawnController` 占好。 */
  async launchSpawned(node: SpawnNode, request: SpawnRequest): Promise<void> {
    const asNode: Node = {
      id: node.id,
      kind: node.kind,
      parent: node.spawnedBy ?? node.id,
      spawnedBy: node.spawnedBy ?? node.id,
      contract: request.contract,
      outputs: node.outputs,
      ...(request.inputs === undefined ? {} : { inputs: request.inputs }),
      ...(request.needs === undefined ? {} : { needs: request.needs }),
      ...(request.budget === undefined ? {} : { budget: request.budget }),
      ...(request.gate === undefined ? {} : { gate: request.gate }),
      ...(request.share === undefined ? {} : { share: request.share }),
      ...(request.tool === undefined ? {} : { tool: request.tool }),
      ...(node.kind === 'agent' ? { executor: 'opencode-acp' } : {}),
    }
    this.#nodes.set(asNode.id, asNode)
    this.#states.set(asNode.id, 'pending')
    // 动态子节点不写模型：跟着 spawn 它的父节点走，父节点没有就不设。
    const inherited = this.#models.get(node.spawnedBy ?? node.id)
    if (inherited !== undefined) this.#models.set(asNode.id, inherited)
    await this.#launch(asNode, null)
  }

  async start(): Promise<void> {
    const { graph, runtime, dataRoot, runId } = this.options
    // 图上的并发就是池宽；夹到硬顶内，别信手写值。
    this.#pool.resize(Math.min(graph.concurrency.maxConcurrentSessions, MAX_CONCURRENT_SESSIONS))
    runtime.seedGraph(graph.nodes, () => 'pending')
    // 静态 agent 节点也会真开会话，先记进配额，别让 maxSessions 只管 spawn。
    runtime.controller.seedSessions(graph.nodes.filter((node) => node.kind === 'agent').length)
    for (const node of graph.nodes) {
      this.#nodes.set(node.id, node)
      this.#states.set(node.id, 'pending')
    }
    for (const [id, model] of this.options.models ?? []) this.#models.set(id, model)

    // skill 在起会话、写 run-start 之前全部解析：缺件/漂移在这里就落成节点失败，
    // 不烧 token；集合哈希随之固定，事后能复现这一跑用的是哪一版。
    const unresolved: { readonly node: Node; readonly error: unknown }[] = []
    for (const node of graph.nodes) {
      if (node.kind !== 'agent' || (node.skills ?? []).length === 0) continue
      try {
        const refs = await (this.options.skills?.(node) ?? [])
        if (refs.length > 0) this.#skillRefs.set(node.id, refs)
      } catch (error) {
        unresolved.push({ node, error })
      }
    }
    const skillSha = skillSetSha([...this.#skillRefs.values()].flat())

    // `cas/` 与 `nodes/` 是 run 期间 agent 最不该动的两个父目录：封住。
    // 宿主自己的写入走 `withWritableDir` 开短窗口；run 收尾再统一解封（归档要能读能改）。
    await mkdir(casRoot(dataRoot), { recursive: true })
    await mkdir(nodesRoot(dataRoot, runId), { recursive: true })
    // 上一跑被强杀（或 resume 进跑过的 run）时，节点目录上还留着上一轮的 ACE：
    // inbox / out 的只读 DENY 会让重物化写不进 inbox（EPERM）、重跑写不进产物。
    // 起手先把整棵 run 复位（回到继承权限），下面再按本轮重新 seal / lock。
    await resetTree(runDir(dataRoot, runId)).catch(() => {})
    await seal(casRoot(dataRoot))
    await seal(nodesRoot(dataRoot, runId))
    await runtime.board({
      kind: 'run-start',
      graph: { id: graph.id, version: graph.version },
      title: graph.title,
      ...(this.options.graphSha === undefined ? {} : { graphSha: this.options.graphSha }),
      pluginSetSha: this.options.pluginSetSha ?? pluginSetSha([]),
      skillSetSha: skillSha,
    })
    // 节点还停在 `pending`：skill 解析失败是起会话之前的事，直落 `failed`
    // （`pending → failed` 就为这种前置失败开着），别人的节点不受牵连。
    for (const { node, error } of unresolved) {
      await this.#fail(node.id, codeOf(error), messageOf(error))
    }

    const settled = new Promise<string>((resolve) => {
      this.#settled = resolve
    })
    void this.#loop()
    const status = await settled
    await resetTree(runDir(dataRoot, runId)).catch(() => {})
    await unseal(casRoot(dataRoot)).catch(() => {})
    await runtime.board({ kind: 'run-end', status })
    this.#pool.close()
  }

  /**
   * 人工闸门放行。
   *
   * 只有 `awaiting-approval` 需要动状态；跑中闸门是会话自己停在那里等的，
   * 人点得慢一点、会话已经收尾了也很常见，那时再点一下不该炸——按已放行算。
   * 真正没意义的只有还没开跑的 `pending`。
   */
  async approve(id: NodeId): Promise<void> {
    const state = this.#states.get(id)
    if (state === 'awaiting-approval') {
      this.#move(id, 'ready')
      this.#notify()
      return
    }
    if (state !== undefined && state !== 'pending') return
    throw new NodeTransitionError(id, state ?? 'pending', 'running')
  }

  /** 取消整 run：在跑的收 abort，没跑的直接掐掉。 */
  cancel(): void {
    this.#stopRun('cancelled', 'cancelled', 'run 已取消')
  }

  /**
   * onFailure: abort —— 任一节点失败就掐掉整跑：没跑的收 blocked/cancelled，在跑的 abort。
   * 与 cancel() 的差别只在最后判定：这里是 failed（确有节点失败），不是 cancelled。
   */
  #abortRun(): void {
    if (this.#status !== 'running') return
    this.#stopRun('aborted', 'aborted', 'onFailure=abort：已有一个节点失败，整跑中止')
  }

  #stopRun(status: 'cancelled' | 'aborted', code: string, message: string): void {
    this.#status = status
    for (const [id, state] of this.#states) {
      if (state === 'pending') {
        this.#move(id, 'blocked')
        void this.options.runtime.fail(id, { state: 'blocked', code, message })
      } else if (state === 'ready' || state === 'awaiting-approval') {
        this.#move(id, 'cancelled')
        void this.options.runtime.fail(id, { state: 'cancelled', code, message })
      }
    }
    for (const abort of this.#aborts.values()) abort.abort()
    this.#pool.close()
    this.#notify()
  }

  /**
   * 唯一的推进循环。一次把当前能跑的都放出去，然后等到有状态变化再算下一轮。
   * 只允许有一个循环在跑（由 `start` 起），状态变化只叫醒它，不再递归调用。
   */
  async #loop(): Promise<void> {
    while (!this.#done) {
      const ready = [...this.#states.entries()]
        .filter(
          ([id, state]) =>
            (state === 'pending' || state === 'ready') &&
            !this.#inflight.has(id) &&
            this.#ready(id),
        )
        .map(([id]) => id)

      const mark = this.#version
      let started = 0
      for (const id of ready) {
        const node = this.#nodes.get(id)
        if (node === undefined) continue
        // 会话位在这里同步占：占不到就留在 pending，下一轮再说。
        // 先放出去再排队的话，同一批里所有节点都会看到 active 还是 0，一起穿过闸。
        const gated = node.gate?.kind === 'human' && this.#states.get(id) === 'pending'
        const lease = node.kind === 'agent' && !gated ? this.#pool.tryAcquire() : null
        if (node.kind === 'agent' && !gated && lease === null) continue
        started += 1
        void this.#launch(node, lease)
      }

      if (!this.#alive()) {
        this.#finish()
        return
      }
      // 死锁兜底：没有在飞的、也没有等人工批准的节点，可放行的却一个都没放出去
      // → 不会再有 #notify 来了。把还停在 pending / ready 的收成 blocked，别永远挂在 #idle() 上。
      if (started === 0 && this.#inflight.size === 0 && this.#stalled()) {
        await this.#settleStalled()
        this.#finish()
        return
      }
      // 放出去的那一批里可能已经有人落定并调过 `#notify()`，别把叫醒信号漏掉。
      if (started > 0 && this.#version === mark) await Promise.resolve()
      if (this.#version === mark) await this.#idle()
    }
  }

  /** 还有 pending / ready，却没有任何能再推进它的东西（在飞 / running / 等人工批准）。 */
  #stalled(): boolean {
    let waiting = false
    let movable = false
    for (const state of this.#states.values()) {
      if (state === 'running' || state === 'awaiting-approval') waiting = true
      if (state === 'pending' || state === 'ready') movable = true
    }
    return movable && !waiting
  }

  /** 死锁收尾：把还在 pending / ready 的节点按 blocked 落账（board 上能看到原因）。 */
  async #settleStalled(): Promise<void> {
    for (const [id, state] of [...this.#states.entries()]) {
      if (state !== 'pending' && state !== 'ready') continue
      this.#move(id, 'blocked')
      await this.options.runtime.fail(id, {
        state: 'blocked',
        code: 'needs-stalled',
        message: '没有可放行的节点，也不会再有状态变化（needs 成环或依赖不可达）',
      })
    }
  }

  #alive(): boolean {
    return [...this.#states.values()].some(
      (state) =>
        state === 'pending' ||
        state === 'ready' ||
        state === 'running' ||
        state === 'awaiting-approval',
    )
  }

  #idle(): Promise<void> {
    return new Promise((resolve) => {
      this.#idleWait = resolve
    })
  }

  #finish(): void {
    if (this.#done) return
    this.#done = true
    const bad = [...this.#states.values()].some(
      (state) => state !== 'succeeded' && state !== 'skipped',
    )
    const status = this.#status === 'cancelled' ? 'cancelled' : bad ? 'failed' : 'succeeded'
    this.#settled?.(status)
  }

  #ready(id: NodeId): boolean {
    const node = this.#nodes.get(id)
    if (node === undefined) return false
    return (node.needs ?? []).every((need) => this.#states.get(need) === 'succeeded')
  }

  async #launch(node: Node, acquired: (() => void) | null): Promise<void> {
    this.#inflight.add(node.id)
    const lease = acquired
    try {
      if (node.gate?.kind === 'human' && this.#states.get(node.id) === 'pending') {
        this.#move(node.id, 'awaiting-approval')
        await this.options.runtime.board({
          kind: 'node-awaiting',
          node: node.id,
          summary: node.gate.summary,
        })
        return
      }

      const before = this.#states.get(node.id)
      if (before !== 'pending' && before !== 'ready') return
      this.#move(node.id, 'ready')
      // 占位到真正开跑之间仍可能被 cancel 掐掉（含 human 闸门放行后），位子在 finally 还。
      if (this.#states.get(node.id) !== 'ready') return

      const abort = new AbortController()
      this.#aborts.set(node.id, abort)
      this.#move(node.id, 'running')

      try {
        const paths: NodePaths = {
          work: `${nodeDir(this.options.dataRoot, this.options.runId, node.id)}/work`,
          inbox: `${nodeDir(this.options.dataRoot, this.options.runId, node.id)}/inbox`,
          out: `${nodeDir(this.options.dataRoot, this.options.runId, node.id)}/out`,
        }
        const logNode = (line: string): void => void this.#appendLog(node.id, line)
        const tools = this.options.tools?.(node, paths, logNode)

        await this.options.runtime.board({
          kind: 'node-running',
          node: node.id,
          executor: node.kind === 'agent' ? this.options.executor.kind : 'host',
          tools: (tools?.list().map((tool) => tool.name) ?? []).sort(),
        })
        const budget = { ...this.options.graph.budget, ...node.budget }
        const frozen = this.options.frozen?.(node.id)
        const { pack } = await materialize({
          dataRoot: this.options.dataRoot,
          runId: this.options.runId,
          node,
          depth: this.#depth(node.id),
          budget,
          resolve: ledgerResolver(this.options.runtime.ledger),
          ...(frozen === undefined ? {} : { frozen }),
          ...(tools === undefined ? {} : { tools: tools.list() }),
        })
        await this.options.runtime.board({
          kind: 'pack-frozen',
          node: node.id,
          manifestSha: pack.manifestSha,
          detail: `${pack.entries.length} 个输入 / ${pack.totalBytes} 字节`,
        })
        await this.#lock(node)

        // 物化/上锁期间就可能被取消，此时监听器还没挂到执行器上。
        if (abort.signal.aborted) {
          const budget = this.#budgetHit.has(node.id)
          await this.#fail(
            node.id,
            budget ? 'budget-exceeded' : 'cancelled',
            budget ? '触到节点预算' : '启动前被取消',
            budget ? 'budget-exceeded' : 'cancelled',
          )
          return
        }

        // `join`/`tool` 在宿主进程内跑，不占会话、不烧 token。
        if (node.kind !== 'agent') {
          await this.#hostRun(node, paths, abort.signal, tools)
          return
        }

        const timer = setTimeout(() => {
          this.#budgetHit.add(node.id)
          abort.abort()
        }, budget.wallMs)

        try {
          const model = this.#models.get(node.id)
          const events = this.options.executor.run(
            {
              runId: this.options.runId,
              nodeId: node.id,
              ...(node.parent === undefined ? {} : { spawnedBy: node.parent }),
              graph: { id: this.options.graph.id, version: this.options.graph.version },
              depth: this.#depth(node.id),
              paths,
              pack,
              contract: node.contract,
              ...(model === undefined ? {} : { model }),
              skills: this.#skillRefs.get(node.id) ?? [],
              budget,
              env: {},
            },
            {
              signal: abort.signal,
              log: (line) => void this.#appendLog(node.id, line),
              ...(tools === undefined ? {} : { tools }),
              spawn: async (request) => {
                try {
                  return await this.options.runtime.controller.spawn(node.id, request)
                } catch (error) {
                  // 回放分叉不是「再换一种问法」能救的：记录的图已经和这次不符，跑下去只会
                  // 混进上一轮的产物。掐掉本节点，收尾记 replay-diverged。
                  if (error instanceof ReplayDivergedError) {
                    this.#diverged.set(node.id, error)
                    abort.abort()
                  }
                  throw error
                }
              },
            },
          )

          let stop = 'completed'
          for await (const event of events)
            stop = await this.#event(node.id, event, stop, abort, budget.tokens, budget.diskBytes)
          clearTimeout(timer)
          await this.#settleFromStop(node, stop)
        } finally {
          clearTimeout(timer)
        }
      } finally {
        this.#aborts.delete(node.id)
      }
    } catch (error) {
      await this.#fail(node.id, codeOf(error), messageOf(error))
    } finally {
      lease?.()
      this.#inflight.delete(node.id)
      this.#notify()
    }
  }

  async #event(
    id: NodeId,
    event: RunEvent,
    stop: string,
    abort: AbortController,
    tokenCap: number,
    diskCap: number,
  ): Promise<string> {
    switch (event.kind) {
      case 'usage': {
        const total = this.#usage.get(id) ?? { inputTokens: 0, outputTokens: 0, wallMs: 0 }
        const next = {
          inputTokens: total.inputTokens + event.usage.inputTokens,
          outputTokens: total.outputTokens + event.usage.outputTokens,
          wallMs: total.wallMs + event.usage.wallMs,
        }
        this.#usage.set(id, next)
        if (next.inputTokens + next.outputTokens > tokenCap) {
          this.#budgetHit.add(id)
          abort.abort()
        }
        return stop
      }
      case 'done':
        // 执行器自己报的错要原样留下：否则会被收产物时的 `summary-missing` 盖掉。
        if (event.error !== undefined) this.#errors.set(id, event.error)
        return event.stopReason
      case 'needs-approval':
        this.#move(id, 'awaiting-approval')
        await this.options.runtime.board({
          kind: 'node-awaiting',
          node: id,
          summary: event.summary,
        })
        return stop
      case 'tool-call':
        await this.#appendLog(id, `→ ${event.tool} ${JSON.stringify(event.input).slice(0, 160)}`)
        return stop
      case 'tool-result':
        await this.#appendLog(
          id,
          `${event.ok ? '✓' : '✗'} ${event.output.replace(/\s+/g, ' ').slice(0, 200)}`,
        )
        // 磁盘只能边跑边量：等收尾时再量，进程可能已经把盘撑爆了。
        await this.#weigh(id, diskCap, abort)
        return stop
      case 'text':
        await this.#appendLog(id, event.delta)
        return stop
      default:
        return stop
    }
  }

  /** 闸门里的 assert：跑不通就失败，细节直接进错误信息。 */
  async #assertGate(node: Node): Promise<string | null> {
    if (node.gate?.kind !== 'assert') return null
    try {
      await run(node.gate.command, {
        cwd: `${nodeDir(this.options.dataRoot, this.options.runId, node.id)}/work`,
        timeout: node.gate.timeoutMs ?? 60_000,
        windowsHide: true,
      })
      return null
    } catch (error) {
      return messageOf(error)
    }
  }

  /**
   * `join`/`tool` 的宿主实现。
   *
   * `join` 把 inbox 里的输入按文件名顺序拼成 `out/summary.md`。
   *
   * `tool` 先按全名精确找注册表（插件工具是 `<plugin>.<tool>`，宿主工具是
   * `wh_plugin`/`wh_skill`）：找到就调，`args` 是
   * `{ inputs: [<inbox 里已物化的绝对路径>…] }`，返回文本写成 summary。
   * 带 `.` 又找不到 → `tool-not-found`，不重试。名字里没有 `.` 又不是注册表里的
   * 全名，就退回旧的"拼 inbox 写 summary"，并在 acp.log 里说明一句。
   */
  async #hostRun(
    node: Node,
    paths: NodePaths,
    signal: AbortSignal,
    tools: ToolHost | undefined,
  ): Promise<void> {
    const id = node.id
    const inbox = paths.inbox
    const out = paths.out
    await mkdir(out, { recursive: true })

    const files = (await readdir(inbox).catch(() => [] as string[])).sort()
    const limit =
      node.outputs.find((output) => output.path === 'summary.md')?.maxBytes ?? SUMMARY_MAX_BYTES

    const tool = node.tool ?? ''
    const dispatch =
      node.kind === 'tool' && tools !== undefined && tools.list().some((d) => d.name === tool)
    if (dispatch && tools !== undefined) {
      let text: string
      try {
        text = await tools.call(tool, { inputs: files.map((file) => join(inbox, file)) }, signal)
      } catch (error) {
        return this.#fail(id, codeOf(error), messageOf(error))
      }
      await writeFile(join(out, 'summary.md'), clampSummary(text, limit), 'utf8')
    } else {
      if (node.kind === 'tool') {
        if (tool.includes('.')) {
          const suffix = tools === undefined ? '（一个插件都没装）' : ''
          return this.#fail(id, 'tool-not-found', `没有工具：${tool}${suffix}`)
        }
        await this.#appendLog(id, `! \`${tool}\` 不是注册表里的全名，走拼 inbox 的旧兜底`)
      }
      const sections: string[] = []
      for (const file of files) {
        const text = await readFile(join(inbox, file), 'utf8').catch(() => '')
        sections.push(`## ${file}\n\n${text.trim()}\n`)
      }
      const head =
        node.kind === 'join' ? `# 汇总：${files.length} 份输入` : `# ${node.tool ?? 'tool'} 产出`
      await writeFile(
        join(out, 'summary.md'),
        clampSummary(`${head}\n\n${sections.join('\n')}`, limit),
        'utf8',
      )
    }

    const assertError = await this.#assertGate(node)
    if (assertError !== null) return this.#fail(id, 'assert-failed', assertError)

    await this.#deliver(node)
  }

  /**
   * 两条收尾路径（执行器与宿主节点）共用：判磁盘上限 → 收产物 → 记账 → 冻结 `out`。
   * 产物收完就冻上，别人再写也改不动已经交付的东西。
   */
  async #deliver(node: Node): Promise<void> {
    const id = node.id
    const cap = { ...this.options.graph.budget, ...node.budget }.diskBytes
    const size = await this.#written(id)
    if (size > cap) {
      return this.#fail(
        id,
        'budget-exceeded',
        `out+work 共 ${size} 字节，超过判别 ${cap}`,
        'budget-exceeded',
      )
    }
    const committed = await commitOutputs({
      dataRoot: this.options.dataRoot,
      runId: this.options.runId,
      node,
    })
    await this.options.runtime.succeed(id, await this.#summary(id), committed.outputs)
    await readOnly(outDir(this.options.dataRoot, this.options.runId, id)).catch(() => {})
    this.#move(id, 'succeeded')
  }

  /**
   * 节点能自己写的那部分字节：`out/` + `work/`。
   * 不算 `inbox/`（父递来的，`pack-overflow` 另管）与 `agent/`（宿主铺的 opencode 配置，
   * 光 node_modules 就几 MB，算进去小预算根本没意义）。
   */
  async #written(id: NodeId): Promise<number> {
    const base = nodeDir(this.options.dataRoot, this.options.runId, id)
    const out = await treeBytes(outDir(this.options.dataRoot, this.options.runId, id)).catch(
      () => 0,
    )
    const work = await treeBytes(join(base, 'work')).catch(() => 0)
    return out + work
  }

  /**
   * 量 out/work、超了就掐。只在工具落地后量，不按事件洪水刷盘；
   * 同一节点 1 秒最多量一次，量不全（文件正在被写）就下次再说。
   */
  async #weigh(id: NodeId, cap: number, abort: AbortController): Promise<void> {
    if (this.#budgetHit.has(id)) return
    const now = Date.now()
    if (now - (this.#weighed.get(id) ?? 0) < 1_000) return
    this.#weighed.set(id, now)
    const size = await this.#written(id)
    if (size > cap) {
      this.#budgetHit.add(id)
      await this.#appendLog(id, `✗ out+work 共 ${size} 字节，超过判别 ${cap}`)
      abort.abort()
    }
  }

  async #settleFromStop(node: Node, stop: string): Promise<void> {
    const id = node.id
    if (this.#budgetHit.has(id))
      return this.#fail(id, 'budget-exceeded', '触到节点预算', 'budget-exceeded')
    const diverged = this.#diverged.get(id)
    if (diverged !== undefined) return this.#fail(id, 'replay-diverged', diverged.message)
    const reported = this.#errors.get(id)
    if (reported !== undefined) return this.#fail(id, reported.code, reported.message)
    if (stop === 'cancelled') return this.#fail(id, 'cancelled', '会话被取消', 'cancelled')

    const assertError = await this.#assertGate(node)
    if (assertError !== null) return this.#fail(id, 'assert-failed', assertError)

    await this.#deliver(node)
  }

  async #fail(
    id: NodeId,
    code: string,
    message: string,
    state: 'failed' | 'cancelled' | 'budget-exceeded' = 'failed',
  ): Promise<void> {
    const current = this.#states.get(id)
    if (current === undefined) return
    if (
      current === 'failed' ||
      current === 'succeeded' ||
      current === 'skipped' ||
      current === 'cancelled' ||
      current === 'blocked' ||
      current === 'budget-exceeded'
    ) {
      return
    }
    this.#move(id, state)
    await this.options.runtime.fail(id, { state, code, message })
    this.#blockDependents(id)
    if (this.options.graph.onFailure === 'abort') this.#abortRun()
  }

  #blockDependents(failed: NodeId): void {
    const queue = [failed]
    while (queue.length > 0) {
      const current = queue.shift()
      if (current === undefined) continue
      for (const [id, node] of this.#nodes) {
        if (node.needs?.includes(current) === true && this.#states.get(id) === 'pending') {
          this.#move(id, 'blocked')
          queue.push(id)
        }
      }
    }
  }

  /** 先物化再上锁，顺序不能反 —— ACL 一上，inbox 连宿主都写不进。 */
  async #lock(node: Node): Promise<void> {
    const dir = nodeDir(this.options.dataRoot, this.options.runId, node.id)
    await writable(`${dir}/out`)
    await writable(`${dir}/work`)
    await readOnly(`${dir}/inbox`)
  }

  async #summary(id: NodeId): Promise<string> {
    const file = `${nodeDir(this.options.dataRoot, this.options.runId, id)}/out/summary.md`
    const bytes = await readFile(file).catch(() => null)
    if (bytes === null) {
      assertSummary(id, null)
      return ''
    }
    assertSummary(id, bytes.byteLength)
    const text =
      bytes[0] === 0xff && bytes[1] === 0xfe
        ? bytes.subarray(2).toString('utf16le')
        : bytes.toString('utf8')
    return text.replace(/^\uFEFF/, '').slice(0, 8 * 1024)
  }

  async #appendLog(id: NodeId, line: string): Promise<void> {
    const lines = this.#logs.get(id) ?? []
    lines.push(line)
    this.#logs.set(id, lines)
    if (lines.length > 2000) lines.splice(0, lines.length - 2000)
    const file = `${nodeDir(this.options.dataRoot, this.options.runId, id)}/acp.log`
    await mkdir(dirname(file), { recursive: true }).catch(() => {})
    await appendFile(file, `${line}\n`, 'utf8').catch(() => {})
  }

  #depth(id: NodeId): number {
    const node = this.#nodes.get(id)
    return node?.parent === undefined ? 0 : this.#depth(node.parent) + 1
  }

  #move(id: NodeId, to: NodeState): void {
    const from = this.#states.get(id) ?? 'pending'
    if (from === to) return
    if (!canTransitionNode(from, to)) throw new NodeTransitionError(id, from, to)
    this.#states.set(id, to)
  }

  #notify(): void {
    this.#version += 1
    const wake = this.#idleWait
    this.#idleWait = null
    wake?.()
  }
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)
const codeOf = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : 'scheduler-error'
}
