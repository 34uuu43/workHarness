/**
 * 平台能力矩阵，唯一事实来源 = ADR-0002 §4.5。
 * 不支持的组合必须显式报错，不允许静默降级。
 */

export type Support = 'yes' | 'no' | 'needs-verify'

export type Feature =
  | 'cli'
  | 'acp'
  | 'tui'
  | 'web'
  | 'executor.opencode-acp'
  | 'executor.dsh-native'
  | 'sandbox.pwsh'
  | 'sandbox.bash'
  | 'sandbox.job'
  | 'sandbox.acl'
  | 'service.systemd'

export type PlatformKey = 'win32-x64' | 'win32-arm64' | 'linux-x64' | 'linux-arm64'

export interface PlatformInfo {
  readonly platform: NodeJS.Platform
  readonly arch: string
  readonly key: PlatformKey | 'unsupported'
}

const MATRIX: Readonly<Record<PlatformKey, Readonly<Record<Feature, Support>>>> = Object.freeze({
  'win32-x64': {
    cli: 'yes',
    acp: 'yes',
    tui: 'yes',
    web: 'yes',
    'executor.opencode-acp': 'yes',
    'executor.dsh-native': 'yes',
    'sandbox.pwsh': 'yes',
    'sandbox.bash': 'no',
    'sandbox.job': 'yes',
    'sandbox.acl': 'yes',
    'service.systemd': 'no',
  },
  'win32-arm64': {
    cli: 'yes',
    acp: 'yes',
    tui: 'yes',
    web: 'yes',
    'executor.opencode-acp': 'yes',
    'executor.dsh-native': 'needs-verify',
    'sandbox.pwsh': 'yes',
    'sandbox.bash': 'no',
    'sandbox.job': 'needs-verify',
    'sandbox.acl': 'yes',
    'service.systemd': 'no',
  },
  'linux-x64': {
    cli: 'yes',
    acp: 'yes',
    tui: 'no',
    web: 'yes',
    'executor.opencode-acp': 'yes',
    'executor.dsh-native': 'yes',
    'sandbox.pwsh': 'no',
    'sandbox.bash': 'yes',
    'sandbox.job': 'no',
    'sandbox.acl': 'no',
    'service.systemd': 'yes',
  },
  'linux-arm64': {
    cli: 'yes',
    acp: 'yes',
    tui: 'no',
    web: 'yes',
    'executor.opencode-acp': 'yes',
    'executor.dsh-native': 'no',
    'sandbox.pwsh': 'no',
    'sandbox.bash': 'yes',
    'sandbox.job': 'no',
    'sandbox.acl': 'no',
    'service.systemd': 'yes',
  },
})

export class UnsupportedPlatformError extends Error {
  readonly code = 'unsupported-platform'

  constructor(
    readonly platform: string,
    readonly arch: string,
  ) {
    super(`不支持平台 ${platform}/${arch}。支持：${Object.keys(MATRIX).join('、')}（见 ADR-0002）`)
    this.name = 'UnsupportedPlatformError'
  }
}

export class UnsupportedFeatureError extends Error {
  readonly code = 'unsupported-feature'

  constructor(
    readonly feature: Feature,
    readonly key: PlatformKey,
    readonly support: Support,
  ) {
    super(
      support === 'no'
        ? `能力 ${feature} 在 ${key} 不可用（ADR-0002 矩阵）`
        : `能力 ${feature} 在 ${key} 未经核实，需先跑 macOS/arm64 冒烟再启用`,
    )
    this.name = 'UnsupportedFeatureError'
  }
}

export function detect(platform: NodeJS.Platform, arch: string): PlatformInfo {
  const key = `${platform}-${arch}` as PlatformKey
  return key in MATRIX ? { platform, arch, key } : { platform, arch, key: 'unsupported' }
}

export function featureSupport(info: PlatformInfo, feature: Feature): Support {
  if (info.key === 'unsupported') throw new UnsupportedPlatformError(info.platform, info.arch)
  return MATRIX[info.key][feature]
}

export function assertSupported(info: PlatformInfo, features: readonly Feature[]): void {
  for (const feature of features) {
    const support = featureSupport(info, feature)
    if (support !== 'yes')
      throw new UnsupportedFeatureError(feature, info.key as PlatformKey, support)
  }
}

export function report(info: PlatformInfo): string {
  if (info.key === 'unsupported') throw new UnsupportedPlatformError(info.platform, info.arch)
  const rows = Object.entries(MATRIX[info.key]).map(([f, s]) => `  ${s.padEnd(13)} ${f}`)
  return [`平台 ${info.key}：`, ...rows].join('\n')
}

export const supportedKeys = (): PlatformKey[] => Object.keys(MATRIX) as PlatformKey[]
