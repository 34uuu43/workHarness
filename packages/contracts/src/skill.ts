import type { Capability } from './capability.ts'
import type { SkillName } from './ids.ts'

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
