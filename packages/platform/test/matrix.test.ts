import { describe, expect, it } from 'vitest'
import {
  detect,
  assertSupported,
  featureSupport,
  isDeferred,
  report,
  supportedKeys,
  UnsupportedFeatureError,
  UnsupportedPlatformError,
} from '../src/matrix.ts'

describe('平台矩阵', () => {
  it('只把 win32-x64 当支持项', () => {
    expect(supportedKeys()).toEqual(['win32-x64'])
    expect(isDeferred(detect('win32', 'x64'))).toBe(false)
  })

  it('认识的其它组合标成暂缓', () => {
    for (const [platform, arch, key] of [
      ['win32', 'arm64', 'win32-arm64'],
      ['linux', 'x64', 'linux-x64'],
      ['linux', 'arm64', 'linux-arm64'],
    ] as const) {
      const info = detect(platform, arch)
      expect(info.key).toBe(key)
      expect(isDeferred(info)).toBe(true)
    }
  })

  it('未知组合标记 unsupported', () => {
    const info = detect('darwin', 'x64')
    expect(info.key).toBe('unsupported')
    expect(isDeferred(info)).toBe(false)
  })

  it('未知组合报 unsupported-platform 并列出支持项', () => {
    expect(() => assertSupported(detect('darwin', 'x64'), ['cli'])).toThrow(
      UnsupportedPlatformError,
    )
    expect(() => assertSupported(detect('darwin', 'x64'), ['cli'])).toThrow(
      /不支持平台 darwin\/x64/,
    )
    expect(() => assertSupported(detect('darwin', 'x64'), ['cli'])).toThrow(/win32-x64/)
  })

  it('暂缓组合只放行 cli 面（只读 / 离线命令能跑），不抛', () => {
    for (const info of [
      detect('linux', 'x64'),
      detect('linux', 'arm64'),
      detect('win32', 'arm64'),
    ]) {
      expect(() => assertSupported(info, ['cli'])).not.toThrow()
      // 设计值仍查得到（报告用），但放行闸门不看它。
      expect(featureSupport(info, 'cli')).toBe('yes')
    }
  })

  it('暂缓组合上凡起执行面的能力一律按未放行抛错，说清是暂缓', () => {
    for (const info of [
      detect('linux', 'x64'),
      detect('linux', 'arm64'),
      detect('win32', 'arm64'),
    ]) {
      expect(() => assertSupported(info, ['cli', 'sandbox.bash'])).toThrow(UnsupportedFeatureError)
      expect(() => assertSupported(info, ['cli', 'sandbox.bash'])).toThrow(/暂缓/)
      expect(() => assertSupported(info, ['sandbox.job'])).toThrow(UnsupportedFeatureError)
      expect(() => assertSupported(info, ['executor.dsh-native'])).toThrow(UnsupportedFeatureError)
      expect(() => assertSupported(info, ['cli', 'executor.opencode-acp'])).toThrow(
        UnsupportedFeatureError,
      )
    }
  })

  it('win-x64 放行 cli 与 dsh 执行器', () => {
    const info = detect('win32', 'x64')
    expect(() => assertSupported(info, ['cli', 'executor.dsh-native'])).not.toThrow()
    expect(featureSupport(info, 'sandbox.job')).toBe('yes')
  })

  it('win-x64 关掉 bash 与 systemd', () => {
    const info = detect('win32', 'x64')
    expect(() => assertSupported(info, ['sandbox.bash'])).toThrow(UnsupportedFeatureError)
    expect(() => assertSupported(info, ['service.systemd'])).toThrow(UnsupportedFeatureError)
  })

  it('win-x64 的能力全部有定论，不留 needs-verify', () => {
    const info = detect('win32', 'x64')
    const features = [
      'cli',
      'acp',
      'tui',
      'web',
      'executor.opencode-acp',
      'executor.dsh-native',
      'sandbox.pwsh',
      'sandbox.bash',
      'sandbox.job',
      'sandbox.acl',
      'service.systemd',
    ] as const
    for (const feature of features) expect(featureSupport(info, feature)).not.toBe('needs-verify')
  })

  it('report 对暂缓平台给原因与设计值，不抛', () => {
    const text = report(detect('linux', 'x64'))
    expect(text).toContain('暂缓')
    expect(text).toContain('win32-x64')
    expect(text).toContain('sandbox.bash')
  })

  it('report 对未知平台仍抛', () => {
    expect(() => report(detect('darwin', 'x64'))).toThrow(UnsupportedPlatformError)
  })
})
