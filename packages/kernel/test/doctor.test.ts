import { describe, expect, it } from 'vitest'
import { detect } from '@wh/platform'
import { doctor } from '../src/doctor.ts'

describe('doctor 平台口径', () => {
  it('支持平台不给红', async () => {
    const result = await doctor(detect('win32', 'x64'))
    expect(result.problems).toEqual([])
    expect(result.ok).toBe(true)
    expect(result.lines.some((line) => line.includes('win32-x64'))).toBe(true)
  })

  it('暂缓平台只报原因与设计值，不进 problems', async () => {
    const result = await doctor(detect('linux', 'x64'))
    expect(result.problems).toEqual([])
    const text = result.lines.join('\n')
    expect(text).toContain('暂缓')
    expect(text).toContain('win32-x64')
  })

  it('未知平台进 problems', async () => {
    const result = await doctor(detect('darwin', 'x64'))
    expect(result.ok).toBe(false)
    expect(result.problems.join('\n')).toContain('不支持平台')
  })
})
