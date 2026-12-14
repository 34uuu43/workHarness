import { join } from 'node:path'

/**
 * 插件与 skill 的安装根都在 `data/` 下，和 `runs/`、`cas/` 平级。
 * 目录名即安装名；以 `.` 开头的临时目录不算安装项。
 */
export const PLUGINS_DIR = 'plugins'
export const SKILLS_DIR = 'skills'
export const LOCK_FILE = 'lock.json'
export const PLUGIN_MANIFEST = 'plugin.json'
export const SKILL_MANIFEST = 'skill.json'
export const SKILL_ENTRY = 'SKILL.md'

export type ExtensionKind = 'plugin' | 'skill'

export const kindDir = (kind: ExtensionKind): string =>
  kind === 'plugin' ? PLUGINS_DIR : SKILLS_DIR

export const manifestName = (kind: ExtensionKind): string =>
  kind === 'plugin' ? PLUGIN_MANIFEST : SKILL_MANIFEST

export const extensionsRoot = (dataRoot: string, kind: ExtensionKind): string =>
  join(dataRoot, kindDir(kind))

export const extensionRoot = (dataRoot: string, kind: ExtensionKind, name: string): string =>
  join(extensionsRoot(dataRoot, kind), name)

export const lockFile = (dataRoot: string, kind: ExtensionKind): string =>
  join(extensionsRoot(dataRoot, kind), LOCK_FILE)

/** 临时目录/文件前缀；`list` 与热加载都跳过。 */
export const TMP_PREFIX = '.tmp-'
export const OLD_PREFIX = '.old-'

export const isTmpName = (name: string): boolean => name.startsWith('.')
