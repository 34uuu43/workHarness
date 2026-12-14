import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { assertPackSize, normalizeAlias } from '@wh/contracts'
import type { ContextPack, Node, NodeId, PackEntry, PackOrigin } from '@wh/contracts'
import { hashOf, type Blob } from './cas.ts'

export class MissingInputError extends Error {
  readonly code = 'input-missing'

  constructor(readonly origin: PackOrigin) {
    super(
      `必需输入缺失：${origin.kind === 'graph' ? origin.name : `${origin.node}/${origin.path}`}`,
    )
    this.name = 'MissingInputError'
  }
}

export class AliasCollisionError extends Error {
  readonly code = 'input-alias-collision'

  constructor(readonly alias: string) {
    super(`输入落点名重复：${alias}，两条输入会互相覆盖`)
    this.name = 'AliasCollisionError'
  }
}

export class UnsafeAliasError extends Error {
  readonly code = 'input-alias-unsafe'

  constructor(readonly alias: string) {
    super(`落点名不安全：${JSON.stringify(alias)}，必须是 inbox 内的相对路径`)
    this.name = 'UnsafeAliasError'
  }
}

export type Resolver = (origin: PackOrigin) => Promise<Blob | null>

const NAME = /^[A-Za-z0-9._-]+$/

/** 输入边没写 `as` 时的落点：graph 输入用名字，其他用源文件名。 */
export function defaultAlias(origin: PackOrigin): string {
  return origin.kind === 'graph'
    ? `${origin.name}.md`
    : (origin.path.split(/[/\\]/).pop() ?? 'input')
}

function checkAlias(alias: string): void {
  if (
    alias.length === 0 ||
    alias.startsWith('/') ||
    !alias.split(/[/\\]/).every((seg) => seg === '' || NAME.test(seg))
  ) {
    throw new UnsafeAliasError(alias)
  }
  if (alias.split(/[/\\]/).includes('..')) throw new UnsafeAliasError(alias)
}

/** 清单哈希必须只由既定字段决定，键序不能飘。 */
export function manifestHash(entries: readonly PackEntry[]): string {
  const canonical = entries
    .map((e) => [
      e.as,
      e.sha256,
      e.bytes,
      e.origin.kind === 'graph' ? `g:${e.origin.name}` : `n:${e.origin.node}:${e.origin.path}`,
    ])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
  return hashOf(Buffer.from(JSON.stringify(canonical), 'utf8'))
}

/**
 * 按声明的输入边把包算出来。只认声明，多一个文件都不给。
 */
export async function planPack(options: {
  readonly node: Node
  readonly depth: number
  readonly resolve: Resolver
  readonly now?: number
}): Promise<ContextPack> {
  const { node, depth, resolve } = options
  const entries: PackEntry[] = []
  const aliases = new Set<string>()

  for (const input of node.inputs ?? []) {
    const blob = await resolve(input.from)
    if (blob === null) {
      if (input.required !== false) throw new MissingInputError(input.from)
      continue
    }

    const alias = normalizeAlias(input.as ?? defaultAlias(input.from))
    checkAlias(alias)
    if (aliases.has(alias)) throw new AliasCollisionError(alias)
    aliases.add(alias)

    entries.push({
      source: blob.relPath,
      as: alias,
      bytes: blob.size,
      sha256: blob.sha256,
      origin: input.from,
    })
  }

  assertPackSize(entries)
  entries.sort((a, b) => a.as.localeCompare(b.as))

  return {
    node: node.id,
    depth,
    createdAt: options.now ?? Date.now(),
    entries,
    totalBytes: entries.reduce((sum, e) => sum + e.bytes, 0),
    manifestSha: manifestHash(entries),
  }
}

export async function writePack(dir: string, pack: ContextPack): Promise<void> {
  await writeFile(join(dir, 'pack.json'), `${JSON.stringify(pack, null, 2)}\n`, 'utf8')
}

export async function readPack(dir: string): Promise<ContextPack> {
  const raw = JSON.parse(await readFile(join(dir, 'pack.json'), 'utf8')) as ContextPack
  const expected = manifestHash(raw.entries)
  if (expected !== raw.manifestSha) {
    throw new Error(`pack.json 被改动：清单哈希 ${raw.manifestSha} ≠ 重算 ${expected}`)
  }
  return raw
}

/** 供 board 与审计使用的一行摘要。 */
export function summarize(pack: ContextPack): string {
  const sources = new Set<string>()
  for (const entry of pack.entries) {
    sources.add(
      entry.origin.kind === 'graph' ? `graph:${entry.origin.name}` : `node:${entry.origin.node}`,
    )
  }
  return `${pack.entries.length} 个输入 / ${pack.totalBytes} 字节 / 来源 ${[...sources].sort().join(',') || '无'}`
}

export function nodeKey(id: NodeId): string {
  return id
}
