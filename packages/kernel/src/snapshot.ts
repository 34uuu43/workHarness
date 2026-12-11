import { MAX_INBOX_BYTES, MAX_INBOX_FILES, type GraphDef } from '@wh/contracts'
import type { InputFrom, InputRef } from '@wh/queue'
import type { Cas } from '@wh/runs'
import { readFile, stat } from 'node:fs/promises'
import { relative, resolve, sep } from 'node:path'

/** 入队前的取值：文本、已经读出的字节，或一个待读的文件。 */
export type InputValue =
  | { readonly text: string; readonly from?: InputFrom }
  | { readonly bytes: Uint8Array; readonly from?: InputFrom }
  | { readonly path: string; readonly from?: InputFrom }

/** 入队阶段拒收；`code` 直接进日志，不悄悄丢。 */
export class EnqueueInvalid extends Error {
  readonly code = 'enqueue-invalid'
  constructor(message: string) {
    super(message)
    this.name = 'EnqueueInvalid'
  }
}

export class PackOverflow extends Error {
  readonly code = 'pack-overflow'
  constructor(message: string) {
    super(message)
    this.name = 'PackOverflow'
  }
}

export interface SnapshotOptions {
  /** 文件必须落在这个目录里；不给就随便（手工入队）。 */
  readonly inbox?: string
}

/** 只允许 `data/queue/inbox/` 里的文件，防止把任意路径塞进队列。 */
function inside(root: string, path: string): boolean {
  const back = relative(root, path)
  return back !== '' && !back.startsWith('..') && !back.startsWith(sep)
}

/**
 * 入队即把字节放进 CAS，`entry.json` 只留下哈希与来路。
 *
 * 图入参逐个对：没声明的、必填缺的、超单包上限的，一律在入队时拒，
 * 不等到认领才发现文件已经被改过。
 */
export async function snapshotInputs(
  graph: GraphDef,
  values: Readonly<Record<string, InputValue>>,
  cas: Cas,
  options: SnapshotOptions = {},
): Promise<Record<string, InputRef>> {
  const declared = new Map((graph.inputs ?? []).map((spec) => [spec.name, spec]))

  for (const name of Object.keys(values)) {
    if (!declared.has(name)) throw new EnqueueInvalid(`图上没有入参 ${name}`)
  }
  if (Object.keys(values).length > MAX_INBOX_FILES) {
    throw new PackOverflow(`入参 ${Object.keys(values).length} 个，超过上限 ${MAX_INBOX_FILES}`)
  }

  let total = 0
  const out: Record<string, InputRef> = {}
  for (const [name, spec] of declared) {
    const value = values[name]
    if (value === undefined) {
      if (spec.required !== false) throw new EnqueueInvalid(`缺图入参 ${name}`)
      continue
    }

    const bytes = await (async (): Promise<Buffer> => {
      if ('text' in value) return Buffer.from(value.text, 'utf8')
      if ('bytes' in value) return Buffer.from(value.bytes)
      const path = resolve(value.path)
      if (options.inbox !== undefined && !inside(options.inbox, path)) {
        throw new EnqueueInvalid(`入参 ${name} 的文件不在 inbox 里：${path}`)
      }
      const info = await stat(path).catch(() => undefined)
      if (info === undefined || !info.isFile())
        throw new EnqueueInvalid(`入参 ${name} 读不到：${path}`)
      if (info.size > MAX_INBOX_BYTES) {
        throw new PackOverflow(`入参 ${name} 有 ${info.size} 字节，超过单包上限 ${MAX_INBOX_BYTES}`)
      }
      return readFile(path)
    })()

    total += bytes.byteLength
    if (total > MAX_INBOX_BYTES) {
      throw new PackOverflow(`入参合计超过上限 ${MAX_INBOX_BYTES} 字节`)
    }
    const blob = await cas.put(bytes)
    out[name] = {
      sha256: blob.sha256,
      bytes: blob.size,
      from: value.from ?? ('path' in value ? 'path' : 'text'),
    }
  }
  return out
}
