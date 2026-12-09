import type { Budget, StopReason, Usage } from './executor.ts'
import type { FlowId, RunId, StageId } from './ids.ts'

export interface Artifact {
  readonly sha256: string
  readonly bytes: number
  readonly mediaType: string
  readonly path: string
  readonly stageId: StageId
}

/**
 * 运行状态是台账的投影。转移表集中在 RUN_TRANSITIONS，任何一层都不得自造状态。
 *
 *   queued → running → (awaiting-approval) → running → succeeded | failed | cancelled | budget-exceeded
 */
export type RunState =
  | 'queued'
  | 'running'
  | 'awaiting-approval'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'budget-exceeded'

export const RUN_TRANSITIONS: Readonly<Record<RunState, readonly RunState[]>> = Object.freeze({
  queued: ['running', 'cancelled'],
  running: ['awaiting-approval', 'succeeded', 'failed', 'cancelled', 'budget-exceeded'],
  'awaiting-approval': ['running', 'cancelled', 'failed'],
  succeeded: [],
  failed: ['queued'],
  cancelled: ['queued'],
  'budget-exceeded': ['queued'],
})

export function canTransition(from: RunState, to: RunState): boolean {
  return RUN_TRANSITIONS[from].includes(to)
}

export class IllegalTransitionError extends Error {
  constructor(
    readonly from: RunState,
    readonly to: RunState,
  ) {
    super(`非法状态转移：${from} → ${to}`)
    this.name = 'IllegalTransitionError'
  }
}

export function assertTransition(from: RunState, to: RunState): void {
  if (!canTransition(from, to)) throw new IllegalTransitionError(from, to)
}

export interface StageRecord {
  readonly stageId: StageId
  readonly attempts: number
  readonly startedAt: number
  readonly endedAt?: number
  readonly stopReason?: StopReason
  readonly usage?: Usage
}

/** 一条 run 的不可变快照（台账追加后重算）。 */
export interface RunRecord {
  readonly runId: RunId
  readonly workflow: { readonly id: FlowId; readonly version: number }
  readonly state: RunState
  readonly trigger: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly executorVersions: Readonly<Record<string, string>>
  readonly pluginSetSha: string
  readonly skillSetSha: string
  readonly budget: Budget
  readonly spent: Required<Budget>
  readonly stages: readonly StageRecord[]
  readonly artifacts: readonly Artifact[]
  readonly error?: { readonly code: string; readonly message: string }
}

export function isTerminalState(state: RunState): boolean {
  return state === 'succeeded' || state === 'failed' || state === 'cancelled' || state === 'budget-exceeded'
}
