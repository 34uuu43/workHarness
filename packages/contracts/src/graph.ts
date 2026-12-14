import type { Capability } from './capability.ts'
import type { Budget } from './executor.ts'
import type { GraphId, NodeId, SkillName } from './ids.ts'
import type { PackOrigin } from './packet.ts'

/**
 * 首版硬上限。节点很便宜（一个目录 + 一次复制），所以放得宽；
 * 稀缺资源是会话，配额在 MAX_SESSIONS_PER_RUN / MAX_CONCURRENT_SESSIONS。
 */
export const MAX_NODES = 500
/** 超过这个数就提醒：审阅与遍历开始变贵，但还能跑。 */
export const MAX_NODES_WARN = 100
/** 一次 run 累计能开多少会话。会话是钱，用条数当预算代理。 */
export const MAX_SESSIONS_PER_RUN = 200
/** 同时在跑的会话数硬顶；默认值由 concurrency 策略给。 */
export const MAX_CONCURRENT_SESSIONS = 16
export const DEFAULT_CONCURRENT_SESSIONS = 4
export const MAX_DEPTH = 4

export class GraphSizeError extends Error {
  readonly code = 'graph-too-large'
  constructor(readonly nodes: number) {
    super(`图节点数 ${nodes} 超过上限 ${MAX_NODES}，请拆分为子图`)
    this.name = 'GraphSizeError'
  }
}

export class GraphDepthError extends Error {
  readonly code = 'graph-too-deep'
  constructor(readonly depth: number) {
    super(`图深度 ${depth} 超过上限 ${MAX_DEPTH}`)
    this.name = 'GraphDepthError'
  }
}

export function assertGraphSize(nodes: number): void {
  if (nodes > MAX_NODES) throw new GraphSizeError(nodes)
}

export function assertDepth(depth: number): void {
  if (depth > MAX_DEPTH) throw new GraphDepthError(depth)
}

export interface ConcurrencyPolicy {
  /**
   * 同时在跑的**会话**数。只有 `agent` 节点占会话；`tool`/`join` 在本进程跑，
   * 不受这个数限制 —— 节点数不是稀缺资源，会话才是。
   */
  readonly maxConcurrentSessions: number
  /** `share: level` 且同层时是否允许并行。 */
  readonly sharedLevel: 'serial' | 'parallel'
}

/**
 * 节点契约。四段必填 —— 没契约的节点等于"你自己猜吧"。
 */
export interface NodeContract {
  /** 一句话目标。 */
  readonly objective: string
  /** 产出格式要求。 */
  readonly format: string
  /** 边界：不许做什么。 */
  readonly boundaries: readonly string[]
  /** 工具白名单；空数组 = 没有插件工具（自装工具常开）。 */
  readonly tools?: readonly string[]
}

/** 静态输入边：父节点声明给子节点什么。 */
export interface InputSpec {
  readonly from: PackOrigin
  /** inbox 内的落点名，默认取源文件名。 */
  readonly as?: string
  readonly required?: boolean
}

export interface OutputSpec {
  /** 相对 `out/` 的路径。 */
  readonly path: string
  readonly mediaType: string
  readonly maxBytes?: number
  readonly required?: boolean
}

export type Gate =
  | { readonly kind: 'human'; readonly summary: string }
  | { readonly kind: 'assert'; readonly command: string; readonly timeoutMs?: number }
  | { readonly kind: 'budget'; readonly tokens?: number; readonly wallMs?: number }

export type OnFailure = 'abort' | 'keep-work' | 'notify'

/** 图级入参：run 启动时由人提供，只能被节点当输入引用。 */
export interface GraphInputSpec {
  readonly name: string
  readonly description?: string
  readonly required?: boolean
}

export type NodeKind = 'agent' | 'tool' | 'join'

export interface Node {
  readonly id: NodeId
  readonly kind: NodeKind
  /** 树的父节点；根节点省略。深度由此推导，用于降权与共享区命名。 */
  readonly parent?: NodeId
  /** 谁 spawn 的；手写节点为空，运行期节点必填（见 ADR-0006）。 */
  readonly spawnedBy?: NodeId
  readonly contract: NodeContract
  readonly inputs?: readonly InputSpec[]
  /** 必须含 summary.md（由 lint 校验）。 */
  readonly outputs: readonly OutputSpec[]
  /** 显式加入本层共享区（默认纯隔离）。 */
  readonly share?: 'level'
  readonly needs?: readonly NodeId[]
  readonly gate?: Gate
  readonly budget?: Partial<Budget>
  readonly retry?: { readonly max: number; readonly backoff: 'fixed' | 'exp' }
  /** agent 节点必填。 */
  readonly executor?: string
  /** 这一跑用哪条连接与模型：`<连接名>/<模型>`；缺省看 `graph.defaultModel`。 */
  readonly model?: string
  readonly requires?: readonly Capability[]
  /** tool 节点必填。 */
  readonly tool?: string
  /** 本节点要用的 skill 名（只有 agent 节点能用，见 ADR-0011 §3.8）。 */
  readonly skills?: readonly SkillName[]
}

export const RUN_FINISHED_MODES = ['success', 'failure', 'any'] as const
export type RunFinishedMode = (typeof RUN_FINISHED_MODES)[number]
export const TRIGGER_EVENTS = ['run-finished'] as const
export type TriggerEvent = (typeof TRIGGER_EVENTS)[number]

export type Trigger =
  | { readonly kind: 'manual' }
  | { readonly kind: 'cron'; readonly cron: string; readonly tz?: string }
  | { readonly kind: 'at'; readonly at: string }
  | { readonly kind: 'watch'; readonly glob: string }
  | { readonly kind: 'webhook'; readonly path: string }
  | {
      readonly kind: 'event'
      readonly event: TriggerEvent
      /** 只关心哪一张图的完成；省略即任何图。 */
      readonly graph?: `${string}@${number}`
      /** 缺省 `any`。 */
      readonly on?: RunFinishedMode
    }

export interface GraphDef {
  readonly id: GraphId
  /** 发布后不可变；改动必须 +1 并写 `extends`。 */
  readonly version: number
  readonly extends?: `${string}@${number}`
  readonly schemaVersion: 1
  readonly title: string
  readonly description?: string
  /** 全图默认模型 `<连接名>/<模型>`；节点可用 `model` 覆写。 */
  readonly defaultModel?: string
  readonly trigger: Trigger
  readonly concurrency: ConcurrencyPolicy
  readonly inputs?: readonly GraphInputSpec[]
  readonly nodes: readonly Node[]
  readonly onFailure: OnFailure
  readonly budget: Budget
}

export function depthOf(nodes: readonly Node[], id: NodeId): number {
  const byId = new Map(nodes.map((n) => [n.id, n]))
  let depth = 0
  let current = byId.get(id)
  const seen = new Set<NodeId>()
  while (current?.parent) {
    if (seen.has(current.id)) throw new Error(`父子关系成环：${current.id}`)
    seen.add(current.id)
    depth += 1
    current = byId.get(current.parent)
  }
  return depth
}

export function levelOf(node: Node): string {
  return node.parent ?? 'root'
}
