/**
 * 品牌化 ID。运行期只做一次 slug 校验，之后由类型系统防止串用。
 */
declare const brand: unique symbol

type Branded<T, B extends string> = T & { readonly [brand]: B }

export type RunId = Branded<string, 'RunId'>
export type GraphId = Branded<string, 'GraphId'>
export type NodeId = Branded<string, 'NodeId'>
export type ScopeId = Branded<string, 'ScopeId'>
export type SkillName = Branded<string, 'SkillName'>

const SLUG = /^[a-z0-9][a-z0-9._-]{0,63}$/

export class InvalidIdError extends Error {
  constructor(
    readonly kind: string,
    readonly raw: string,
  ) {
    super(`${kind} 非法：${JSON.stringify(raw)}，需匹配 ${SLUG.source}`)
    this.name = 'InvalidIdError'
  }
}

export function brandId<T extends string>(kind: string, raw: string): Branded<string, T> {
  if (!SLUG.test(raw)) throw new InvalidIdError(kind, raw)
  return raw as Branded<string, T>
}

export const runId = (raw: string) => brandId<'RunId'>('RunId', raw)
export const graphId = (raw: string) => brandId<'GraphId'>('GraphId', raw)
export const nodeId = (raw: string) => brandId<'NodeId'>('NodeId', raw)
export const scopeId = (raw: string) => brandId<'ScopeId'>('ScopeId', raw)
export const skillName = (raw: string) => brandId<'SkillName'>('SkillName', raw)

/** 生成 runId：时间前缀保证字典序≈时间序，尾部随机避免碰撞。 */
export function newRunId(now: number = Date.now()): RunId {
  const ts = new Date(now)
    .toISOString()
    .replace(/[-:.TZ]/g, '')
    .slice(0, 14)
  const rand = Math.random().toString(36).slice(2, 8).padEnd(6, '0')
  return runId(`${ts}-${rand}`)
}

/** 根作用域固定为 s0；子作用域由父作用域 + 序号派生，天然全局唯一。 */
export const ROOT_SCOPE: ScopeId = scopeId('s0')

export function childScope(parent: ScopeId, ordinal: number): ScopeId {
  return scopeId(`${parent}.${ordinal}`)
}
