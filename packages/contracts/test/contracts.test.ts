import { describe, expect, it } from 'vitest'
import { InvalidIdError, newRunId, runId } from '../src/ids.ts'
import { assertTransition, canTransition, IllegalTransitionError, isTerminalState } from '../src/run.ts'
import { missing, satisfies } from '../src/capability.ts'

describe('ids', () => {
  it('接受合法 slug', () => {
    expect(runId('20261209-abc123')).toBe('20261209-abc123')
  })

  it('拒绝大写、空串与超长', () => {
    expect(() => runId('Bad')).toThrow(InvalidIdError)
    expect(() => runId('')).toThrow(InvalidIdError)
    expect(() => runId('a'.repeat(65))).toThrow(InvalidIdError)
  })

  it('生成可排序且合法的 runId', () => {
    const a = newRunId(1_700_000_000_000)
    const b = newRunId(1_700_000_001_000)
    expect(a < b).toBe(true)
    expect(() => runId(a)).not.toThrow()
  })
})

describe('run 状态机', () => {
  it('允许主干路径与重试', () => {
    expect(canTransition('queued', 'running')).toBe(true)
    expect(canTransition('running', 'awaiting-approval')).toBe(true)
    expect(canTransition('awaiting-approval', 'running')).toBe(true)
    expect(canTransition('failed', 'queued')).toBe(true)
  })

  it('拒绝跳跃与终态复活', () => {
    expect(canTransition('queued', 'succeeded')).toBe(false)
    expect(canTransition('succeeded', 'running')).toBe(false)
    expect(() => assertTransition('queued', 'succeeded')).toThrow(IllegalTransitionError)
  })

  it('终态判定', () => {
    expect(isTerminalState('succeeded')).toBe(true)
    expect(isTerminalState('running')).toBe(false)
  })
})

describe('能力匹配', () => {
  it('全满足才通过，缺项可诊断', () => {
    expect(satisfies(['stream', 'tools'], ['tools'])).toBe(true)
    expect(satisfies(['stream'], ['tools', 'skills'])).toBe(false)
    expect(missing(['stream'], ['tools', 'skills'])).toEqual(['tools', 'skills'])
  })
})
