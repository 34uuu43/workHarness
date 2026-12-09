import { createHash } from 'node:crypto'
import {
  isSlug,
  MAX_CHILDREN,
  MAX_DEPTH,
  MAX_INBOX_BYTES,
  MAX_INBOX_FILES,
  MAX_NODES,
  MAX_SESSIONS_PER_RUN,
  nodeId as toNodeId,
} from '@wh/contracts'
import type {
  InputSpec,
  NodeId,
  NodeKind,
  NodeState,
  OutputSpec,
  SpawnRejection,
  SpawnRequest,
  SpawnResult,
} from '@wh/contracts'
import type { BoardEvent } from './board.ts'
import type { SessionPool } from './lease.ts'

/**
 * 运行期扩节点。三件事：
 * 1. 校验（契约、输入、别名、包大小）—— 静态图靠 lint，动态图只能在这里补。
 * 2. 闸门 —— 节点数、单父子数、深度、会话条数；撞了是返回值不是异常。
 * 3. 记账 —— 先写 `node-requested` 再建，回放靠它逐条对账。
 *
 * 调度器实现 `SpawnHost`：真正建目录、物化、执行都在它那边，这里只管规则。
 */

export const DEFAULT_SPAWN_LIMITS = {
  maxNodes: MAX_NODES,
  maxChildren: MAX_CHILDREN,
  maxDepth: MAX_DEPTH,
  maxSessions: MAX_SESSIONS_PER_RUN,
} as const

/**
 * 一个父节点能开几个子节点：根按 `maxChildren` 给，每深一层减半。
 * 深度是降权维度，越深越发散只会让树失控（8 → 4 → 2 → 1）。
 */
export function childCap(maxChildren: number, depth: number): number {
  return Math.max(1, Math.ceil(maxChildren / 2 ** depth))
}

export interface SpawnLimits {
  readonly maxNodes: number
  /** 根节点能开几个；每深一层减半（8/4/2/1），越深的节点越窄。 */
  readonly maxChildren: number
  readonly maxDepth: number
  readonly maxSessions: number
}

export interface ArtifactRef {
  readonly sha256: string
  readonly bytes: number
}

/** 运行期节点的内存视图。静态节点由 `seed` 灌进来，动态节点由 `spawn` 建。 */
export interface SpawnNode {
  readonly id: NodeId
  readonly name: string
  readonly kind: NodeKind
  /** 出边的来源：整棵树上唯一能决定它存在的人。 */
  readonly spawnedBy?: NodeId
  readonly parent?: NodeId
  readonly depth: number
  readonly state: NodeState
  readonly outputs: readonly OutputSpec[]
}

export type SpawnOutcome =
  | { readonly state: 'succeeded'; readonly summary: string }
  | {
      readonly state: 'failed' | 'blocked' | 'cancelled' | 'budget-exceeded'
      readonly code: string
      readonly message: string
    }

export interface SpawnHost {
  /** 建目录、物化包、交给执行器。**不等待它跑完**，跑完由它调 `settle`。 */
  readonly launch: (node: SpawnNode, request: SpawnRequest) => Promise<void>
  readonly board: (event: BoardEvent) => Promise<void>
  /** 已成功终结节点的产物；节点未终结或路径未声明返回 undefined。 */
  readonly nodeArtifact?: (node: NodeId, path: string) => ArtifactRef | undefined
  /** 图级入参。 */
  readonly graphInput?: (name: string) => ArtifactRef | undefined
}

export class ReplayDivergedError extends Error {
  readonly code = 'replay-diverged'
  constructor(
    readonly expected: string,
    readonly actual: string,
  ) {
    super(`回放分叉：记录的 spawn 入参哈希 ${expected}，实际 ${actual}`)
    this.name = 'ReplayDivergedError'
  }
}

const TERMINAL: ReadonlySet<NodeState> = new Set<NodeState>([
  'succeeded',
  'failed',
  'skipped',
  'blocked',
  'cancelled',
  'budget-exceeded',
])

const NAME = /^[A-Za-z0-9._-]+$/

/** 入参哈希只由既定字段决定，键序不能飘。工具侧改一个字就对不上。 */
export function requestHash(request: SpawnRequest): string {
  const canonical = {
    name: request.name,
    kind: request.kind,
    contract: {
      objective: request.contract.objective,
      format: request.contract.format,
      boundaries: [...request.contract.boundaries],
      tools: [...(request.contract.tools ?? [])],
    },
    inputs: (request.inputs ?? []).map((i) => ({
      from: i.from.kind === 'graph' ? `g:${i.from.name}` : `n:${i.from.node}:${i.from.path}`,
      as: i.as ?? null,
      required: i.required !== false,
    })),
    needs: [...(request.needs ?? [])].sort(),
    await: request.await !== false,
    budget: request.budget ?? null,
    share: request.share ?? null,
    gate: request.gate ?? null,
    tool: request.tool ?? null,
  }
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex')
}

const reject = (code: SpawnRejection, message: string): SpawnResult => ({
  state: 'rejected',
  code,
  message,
})

