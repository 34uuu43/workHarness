import type { Capability } from '@wh/contracts'

import type { ExtensionKind } from './layout.ts'

export type { ExtensionKind } from './layout.ts'

/** 来源只有两种；`builtin`/`git` 等留给以后。 */
export type ExtensionSource =
  | { readonly kind: 'local'; readonly path: string }
  | { readonly kind: 'npm'; readonly spec: string; readonly integrity: string }

/**
 * 列表状态。`installed` 只表示目录与哈希对得上（M4 早段还没有宿主）；
 * 有宿主之后健康条目会细分成 `active` / `pending`。
 */
export type ExtensionState = 'installed' | 'disabled' | 'quarantined' | 'drift' | 'residue'

export interface LockEntry {
  readonly version: string
  readonly treeSha: string
  readonly source: ExtensionSource
  readonly installedAt: number
  readonly enabled: boolean
  readonly state?: ExtensionState
}

/** `lock.json` 就是名字到条目的平表，不加外层包装。 */
export type LockFile = Record<string, LockEntry>

export interface InstalledExtension {
  readonly name: string
  readonly kind: ExtensionKind
  readonly entry: LockEntry
  /** 目录实算状态：目录不在或哈希不符时与 `entry.state` 不同。 */
  readonly state: ExtensionState
}

export interface PluginToolDecl {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
}

/** `plugin.json` 文件内容。`permissions` 是声明式审计，不是围栏。 */
export interface PluginManifest {
  readonly api: 1
  readonly name: string
  readonly version: string
  readonly description: string
  readonly main: string
  readonly permissions?: readonly PluginPermission[]
  readonly timeoutMs?: number
  readonly tools?: readonly PluginToolDecl[]
}

export const PLUGIN_PERMISSIONS = ['fs:read', 'fs:write', 'net', 'exec', 'env'] as const

export type PluginPermission = (typeof PLUGIN_PERMISSIONS)[number]

export const isPluginPermission = (raw: string): raw is PluginPermission =>
  (PLUGIN_PERMISSIONS as readonly string[]).includes(raw)

/** `skill.json` 文件内容；`source` 可留空，安装时以实际来源覆盖。 */
export interface SkillFile {
  readonly name: string
  readonly version: string
  readonly description: string
  readonly entry: string
  readonly capabilities?: readonly Capability[]
  readonly requires?: readonly string[]
  readonly source?: { readonly kind: string; readonly [key: string]: unknown }
}

export const MAX_MANIFEST_BYTES = 256 * 1024
export const DEFAULT_TOOL_TIMEOUT_MS = 60_000
export const MAX_TOOL_TIMEOUT_MS = 300_000
export const MAX_DESCRIPTION_CHARS = 500
export const MAX_TOOLS = 32
