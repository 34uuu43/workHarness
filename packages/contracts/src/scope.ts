import type { NodeId, ScopeId } from './ids.ts'

/**
 * 作用域是唯一的上下文载体。严格树：只有同一父下的孩子共享作用域。
 * 隔代祖先不自动可见，必须由父节点把内容落到父作用域里带下去。
 */
export type ScopeRef = 'inherit' | 'new'

export type ReadRef =
  | { readonly kind: 'scope'; readonly id: ScopeId }
  | { readonly kind: 'node'; readonly node: NodeId }

export interface ScopePlan {
  /** 节点唯一可写的目录。 */
  readonly writeScope: ScopeId
  /** 只读可见清单，按 `in/<alias>` 挂载。 */
  readonly readScopes: readonly ScopeId[]
  /** 点名的兄弟节点产物，按 `in/<nodeId>` 挂载。 */
  readonly readNodes: readonly NodeId[]
  /** true 表示本节点新开作用域，需要分配 scopeId。 */
  readonly forks: boolean
}

export class ScopeError extends Error {
  readonly code = 'scope-error'
}

/**
 * 纯函数：把声明解析成实际的读写计划。
 * `allocate` 只在 `scope: new` 时被调用，保证 root 与子作用域命名集中可测。
 */
export function planScope(input: {
  readonly node: NodeId
  readonly scope?: ScopeRef | undefined
  readonly reads?: readonly ReadRef[] | undefined
  readonly parentScope: ScopeId
  readonly allocate: (parent: ScopeId) => ScopeId
}): ScopePlan {
  const forks = input.scope === 'new'
  const writeScope = forks ? input.allocate(input.parentScope) : input.parentScope
  const readScopes: ScopeId[] = []
  const readNodes: NodeId[] = []

  if (forks) readScopes.push(input.parentScope)

  for (const ref of input.reads ?? []) {
    if (ref.kind === 'scope') {
      if (ref.id !== writeScope && !readScopes.includes(ref.id)) readScopes.push(ref.id)
    } else {
      readNodes.push(ref.node)
    }
  }

  return { writeScope, readScopes, readNodes, forks }
}
