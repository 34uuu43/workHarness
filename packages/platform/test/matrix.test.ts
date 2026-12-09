import { describe, expect, it } from 'vitest'
import {
  detect,
  assertSupported,
  report,
  UnsupportedFeatureError,
  UnsupportedPlatformError,
} from '../src/matrix.ts'

describe('平台矩阵', () => {
  it('识别受支持组合', () => {
    expect(detect('win32', 'x64').key).toBe('win32-x64')
    expect(detect('linux', 'arm64').key).toBe('linux-arm64')
  })

  it('未知组合标记 unsupported 并报错', () => {
    const info = detect('darwin', 'x64')
    expect(info.key).toBe('unsupported')
    expect(() => report(info)).toThrow(UnsupportedPlatformError)
  })

  it('win-x64 放行 cli 与 dsh 执行器', () => {
    const info = detect('win32', 'x64')
    expect(() => assertSupported(info, ['cli', 'executor.dsh-native'])).not.toThrow()
  })

  it('linux-arm64 关闭 dsh 执行器，且报错可读', () => {
    const info = detect('linux', 'arm64')
    expect(() => assertSupported(info, ['executor.dsh-native'])).toThrow(UnsupportedFeatureError)
    expect(() => assertSupported(info, ['executor.opencode-acp'])).not.toThrow()
  })

  it('needs-verify 视为未放行', () => {
    const info = detect('win32', 'arm64')
    expect(() => assertSupported(info, ['executor.dsh-native'])).toThrow(/未经核实/)
  })

  it('linux 无 TUI', () => {
    expect(() => assertSupported(detect('linux', 'x64'), ['tui'])).toThrow(UnsupportedFeatureError)
  })

  it('job 只在 win-x64 放行，linux 走进程组降级', () => {
    expect(() => assertSupported(detect('win32', 'x64'), ['sandbox.job'])).not.toThrow()
    expect(() => assertSupported(detect('win32', 'arm64'), ['sandbox.job'])).toThrow(/未经核实/)
    expect(() => assertSupported(detect('linux', 'x64'), ['sandbox.job'])).toThrow(
      UnsupportedFeatureError,
    )
  })
})
