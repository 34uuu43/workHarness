import type { Feature, PlatformInfo } from '@wh/platform'
import { assertSupported, detect } from '@wh/platform'

export interface Profile {
  readonly name: string
  readonly requires: readonly Feature[]
  /** 允许装配的插件名（收窄用）；空数组 = 装全部已启用的。 */
  readonly plugins: readonly string[]
}

export const DEFAULT_PROFILE: Profile = Object.freeze({
  name: 'default',
  requires: ['cli'] as const,
  plugins: [] as const,
})

export class ProfileError extends Error {
  readonly code = 'profile-invalid'
}

export function parseProfile(raw: unknown, fallback: Profile = DEFAULT_PROFILE): Profile {
  if (raw === undefined || raw === null) return fallback
  if (typeof raw !== 'object') throw new ProfileError('profile 必须是对象')
  const obj = raw as Record<string, unknown>

  const name = obj['name']
  if (typeof name !== 'string' || name.length === 0) throw new ProfileError('profile.name 必填')

  const requires = obj['requires'] ?? fallback.requires
  if (!Array.isArray(requires) || requires.some((r) => typeof r !== 'string')) {
    throw new ProfileError('profile.requires 必须是字符串数组')
  }

  const plugins = obj['plugins'] ?? []
  if (!Array.isArray(plugins) || plugins.some((p) => typeof p !== 'string')) {
    throw new ProfileError('profile.plugins 必须是字符串数组')
  }

  return { name, requires: requires as Feature[], plugins }
}

/** 装配前先按平台矩阵卡一遍，避免启动到一半才发现跑不了。 */
export function gateProfile(
  profile: Profile,
  info: PlatformInfo = detect(process.platform, process.arch),
): void {
  assertSupported(info, profile.requires)
}
