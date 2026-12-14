import type { Capability } from './capability.ts'
import type { SkillName } from './ids.ts'
import { createHash } from 'node:crypto'

/**
 * 一次 run 的 skill 集合哈希：排序后的 `name@sha256` 逐行喂 sha256，
 * 空集合就是空串哈希（`run-start` 永远带上，事后能复现用了哪一版）。
 * 同一 skill 出现在多个节点只算一次；名字与内容任一变化都会改哈希。
 */
export function skillSetSha(
  refs: readonly { readonly name: string; readonly sha256: string }[],
): string {
  const lines = [...new Set(refs.map((ref) => `${ref.name}@${ref.sha256}`))].sort()
  const hash = createHash('sha256')
  for (const line of lines) hash.update(`${line}\n`)
  return hash.digest('hex')
}

/**
 * skill 以 SKILL.md 目录为一等形态，对 dsh 与 opencode 双向兼容。
 * 安装时必须带校验和与来源，禁止 `latest`。
 */
export interface SkillManifest {
  readonly name: SkillName
  readonly version: string
  readonly description: string
  /** 相对 skill 根目录的入口文件。 */
  readonly entry: string
  readonly capabilities?: readonly Capability[]
  readonly requires?: readonly string[]
  readonly source: SkillSource
}

export type SkillSource =
  | { readonly kind: 'builtin' }
  | { readonly kind: 'git'; readonly url: string; readonly rev: string }
  | { readonly kind: 'npm'; readonly spec: string; readonly integrity: string }
  | { readonly kind: 'local'; readonly path: string }

export interface InstalledSkill {
  readonly manifest: SkillManifest
  readonly root: string
  readonly sha256: string
  readonly installedAt: number
}
