import type { Capability } from './capability.ts'
import type { Budget } from './executor.ts'
import type { FlowId, StageId } from './ids.ts'

/** 产物契约：落盘后按此校验，不合格即 stage 失败。 */
export interface OutputContract {
  readonly path: string
  readonly mediaType: string
  readonly minBytes?: number
  readonly maxBytes?: number
}

export type Gate =
  | { readonly kind: 'human'; readonly summary: string }
  | { readonly kind: 'assert'; readonly command: string; readonly timeoutMs?: number }
  | { readonly kind: 'budget'; readonly tokens?: number; readonly wallMs?: number }

export type OnFailure = 'abort' | 'keep-worktree' | 'notify'

export type StageKind = 'agent' | 'tool'

export interface Stage {
  readonly id: StageId
  readonly kind: StageKind
  /** agent stage 必填；tool stage 走 `tool`。 */
  readonly executor?: string
  readonly requires?: readonly Capability[]
  readonly prompt?: string
  readonly tool?: string
  readonly needs?: readonly StageId[]
  readonly gate?: Gate
  readonly outputs?: readonly OutputContract[]
  readonly budget?: Partial<Budget>
  readonly retry?: { readonly max: number; readonly backoff: 'fixed' | 'exp' }
}

export type Trigger =
  | { readonly kind: 'manual' }
  | { readonly kind: 'cron'; readonly cron: string; readonly tz?: string }
  | { readonly kind: 'at'; readonly at: string }
  | { readonly kind: 'watch'; readonly glob: string }
  | { readonly kind: 'webhook'; readonly path: string }

export interface WorkflowDef {
  readonly id: FlowId
  /** 发布后不可变；改动必须 +1 并写 `extends`。 */
  readonly version: number
  readonly extends?: `${string}@${number}`
  readonly schemaVersion: 1
  readonly title: string
  readonly description?: string
  readonly trigger: Trigger
  readonly inputs?: Readonly<Record<string, InputSpec>>
  readonly stages: readonly Stage[]
  readonly onFailure: OnFailure
  readonly budget: Budget
}

export interface InputSpec {
  readonly type: 'string' | 'number' | 'range' | 'enum' | 'path'
  readonly required: boolean
  readonly values?: readonly string[]
  readonly default?: string
}
