/**
 * 能力是路由的唯一依据。执行器声明自己能做什么，路由按 stage 需求匹配，
 * 匹配不到就诚实失败（不静默降级到能力更弱的执行器）。
 */
export type Capability =
  | 'stream'
  | 'tools'
  | 'skills'
  | 'resume'
  | 'cancel'
  | 'sandbox'
  | 'network'
  | 'vision'

export const ALL_CAPABILITIES: readonly Capability[] = [
  'stream',
  'tools',
  'skills',
  'resume',
  'cancel',
  'sandbox',
  'network',
  'vision',
]

export function isCapability(v: string): v is Capability {
  return (ALL_CAPABILITIES as readonly string[]).includes(v)
}

/** 需求全满足才算匹配。 */
export function satisfies(have: readonly Capability[], need: readonly Capability[]): boolean {
  return need.every((n) => have.includes(n))
}

/** 缺失的能力，用于诊断信息。 */
export function missing(have: readonly Capability[], need: readonly Capability[]): Capability[] {
  return need.filter((n) => !have.includes(n))
}