function aliasOf(input: InputSpec): string {
  if (input.as !== undefined) return input.as
  return input.from.kind === 'graph'
    ? `${input.from.name}.md`
    : (input.from.path.split(/[/\\]/).pop() ?? 'input')
}

function safeAlias(alias: string): boolean {
  return (
    alias.length > 0 &&
    !alias.startsWith('/') &&
    !alias.split(/[/\\]/).includes('..') &&
    alias.split(/[/\\]/).every((seg) => seg === '' || NAME.test(seg))
  )
}

export class SpawnController {
  readonly #nodes = new Map<NodeId, SpawnNode>()
  readonly #children = new Map<NodeId, number>()
  readonly #counters = new Map<NodeId, number>()
  readonly #settlers = new Map<NodeId, (result: SpawnResult) => void>()
  readonly #leases = new Map<NodeId, () => void>()
  #sessionsStarted = 0
  #replay: readonly { readonly spawner: NodeId; readonly requestSha: string }[] | null
  #replayAt = 0

  constructor(
    readonly host: SpawnHost,
    readonly pool: SessionPool,
    readonly limits: SpawnLimits = DEFAULT_SPAWN_LIMITS,
    replay?: readonly { readonly spawner: NodeId; readonly requestSha: string }[],
  ) {
    this.#replay = replay ?? null
  }

  get sessionsStarted(): number {
    return this.#sessionsStarted
  }

  /**
   * 静态图里已经要开的 agent 会话也要占全 run 配额；不灌进来的话，
   * `maxSessions` 只管得住 spawn 出来的子节点，静态节点一多就形同虚设。
   */
  seedSessions(count: number): void {
    this.#sessionsStarted = Math.max(this.#sessionsStarted, count)
  }

  get nodeCount(): number {
    return this.#nodes.size
  }

  node(id: NodeId): SpawnNode | undefined {
    return this.#nodes.get(id)
  }

  /** 静态图开跑前灌入；同时把已有父子关系记进子数。 */
  seed(nodes: readonly SpawnNode[]): void {
    for (const node of nodes) {
      this.#nodes.set(node.id, node)
      if (node.spawnedBy !== undefined) this.#bump(node.spawnedBy)
    }
  }

