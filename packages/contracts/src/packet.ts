import type { NodeId } from './ids.ts'

/**
 * 上下文包：父节点在 spawn 时物化给子节点的全部输入。
 * 节点只看得见 pack 里的东西，看不见父目录、祖先与兄弟。
 */
export const MAX_INBOX_FILES = 24
export const MAX_INBOX_BYTES = 256 * 1024
export const SUMMARY_MAX_BYTES = 8 * 1024

export type PackOrigin =
  | { readonly kind: 'graph'; readonly name: string }
  | { readonly kind: 'node'; readonly node: NodeId; readonly path: string }

export interface PackEntry {
  /** CAS 内的相对路径（`cas/<xx>/<sha256>`），冻结进 pack.json，CAS 搬家不用改格式。 */
  readonly source: string
  /** inbox 内的相对落点。 */
  readonly as: string
  readonly bytes: number
  readonly sha256: string
  readonly origin: PackOrigin
}

export interface ContextPack {
  readonly node: NodeId
  readonly depth: number
  readonly createdAt: number
  readonly entries: readonly PackEntry[]
  readonly totalBytes: number
  /** 清单自身哈希，写进 board，重跑时核对。 */
  readonly manifestSha: string
}

export class PackOverflowError extends Error {
  readonly code = 'pack-overflow'

  constructor(
    readonly files: number,
    readonly bytes: number,
  ) {
    super(`输入包超限：${files}/${MAX_INBOX_FILES} 个文件，${bytes}/${MAX_INBOX_BYTES} 字节`)
    this.name = 'PackOverflowError'
  }
}

export function assertPackSize(entries: readonly { bytes: number }[]): void {
  const bytes = entries.reduce((sum, e) => sum + e.bytes, 0)
  if (entries.length > MAX_INBOX_FILES || bytes > MAX_INBOX_BYTES) {
    throw new PackOverflowError(entries.length, bytes)
  }
}

/** 落点名写 `inbox/…` 时去掉这层前缀，避免落成 `inbox/inbox/…`。 */
export function normalizeAlias(alias: string): string {
  return alias.replace(/^\.?[\\/]?inbox[\\/]/i, '')
}

export class SummaryMissingError extends Error {
  readonly code = 'summary-missing'
  constructor(node: NodeId) {
    super(`节点 ${node} 未产出 summary.md（每个节点必须蒸馏一份摘要）`)
    this.name = 'SummaryMissingError'
  }
}

export class SummaryTooLargeError extends Error {
  readonly code = 'summary-too-large'
  constructor(bytes: number) {
    super(`summary.md 超限：${bytes}/${SUMMARY_MAX_BYTES} 字节`)
    this.name = 'SummaryTooLargeError'
  }
}

export function assertSummary(node: NodeId, bytes: number | null): void {
  if (bytes === null) throw new SummaryMissingError(node)
  if (bytes > SUMMARY_MAX_BYTES) throw new SummaryTooLargeError(bytes)
}
