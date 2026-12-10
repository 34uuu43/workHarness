import type { Document, LineCounter } from 'yaml'

export type Level = 'error' | 'warn'

export interface Finding {
  readonly rule: string
  readonly level: Level
  readonly code: string
  readonly message: string
  /** 字段路径，如 `nodes[2].contract.objective`。 */
  readonly path: string
  readonly file: string
  readonly line: number
  readonly column: number
  readonly hint?: string
  readonly detail?: Readonly<Record<string, unknown>>
}

export type Report = (
  rule: string,
  level: Level,
  code: string,
  path: readonly (string | number)[],
  message: string,
  hint?: string,
  detail?: Record<string, unknown>,
) => void

export interface Ctx {
  readonly file: string
  readonly doc: Document.Parsed
  /** 合并后的图；没有 `extends` 时就是本文件。 */
  readonly raw: unknown
  /** 只剩本文件自己的内容（未合并），看子版独有语法用它。 */
  readonly own: unknown
  /** `extends` 已沿着盘上父版合并过（`raw` 是合并结果）。 */
  readonly resolved: boolean
  /** `graphs/` 根；没给就只能做单文件检查。 */
  readonly root?: string
  /** 路径 → 源码位置；找不到时退回最近已知位置。 */
  readonly locate: (path: readonly (string | number)[]) => { line: number; column: number }
  readonly report: Report
  /** 往另一个文件里报（迁移文件之类），位置按那个文件的 AST 定位。 */
  readonly reportIn: (file: string, doc: Document.Parsed, counter: LineCounter) => Report
}

export interface LintResult {
  readonly ok: boolean
  readonly findings: readonly Finding[]
}

export function pathText(path: readonly (string | number)[]): string {
  return path
    .map((seg, i) => (typeof seg === 'number' ? `[${seg}]` : i === 0 ? seg : `.${seg}`))
    .join('')
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}
