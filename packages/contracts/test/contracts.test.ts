import { describe, expect, it } from 'vitest'
import { InvalidIdError, isNodeId, nodeId, runId } from '../src/ids.ts'
import { isSpawned, MAX_CHILDREN } from '../src/spawn.ts'
import {
  assertTransition,
  assertTransitionNode,
  canTransition,
  canTransitionNode,
  IllegalTransitionError,
  isTerminalState,
} from '../src/run.ts'
import { missing, satisfies } from '../src/capability.ts'
import {
  assertDepth,
  assertGraphSize,
  DEFAULT_CONCURRENT_SESSIONS,
  depthOf,
  GraphDepthError,
  GraphSizeError,
  levelOf,
  MAX_CONCURRENT_SESSIONS,
  MAX_DEPTH,
  MAX_NODES,
  MAX_NODES_WARN,
  MAX_SESSIONS_PER_RUN,
  type Node,
} from '../src/graph.ts'
import {
  assertPackSize,
  assertSummary,
  MAX_INBOX_FILES,
  PackOverflowError,
  SummaryMissingError,
  SummaryTooLargeError,
} from '../src/packet.ts'

const node = (id: string, parent?: string): Node => ({
  id: nodeId(id),
  kind: 'agent',
  ...(parent ? { parent: nodeId(parent) } : {}),
  contract: { objective: 'o', format: 'f', boundaries: ['b'] },
  outputs: [{ path: 'summary.md', mediaType: 'text/markdown' }],
})

describe('ids', () => {
  it('接受合法 slug', () => {
    expect(runId('20261209-abc123')).toBe('20261209-abc123')
  })

  it('拒绝大写、空串与超长', () => {
    expect(() => runId('Bad')).toThrow(InvalidIdError)
    expect(() => runId('')).toThrow(InvalidIdError)
    expect(() => runId('a'.repeat(65))).toThrow(InvalidIdError)
  })

  it('运行期节点 id 带斜杠，手写 id 不带', () => {
    expect(nodeId('web/verify-a-1')).toBe('web/verify-a-1')
    expect(isNodeId('web/verify-a-1')).toBe(true)
    expect(isNodeId('web')).toBe(true)
    expect(isNodeId('web/')).toBe(false)
    expect(isNodeId('/web')).toBe(false)
    expect(isNodeId('web/Verify')).toBe(false)
    expect(isNodeId('a/b/c')).toBe(true)
  })
})

describe('树：深度与层级', () => {
  const nodes = [node('root'), node('a', 'root'), node('b', 'a')]

  it('深度按父链推导', () => {
    expect(depthOf(nodes, nodeId('root'))).toBe(0)
    expect(depthOf(nodes, nodeId('a'))).toBe(1)
    expect(depthOf(nodes, nodeId('b'))).toBe(2)
  })

  it('根节点的层级名为 root', () => {
    expect(levelOf(nodes[0]!)).toBe('root')
    expect(levelOf(nodes[1]!)).toBe('root')
    expect(levelOf(nodes[2]!)).toBe('a')
  })

  it('父子成环时报错', () => {
    const cyclic = [node('x', 'y'), node('y', 'x')]
    expect(() => depthOf(cyclic, nodeId('x'))).toThrow(/成环/)
  })

  it('深度上限', () => {
    expect(() => assertDepth(MAX_DEPTH)).not.toThrow()
    expect(() => assertDepth(MAX_DEPTH + 1)).toThrow(GraphDepthError)
  })
})

describe('上下文包限额', () => {
  it('文件数与字节数都受限', () => {
    expect(() => assertPackSize([{ bytes: 1 }])).not.toThrow()
    expect(() =>
      assertPackSize(Array.from({ length: MAX_INBOX_FILES + 1 }, () => ({ bytes: 1 }))),
    ).toThrow(PackOverflowError)
    expect(() => assertPackSize([{ bytes: 1000 * 1024 }])).toThrow(/超限/)
  })

  it('summary 必须存在且不超限', () => {
    expect(() => assertSummary(nodeId('a'), null)).toThrow(SummaryMissingError)
    expect(() => assertSummary(nodeId('a'), 100)).not.toThrow()
    expect(() => assertSummary(nodeId('a'), 999_999)).toThrow(SummaryTooLargeError)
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

  it('节点宽松、会话收紧：两个旋钮不共用度量', () => {
    expect(MAX_NODES).toBeGreaterThan(MAX_SESSIONS_PER_RUN)
    expect(MAX_NODES_WARN).toBeLessThan(MAX_NODES)
    expect(DEFAULT_CONCURRENT_SESSIONS).toBeLessThanOrEqual(MAX_CONCURRENT_SESSIONS)
  })
})

describe('能力匹配', () => {
  it('全满足才通过，缺项可诊断', () => {
    expect(satisfies(['stream', 'tools'], ['tools'])).toBe(true)
    expect(satisfies(['stream'], ['tools', 'skills'])).toBe(false)
    expect(missing(['stream'], ['tools', 'skills'])).toEqual(['tools', 'skills'])
  })
})

describe('spawn', () => {
  it('被拒的没有 nodeId，其余都算已建', () => {
    expect(isSpawned({ state: 'rejected', code: 'depth-limit-reached', message: '太深' })).toBe(
      false,
    )
    expect(isSpawned({ state: 'spawned', nodeId: nodeId('a/b-1') })).toBe(true)
    expect(
      isSpawned({
        state: 'failed',
        nodeId: nodeId('a/b-1'),
        code: 'output-missing',
        message: '缺',
      }),
    ).toBe(true)
  })

  it('单父子数上限是 8', () => {
    expect(MAX_CHILDREN).toBe(8)
  })
})
