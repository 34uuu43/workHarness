import { describe, expect, it } from 'vitest'
import {
  InvalidIdError,
  childScope,
  nodeId,
  ROOT_SCOPE,
  runId,
  scopeId,
  type ScopeId,
} from '../src/ids.ts'
import {
  assertTransition,
  assertTransitionNode,
  canTransition,
  canTransitionNode,
  IllegalTransitionError,
  isTerminalState,
} from '../src/run.ts'
import { missing, satisfies } from '../src/capability.ts'
import { planScope } from '../src/scope.ts'
import { assertGraphSize, GraphSizeError, MAX_NODES } from '../src/graph.ts'

describe('ids', () => {
  it('接受合法 slug（含作用域点号）', () => {
    expect(runId('20261209-abc123')).toBe('20261209-abc123')
    expect(scopeId('s0.3')).toBe('s0.3')
  })

  it('拒绝大写、空串与超长', () => {
    expect(() => runId('Bad')).toThrow(InvalidIdError)
    expect(() => runId('')).toThrow(InvalidIdError)
    expect(() => runId('a'.repeat(65))).toThrow(InvalidIdError)
  })

  it('子作用域由父派生，天然唯一', () => {
    expect(childScope(ROOT_SCOPE, 1)).toBe('s0.1')
    expect(childScope(scopeId('s0.1'), 2)).toBe('s0.1.2')
  })
})

describe('作用域解析（严格树）', () => {
  const allocate = (parent: ScopeId) => childScope(parent, 9)

  it('inherit 与兄弟同目录，只读回自身', () => {
    const plan = planScope({ node: nodeId('web'), parentScope: ROOT_SCOPE, allocate })
    expect(plan.writeScope).toBe('s0')
    expect(plan.forks).toBe(false)
    expect(plan.readScopes).toEqual([])
  })

  it('new 开子作用域，父变只读', () => {
    const plan = planScope({
      node: nodeId('digest'),
      scope: 'new',
      parentScope: ROOT_SCOPE,
      allocate,
    })
    expect(plan.writeScope).toBe('s0.9')
    expect(plan.forks).toBe(true)
    expect(plan.readScopes).toEqual(['s0'])
  })

  it('reads 点名兄弟节点，不去重写自身作用域', () => {
    const plan = planScope({
      node: nodeId('merge'),
      scope: 'new',
      reads: [
        { kind: 'node', node: nodeId('web') },
        { kind: 'scope', id: ROOT_SCOPE },
      ],
      parentScope: ROOT_SCOPE,
      allocate,
    })
    expect(plan.readNodes).toEqual(['web'])
    expect(plan.readScopes).toEqual(['s0'])
  })

  it('隔代祖先不会被自动带入', () => {
    const plan = planScope({
      node: nodeId('deep'),
      scope: 'new',
      parentScope: scopeId('s0.1'),
      allocate,
    })
    expect(plan.readScopes).toEqual(['s0.1'])
  })
})

describe('状态机', () => {
  it('运行允许主干路径与重试', () => {
    expect(canTransition('queued', 'running')).toBe(true)
    expect(canTransition('failed', 'queued')).toBe(true)
    expect(() => assertTransition('queued', 'succeeded')).toThrow(IllegalTransitionError)
    expect(isTerminalState('succeeded')).toBe(true)
  })

  it('节点：running 可等闸门，终态不复活', () => {
    expect(canTransitionNode('running', 'awaiting-approval')).toBe(true)
    expect(canTransitionNode('awaiting-approval', 'running')).toBe(true)
    expect(canTransitionNode('failed', 'ready')).toBe(true)
    expect(() => assertTransitionNode('succeeded', 'running')).toThrow(IllegalTransitionError)
  })

  it('节点：pending 可直接跳过或被阻塞', () => {
    expect(canTransitionNode('pending', 'skipped')).toBe(true)
    expect(canTransitionNode('pending', 'blocked')).toBe(true)
    expect(canTransitionNode('pending', 'running')).toBe(false)
  })
})

describe('图规模硬上限', () => {
  it('等于上限放行，超限报错', () => {
    expect(() => assertGraphSize(MAX_NODES)).not.toThrow()
    expect(() => assertGraphSize(MAX_NODES + 1)).toThrow(GraphSizeError)
  })
})

describe('能力匹配', () => {
  it('全满足才通过，缺项可诊断', () => {
    expect(satisfies(['stream', 'tools'], ['tools'])).toBe(true)
    expect(satisfies(['stream'], ['tools', 'skills'])).toBe(false)
    expect(missing(['stream'], ['tools', 'skills'])).toEqual(['tools', 'skills'])
  })
})