  #bump(spawner: NodeId): void {
    this.#children.set(spawner, (this.#children.get(spawner) ?? 0) + 1)
  }

  #nextId(spawner: NodeId, name: string): NodeId {
    const next = (this.#counters.get(spawner) ?? 0) + 1
    this.#counters.set(spawner, next)
    return toNodeId(`${spawner}/${name}-${next}`)
  }

  /** 前置校验。返回 `undefined` 表示放行。 */
  #check(parent: SpawnNode, request: SpawnRequest): SpawnResult | undefined {
    if (!isSlug(request.name)) return reject('bad-name', `名字必须是 slug：${request.name}`)

    const { objective, format } = request.contract
    if (objective.trim() === '' || format.trim() === '') {
      return reject('bad-contract', '契约缺 objective 或 format')
    }
    if (request.contract.boundaries.length === 0) {
      return reject('bad-contract', '契约必须至少写一条 boundaries')
    }

    const outputs = request.outputs ?? [{ path: 'summary.md', mediaType: 'text/markdown' }]
    if (!outputs.some((o) => o.path === 'summary.md')) {
      return reject('missing-summary-output', '产出必须含 summary.md')
    }

    if (parent.depth + 1 > this.limits.maxDepth) {
      return reject('depth-limit-reached', `深度已到 ${this.limits.maxDepth}`)
    }
    if (this.#nodes.size >= this.limits.maxNodes) {
      return reject('node-limit-reached', `节点数已到 ${this.limits.maxNodes}`)
    }
    if ((this.#children.get(parent.id) ?? 0) >= childCap(this.limits.maxChildren, parent.depth)) {
      return reject(
        'children-limit-reached',
        `深度 ${parent.depth} 的节点最多 ${childCap(this.limits.maxChildren, parent.depth)} 个子节点`,
      )
    }
    if (request.kind === 'agent' && this.#sessionsStarted >= this.limits.maxSessions) {
      return reject('session-limit-reached', `会话数已到 ${this.limits.maxSessions}`)
    }
    if (request.kind === 'tool' && (request.tool ?? '') === '') {
      return reject('bad-tool', 'kind=tool 必须给 tool')
    }

    for (const need of request.needs ?? []) {
      if (!this.#nodes.has(need)) return reject('unknown-need', `needs 指向不存在的节点：${need}`)
    }

    const aliases = new Set<string>()
    let files = 0
    let bytes = 0
    for (const input of request.inputs ?? []) {
      const alias = aliasOf(input)
      if (!safeAlias(alias)) return reject('bad-alias', `落点名不安全：${alias}`)
      if (aliases.has(alias)) return reject('alias-collision', `落点名重复：${alias}`)
      aliases.add(alias)

      let found: ArtifactRef | undefined
      const from = input.from
      if (from.kind === 'graph') {
        found = this.host.graphInput?.(from.name)
        if (found === undefined && input.required !== false) {
          return reject('input-missing', `图入参缺失：${from.name}`)
        }
      } else {
        const source = this.#nodes.get(from.node)
        if (source === undefined) {
          return reject('unknown-input', `输入来源不存在：${from.node}`)
        }
        const declared = source.outputs.some((o) => o.path === from.path)
        if (!declared) {
          return reject('unknown-input', `${source.id} 没声明产物 ${from.path}`)
        }
        if (input.required !== false) {
          if (!TERMINAL.has(source.state)) {
            return reject('input-missing', `${source.id} 还没终结，要等它就写进 needs`)
          }
          if (source.state !== 'succeeded') {
            return reject('input-missing', `${source.id} 状态是 ${source.state}，拿不到产物`)
          }
          found = this.host.nodeArtifact?.(source.id, from.path)
          if (found === undefined)
            return reject('input-missing', `${source.id}/${from.path} 没有落盘`)
        }
      }
      if (found === undefined) continue
      files += 1
      bytes += found.bytes
    }
    if (files > MAX_INBOX_FILES) {
      return reject('pack-overflow', `输入 ${files} 个文件，超过 ${MAX_INBOX_FILES}`)
    }
    if (bytes > MAX_INBOX_BYTES) {
      return reject('pack-overflow', `输入 ${bytes} 字节，超过 ${MAX_INBOX_BYTES}`)
    }

    return undefined
  }

  #expectReplay(spawner: NodeId, hash: string): void {
    if (this.#replay === null) return
    const recorded = this.#replay[this.#replayAt]
    if (recorded === undefined || recorded.spawner !== spawner || recorded.requestSha !== hash) {
      throw new ReplayDivergedError(recorded?.requestSha ?? '(无记录)', hash)
    }
    this.#replayAt += 1
  }

  /**
   * 父节点扩一个子节点。`await` 默认 true：等子节点终态并拿摘要。
   * 失败、被拒都走返回值 —— 父节点据此决定要不要再 spawn 一个修。
   */
  async spawn(spawner: NodeId, request: SpawnRequest): Promise<SpawnResult> {
    const parent = this.#nodes.get(spawner)
    if (parent === undefined) throw new Error(`spawner 不存在：${spawner}`)

    const denied = this.#check(parent, request)
    if (denied !== undefined) return denied

    const hash = requestHash(request)
    this.#expectReplay(spawner, hash)
    // 配额在**决定放行时**就记，不等进程起来 —— 否则并发 spawn 会一起穿过同一道闸。
    if (request.kind === 'agent') this.#sessionsStarted += 1

    const id = this.#nextId(spawner, request.name)
    const node: SpawnNode = {
      id,
      name: request.name,
      kind: request.kind,
      spawnedBy: spawner,
      parent: spawner,
      depth: parent.depth + 1,
      state: 'pending',
      outputs: request.outputs ?? [{ path: 'summary.md', mediaType: 'text/markdown' }],
    }
    this.#nodes.set(id, node)
    this.#bump(spawner)

    await this.host.board({
      kind: 'node-requested',
      spawner,
      name: request.name,
      requestSha: hash,
      detail: `${request.kind}·${(request.inputs ?? []).length} 输入`,
    })
    await this.host.board({ kind: 'node-spawned', node: id, spawner })

    const done = new Promise<SpawnResult>((resolve) => this.#settlers.set(id, resolve))

    const start = async (): Promise<void> => {
      // 带 human 闸门的先不占位：调度器在放行后才去池里拿。
      if (request.kind === 'agent' && request.gate?.kind !== 'human') {
        this.#leases.set(id, await this.pool.acquire())
      }
      try {
        await this.host.launch(node, request)
      } catch (error) {
        await this.settle(id, {
          state: 'failed',
          code: 'launch-failed',
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }
    void start().catch((error: unknown) => {
      void this.settle(id, {
        state: 'cancelled',
        code: 'lease-closed',
        message: error instanceof Error ? error.message : String(error),
      })
    })

    return request.await === false ? { state: 'spawned', nodeId: id } : done
  }

  /** 执行方（调度器）在节点落定后调用一次；重复调用只认第一次。 */
  async settle(id: NodeId, outcome: SpawnOutcome): Promise<void> {
    const node = this.#nodes.get(id)
    if (node === undefined) throw new Error(`节点不存在：${id}`)
    if (TERMINAL.has(node.state) || node.state === 'awaiting-approval') return

    const next: SpawnNode = { ...node, state: outcome.state }
    this.#nodes.set(id, next)

    const lease = this.#leases.get(id)
    if (lease !== undefined) {
      this.#leases.delete(id)
      lease()
    }

    const settle = this.#settlers.get(id)
    if (settle === undefined) return
    this.#settlers.delete(id)

    if (outcome.state === 'succeeded') {
      settle({ state: 'succeeded', nodeId: id, summary: outcome.summary })
    } else {
      settle({ state: outcome.state, nodeId: id, code: outcome.code, message: outcome.message })
    }
  }
}
