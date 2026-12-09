import type { Capability } from './capability.ts'
import type { Budget } from './executor.ts'
import type { GraphId, NodeId } from './ids.ts'
import type { ReadRef, ScopeRef } from './scope.ts'

/** 首版硬上限：超了拒跑，而不是硬撑到调度器崩塌。 */
export const MAX_NODES = 50

export class GraphSizeError extends Error {
  readonly code = 'graph-too-large'

  constructor(readonly nodes: number) {
    super(`图节点数 ${nodes} 超过上限 ${MAX_NODES}，请拆分为子图`)
    this.name = 'GraphSizeError'
  }
}

export function assertGraphSize(nodes: number): void {
  if (nodes > MAX_NODES) throw new GraphSizeError(nodes)
}

export interface ConcurrencyPolicy {
  /** 同时运行的节点上限。 */
  readonly maxConcurrentNodes: number
  /** 同一作用域内是否允许并行；重跑同一节点仍按冲突处理。 */
  readonly perScope: 'serial' | 'parallel'
}

/**
 * 产物契约。`path` 相对节点命名空间，最终落到 `<scope>/<nodeId>/<path>`。
 */
export interface OutputSpec {
  readonly path: string
  readonly mediaType: string
  readonly minBytes?: number
  readonly maxBytes?: number
}

export type Gate =
  | { readonly kind: 'human'; readonly summary: string }
  | { readonly kind: 'assert'; readonly command: string; readonly timeoutMs?: number }
  | { readonly kind: 'budget'; readonly tokens?: number; readonly wallMs?: number }

export type OnFailure = 'abort' | 'keep-staging' | 'notify'

export type NodeKind = 'agent' | 'tool' | 'join'

export interface Node {
  readonly id: NodeId
  readonly kind: NodeKind
  /** 默认 inherit：与同一父下的兄弟共享作用域。 */
  readonly scope?: ScopeRef
  readonly reads?: readonly ReadRef[]
  /** agent 节点必填。 */
  readonly executor?: string
  readonly requires?: readonly Capability[]
  readonly prompt?: string
  /** tool 节点必填。 */
  readonly tool?: string
  readonly needs?: readonly NodeId[]
  readonly gate?: Gate
  readonly outputs?: readonly OutputSpec[]
  readonly budget?: Partial<Budget>
  readonly retry?: { readonly max: number; readonly backoff: 'fixed' | 'exp' }
}

export type Trigger =
  | { readonly kind: 'manual' }
  | { readonly kind: 'cron'; readonly cron: string; readonly tz?: string }
  | { readonly kind: 'at'; readonly at: string }
  | { readonly kind: 'watch'; readonly glob: string }
  | { readonly kind: 'webhook'; readonly path: string }

export interface GraphDef {
  readonly id: GraphId
  /** 发布后不可变；改动必须 +1 并写 `extends`。 */
  readonly version: number
  readonly extends?: `${string}@${number}`
  readonly schemaVersion: 1
  readonly title: string
  readonly description?: string
  readonly trigger: Trigger
  readonly concurrency: ConcurrencyPolicy
  readonly nodes: readonly Node[]
  readonly onFailure: OnFailure
  readonly budget: Budget
}
