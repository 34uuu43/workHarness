import type { Budget } from './executor.ts'
import type { Gate, InputSpec, NodeContract, OutputSpec } from './graph.ts'
import type { NodeId } from './ids.ts'

/** 单父节点子数上限。撞到是返回值，不是异常。 */
export const MAX_CHILDREN = 8

/**
 * 拒绝原因。都是"父节点还能收尾"的情况，所以用返回值而不是抛出。
 * 数量类闸门在调度器里判，深度类在 spawn 前判。
 */
export type SpawnRejection =
  | 'node-limit-reached'
  | 'children-limit-reached'
  | 'depth-limit-reached'
  | 'session-limit-reached'
  | 'bad-name'
  | 'bad-contract'
  | 'missing-summary-output'
  | 'bad-tool'
  | 'bad-alias'
  | 'alias-collision'
  | 'pack-overflow'
  | 'input-missing'
  | 'unknown-input'
  | 'unknown-need'

/** 父节点发起的一次扩节点请求。字段比静态 `Node` 少：id、parent、depth 由运行时定。 */
export interface SpawnRequest {
  /** 参与 id 的 slug（`<spawner>/<name>-<n>`），不是 nodeId。 */
  readonly name: string
  /** `agent` 要会话配额；`tool`/`join` 在本进程跑，不占配额。 */
  readonly kind: 'agent' | 'tool' | 'join'
  readonly contract: NodeContract
  readonly inputs?: readonly InputSpec[]
  /** 必须含 summary.md，与静态节点同规。 */
  readonly outputs?: readonly OutputSpec[]
  /** 只许写已存在的 nodeId；可以是运行期拿到的字符串。 */
  readonly needs?: readonly NodeId[]
  /** 默认 true：挂住到子节点终态并返回摘要。false 才并行。 */
  readonly await?: boolean
  readonly budget?: Partial<Budget>
  readonly share?: 'level'
  readonly gate?: Gate
  /** `kind: 'tool'` 必填。 */
  readonly tool?: string
}

/**
 * spawn 的结果。`rejected` 时没有 nodeId（节点没建起来），其余都有。
 * 失败不抛异常，父节点据此决定要不要再 spawn 一个修。
 */
export type SpawnResult =
  | { readonly state: 'spawned'; readonly nodeId: NodeId }
  | { readonly state: 'succeeded'; readonly nodeId: NodeId; readonly summary: string }
  | {
      readonly state: 'failed' | 'blocked' | 'cancelled' | 'budget-exceeded'
      readonly nodeId: NodeId
      readonly code: string
      readonly message: string
    }
  | { readonly state: 'rejected'; readonly code: SpawnRejection; readonly message: string }

export function isSpawned(result: SpawnResult): boolean {
  return result.state !== 'rejected'
}
