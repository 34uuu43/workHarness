/**
 * 品牌化 ID。运行期只做一次 slug 校验，之后由类型系统防止串用。
 */
declare const brand: unique symbol

type Branded<T, B extends string> = T & { readonly [brand]: B }

export type RunId = Branded<string, 'RunId'>
export type FlowId = Branded<string, 'FlowId'>
export type StageId = Branded<string, 'StageId'>
export type SkillName = Branded<string, 'SkillName'>
export type PluginName = Branded<string, 'PluginName'>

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
export const flowId = (raw: string) => brandId<'FlowId'>('FlowId', raw)
export const stageId = (raw: string) => brandId<'StageId'>('StageId', raw)
export const skillName = (raw: string) => brandId<'SkillName'>('SkillName', raw)

/** 生成 runId：时间前缀保证字典序≈时间序，尾部随机避免碰撞。 */
export function newRunId(now: number = Date.now()): RunId {
  const ts = new Date(now).toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
  const rand = Math.random().toString(36).slice(2, 8).padEnd(6, '0')
  return runId(`${ts}-${rand}`)
}
