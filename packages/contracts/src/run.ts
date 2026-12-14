import type { Budget, StopReason, Usage } from './executor.ts'
import type { GraphId, NodeId, RunId } from './ids.ts'

export interface Artifact {
  readonly sha256: string
  readonly bytes: number
  readonly mediaType: string
  /** 相对 `out/`：`nodes/<nodeId>/out/<path>`。 */
  readonly path: string
  readonly nodeId: NodeId
}

/**
 * 运行级状态是 board 的投影。转移表集中在 RUN_TRANSITIONS。
 *
 *   queued → running → succeeded | failed | cancelled | budget-exceeded
 *   failed / cancelled / budget-exceeded → queued（重跑）
 */
export type RunState =
  'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'budget-exceeded'

export const RUN_TRANSITIONS: Readonly<Record<RunState, readonly RunState[]>> = Object.freeze({
  queued: ['running', 'cancelled'],
  running: ['succeeded', 'failed', 'cancelled', 'budget-exceeded'],
  succeeded: [],
  failed: ['queued'],
  cancelled: ['queued'],
  'budget-exceeded': ['queued'],
})

/**
 * 节点级状态。`blocked` = 依赖失败或作用域被冻结导致不可执行。
 * 可重跑的状态只有 failed，且重跑同一节点会与既有 `<nodeId>/` 冲突 → 人工裁决。
 * `pending → failed` 留给起会话之前的失败（如 skill 解析不到），那时还没算跑过。
 * `ready`/`awaiting-approval → succeeded` 是跑中求批准的样子：会话没停，放行后照常收尾。
 */
export type NodeState =
  | 'pending'
  | 'ready'
  | 'running'
  | 'awaiting-approval'
  | 'succeeded'
  | 'failed'
  | 'skipped'
  | 'blocked'
  | 'cancelled'
  | 'budget-exceeded'

export const NODE_TRANSITIONS: Readonly<Record<NodeState, readonly NodeState[]>> = Object.freeze({
  pending: ['ready', 'awaiting-approval', 'skipped', 'blocked', 'failed'],
  ready: ['running', 'succeeded', 'failed', 'cancelled', 'blocked', 'budget-exceeded'],
  running: ['awaiting-approval', 'succeeded', 'failed', 'cancelled', 'budget-exceeded'],
  'awaiting-approval': ['running', 'ready', 'succeeded', 'failed', 'cancelled', 'budget-exceeded'],
  succeeded: [],
  failed: ['ready'],
  skipped: [],
  blocked: ['ready'],
  cancelled: [],
  'budget-exceeded': [],
})

export function canTransition(from: RunState, to: RunState): boolean {
  return RUN_TRANSITIONS[from].includes(to)
}

export function canTransitionNode(from: NodeState, to: NodeState): boolean {
  return NODE_TRANSITIONS[from].includes(to)
}

export class IllegalTransitionError extends Error {
  constructor(
    readonly from: string,
    readonly to: string,
  ) {
    super(`非法状态转移：${from} → ${to}`)
    this.name = 'IllegalTransitionError'
  }
}

export function assertTransition(from: RunState, to: RunState): void {
  if (!canTransition(from, to)) throw new IllegalTransitionError(from, to)
}

export function assertTransitionNode(from: NodeState, to: NodeState): void {
  if (!canTransitionNode(from, to)) throw new IllegalTransitionError(from, to)
}

export interface NodeRecord {
  readonly nodeId: NodeId
  readonly state: NodeState
  readonly attempts: number
  readonly startedAt?: number
  readonly endedAt?: number
  readonly stopReason?: StopReason
  readonly usage?: Usage
}

/** 一条 run 的不可变快照（board 追加后重算）。 */
export interface RunRecord {
  readonly runId: RunId
  readonly graph: { readonly id: GraphId; readonly version: number }
  readonly state: RunState
  readonly trigger: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly executorVersions: Readonly<Record<string, string>>
  readonly pluginSetSha: string
  readonly skillSetSha: string
  readonly budget: Budget
  readonly spent: Required<Budget>
  readonly nodes: readonly NodeRecord[]
  readonly artifacts: readonly Artifact[]
  readonly error?: { readonly code: string; readonly message: string }
}

export function isTerminalState(state: RunState): boolean {
  return (
    state === 'succeeded' ||
    state === 'failed' ||
    state === 'cancelled' ||
    state === 'budget-exceeded'
  )
}

export function isTerminalNodeState(state: NodeState): boolean {
  return (
    state === 'succeeded' ||
    state === 'failed' ||
    state === 'skipped' ||
    state === 'cancelled' ||
    state === 'budget-exceeded'
  )
}
