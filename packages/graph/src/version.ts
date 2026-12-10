import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { isSlug } from '@wh/contracts'

/** 继承链上限，与节点深度上限分开计。 */
export const MAX_CHAIN = 8
export const PIN_LEN = 12
export const PIN = /^[0-9a-f]{12}$/

/**
 * 键序固定的 JSON。pin、diff 都靠它 —— `JSON.stringify` 随键序变，不能直接用。
 * `undefined` 当不存在丢掉，与「字段没写」等价。
 */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/** pin 取内容哈希的前 12 位，与 ADR-0008 §3.2 一致。 */
export function pinOf(value: unknown): string {
  return createHash('sha256').update(canonical(value)).digest('hex').slice(0, PIN_LEN)
}

export interface Extends {
  readonly id: string
  readonly version: number
  readonly sha: string
}

/** `extends: <id>@<N>#<sha>`；返回字符串表示不合法及原因。 */
export function parseExtends(text: string): Extends | string {
  const parts = /^([^@#]+)@(\d+)#(.+)$/.exec(text.trim())
  if (parts === null) return 'extends 必须写成 `<id>@<N>#<sha12>`'
  const [, id, rawVersion, sha] = parts as unknown as [string, string, string, string]
  if (!isSlug(id)) return `extends 里的图 id \`${id}\` 不是 slug`
  const version = Number(rawVersion)
  if (!Number.isInteger(version) || version < 1) return 'extends 里的版本必须是 ≥1 的整数'
  if (!PIN.test(sha)) return `extends 里的 pin 必须是 ${PIN_LEN} 位小写十六进制`
  return { id, version, sha }
}

export interface Ref {
  readonly id: string
  readonly version?: number
}

/** `<id>` 或 `<id>@<N>`；返回字符串表示不合法及原因。 */
export function parseRef(text: string): Ref | string {
  const trimmed = text.trim()
  const at = trimmed.lastIndexOf('@')
  const id = at === -1 ? trimmed : trimmed.slice(0, at)
  if (!isSlug(id)) return `图引用 \`${trimmed}\` 不合法：id 必须是 slug`
  if (at === -1) return { id }
  const version = Number(trimmed.slice(at + 1))
  if (!Number.isInteger(version) || version < 1)
    return `图引用 \`${trimmed}\` 的版本必须是 ≥1 的整数`
  return { id, version }
}

const VERSION_FILE = /^v(\d+)\.ya?ml$/

/** 目录里已发布的版本，从高到低。缺目录返回空。 */
export function versionsIn(dir: string): number[] {
  const names = (() => {
    try {
      return readdirSync(dir)
    } catch {
      return []
    }
  })()
  return names
    .map((name) => VERSION_FILE.exec(name))
    .filter((hit): hit is RegExpExecArray => hit !== null)
    .map((hit) => Number(hit[1]))
    .sort((a, b) => b - a)
}

/** 图目录：`graphs/<id>`，没有就试种子目录 `graphs/_<id>`。 */
export function graphDir(root: string, id: string): string {
  const plain = join(root, id)
  return existsSync(plain) ? plain : join(root, `_${id}`)
}

/** `graphs/<id>/v<N>.yaml`，实际扩展名按盘上存在的来；都没有时给 `.yaml`。 */
export function graphPath(root: string, id: string, version: number): string {
  const dir = graphDir(root, id)
  for (const ext of ['yaml', 'yml', 'json']) {
    const file = join(dir, `v${version}.${ext}`)
    if (existsSync(file)) return file
  }
  return join(dir, `v${version}.yaml`)
}

export const readGraph = (file: string): string => readFileSync(file, 'utf8')
