/**
 * 平台能力矩阵，唯一事实来源 = ADR-0002 §4.5。
 * 不支持的组合必须显式报错，不允许静默降级。
 * 2026-12-14 起只有 `win32-x64` 是支持项，其余 key 留着当设计参考。
 * 暂缓平台只放行 `cli` 面（只读 / 离线命令：lint、board、trace、queue、plugin… 都能跑）；
 * 凡起执行面的能力（`sandbox.*`、`executor.*`）一律按未放行处理。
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

/** 本期唯一支持项；其余 key 在矩阵里保留，但一律按暂缓处理。 */
const SUPPORTED_KEYS: readonly PlatformKey[] = ['win32-x64']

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
    /** 传了就说明这个组合认识、只是暂缓；不传就是完全不认识。 */
    readonly key?: PlatformKey,
  ) {
    super(
      key === undefined
        ? `不支持平台 ${platform}/${arch}。支持：${SUPPORTED_KEYS.join('、')}（见 ADR-0002）`
        : `平台 ${key} 暂缓支持，本期只支持 ${SUPPORTED_KEYS.join('、')}（ADR-0002 §4）`,
    )
    this.name = 'UnsupportedPlatformError'
  }
}

export class UnsupportedFeatureError extends Error {
  readonly code = 'unsupported-feature'

  constructor(
    readonly feature: Feature,
    readonly key: PlatformKey,
    readonly support: Support,
    /** 这个组合认识但本期暂缓：不是矩阵里的 no/needs-verify，而是整条线未放行。 */
    readonly deferred = false,
  ) {
    super(
      deferred
        ? `能力 ${feature} 在 ${key} 暂缓（本期只支持 ${SUPPORTED_KEYS.join('、')}，ADR-0002 §4）`
        : support === 'no'
          ? `能力 ${feature} 在 ${key} 不可用（ADR-0002 §4 矩阵）`
          : `能力 ${feature} 在 ${key} 标 ${support}，按未放行处理（ADR-0002 §4）`,
    )
    this.name = 'UnsupportedFeatureError'
  }
}

export function detect(platform: NodeJS.Platform, arch: string): PlatformInfo {
  const key = `${platform}-${arch}` as PlatformKey
  return key in MATRIX ? { platform, arch, key } : { platform, arch, key: 'unsupported' }
}

/** 认识、但本期暂缓（win32-arm64 / linux-*）。`unsupported` 不算暂缓。 */
export function isDeferred(info: PlatformInfo): boolean {
  return info.key !== 'unsupported' && !SUPPORTED_KEYS.includes(info.key)
}

/** 矩阵里的设计值（含暂缓平台）；`unsupported` 才算不认识。放行与否看 `assertSupported`。 */
export function featureSupport(info: PlatformInfo, feature: Feature): Support {
  if (info.key === 'unsupported') throw new UnsupportedPlatformError(info.platform, info.arch)
  return MATRIX[info.key][feature]
}

/**
 * 放行闸门。`win32-x64` 按矩阵只放 `yes`；暂缓平台只放 `cli`（只读/离线命令可用，源码态能 lint），
 * 其余能力按未放行抛错；`unsupported` 平台一律抛 unsupported-platform。
 */
export function assertSupported(info: PlatformInfo, features: readonly Feature[]): void {
  if (info.key === 'unsupported') throw new UnsupportedPlatformError(info.platform, info.arch)
  const key = info.key
  const deferred = isDeferred(info)
  for (const feature of features) {
    if (deferred) {
      if (feature === 'cli') continue
      throw new UnsupportedFeatureError(feature, key, MATRIX[key][feature], true)
    }
    const support = MATRIX[key][feature]
    if (support !== 'yes') throw new UnsupportedFeatureError(feature, key, support)
  }
}

export function report(info: PlatformInfo): string {
  if (info.key === 'unsupported') throw new UnsupportedPlatformError(info.platform, info.arch)
  const rows = Object.entries(MATRIX[info.key]).map(([f, s]) => `  ${s.padEnd(13)} ${f}`)
  if (isDeferred(info)) {
    return [
      `平台 ${info.key}：暂缓（本期只支持 ${SUPPORTED_KEYS.join('、')}，ADR-0002 §4；下面是设计值）`,
      ...rows,
    ].join('\n')
  }
  return [`平台 ${info.key}：`, ...rows].join('\n')
}

export const supportedKeys = (): PlatformKey[] => [...SUPPORTED_KEYS]
