import { describe, expect, it } from 'vitest'
import { nodeId, type NodeId, type SpawnRequest } from '@wh/contracts'
import type { BoardEvent } from '../src/board.ts'
import { SessionPool } from '../src/lease.ts'
import {
  DEFAULT_SPAWN_LIMITS,
  ReplayDivergedError,
  SpawnController,
  requestHash,
  type ArtifactRef,
  type SpawnHost,
  type SpawnLimits,
  type SpawnNode,
} from '../src/spawn.ts'

const id = (raw: string): NodeId => nodeId(raw)

const OUTPUT = [{ path: 'summary.md', mediaType: 'text/markdown' }] as const

function node(raw: string, depth: number, state: SpawnNode['state'] = 'pending'): SpawnNode {
  return {
    id: id(raw),
    name: raw,
    kind: 'agent',
    ...(depth === 0 ? {} : { parent: id('root'), spawnedBy: id('root') }),
    depth,
    state,
    outputs: OUTPUT,
  }
}

function request(over: Partial<SpawnRequest> = {}): SpawnRequest {
  return {
    name: 'verify',
    kind: 'agent',
    contract: { objective: '核对', format: 'markdown', boundaries: ['只读 inbox'] },
    ...over,
  }
}

interface Harness {
  readonly controller: SpawnController
  readonly events: BoardEvent[]
  readonly launched: { node: SpawnNode; request: SpawnRequest }[]
  readonly artifacts: Map<string, ArtifactRef>
  readonly graphInputs: Map<string, ArtifactRef>
}

function harness(
  options: {
    limits?: Partial<SpawnLimits>
    concurrency?: number
    replay?: readonly { spawner: NodeId; requestSha: string }[]
    seed?: readonly SpawnNode[]
  } = {},
): Harness {
  const events: BoardEvent[] = []
  const launched: { node: SpawnNode; request: SpawnRequest }[] = []
  const artifacts = new Map<string, ArtifactRef>()
  const graphInputs = new Map<string, ArtifactRef>()

  const host: SpawnHost = {
    board: async (event) => {
      events.push(event)
    },
    launch: async (node, req) => {
      launched.push({ node, request: req })
    },
    nodeArtifact: (node, path) => artifacts.get(`${node}/${path}`),
    graphInput: (name) => graphInputs.get(name),
  }

  const controller = new SpawnController(
    host,
    new SessionPool(options.concurrency ?? 2),
    { ...DEFAULT_SPAWN_LIMITS, ...options.limits },
    options.replay,
  )
  controller.seed(options.seed ?? [node('root', 0), node('web', 1)])
  return { controller, events, launched, artifacts, graphInputs }
}

const kinds = (events: readonly BoardEvent[]): string[] => events.map((e) => e.kind)

/** 让 launch 的异步链跑完：spawn 里有多层 await，单次 microtask 不够。 */
const flush = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

describe('spawn 基本形态', () => {
  it('默认等到终态，摘要原样返回', async () => {
    const h = harness()
    const pending = h.controller.spawn(id('web'), request())
    await flush()
    await h.controller.settle(id('web/verify-1'), { state: 'succeeded', summary: '好了' })
    expect(await pending).toEqual({
      state: 'succeeded',
      nodeId: id('web/verify-1'),
      summary: '好了',
    })
  })

  it('等待中拿到的是终态结果，id 自增不复用', async () => {
    const h = harness()
    const first = h.controller.spawn(id('web'), request())
    const second = h.controller.spawn(id('web'), request({ name: 'other' }))

    // launch 是异步的，等它在事件循环里排上
    await flush()
    expect(h.launched.map((l) => l.node.id)).toEqual([id('web/verify-1'), id('web/other-2')])

    await h.controller.settle(id('web/verify-1'), { state: 'succeeded', summary: '好了' })
    await h.controller.settle(id('web/other-2'), {
      state: 'failed',
      code: 'output-missing',
      message: '缺 summary.md',
    })

    expect(await first).toEqual({
      state: 'succeeded',
      nodeId: id('web/verify-1'),
      summary: '好了',
    })
    expect(await second).toEqual({
      state: 'failed',
      nodeId: id('web/other-2'),
      code: 'output-missing',
      message: '缺 summary.md',
    })
  })

  it('await:false 立刻返回 spawned，不等终态', async () => {
    const h = harness()
    const result = await h.controller.spawn(id('web'), request({ await: false }))
    expect(result).toEqual({ state: 'spawned', nodeId: id('web/verify-1') })
    expect(h.controller.node(id('web/verify-1'))?.state).toBe('pending')
  })

  it('先写 node-requested 再写 node-spawned，带得到哈希', async () => {
    const h = harness()
    await h.controller.spawn(id('web'), request({ await: false }))
    expect(kinds(h.events)).toEqual(['node-requested', 'node-spawned'])
    const requested = h.events[0]!
    expect(requested.kind === 'node-requested' && requested.requestSha).toBe(
      requestHash(request({ await: false })),
    )
  })
})

describe('面子上先拦：契约与产出', () => {
  it('名字非 slug', async () => {
    const h = harness()
    expect(await h.controller.spawn(id('web'), request({ name: 'Bad Name' }))).toMatchObject({
      state: 'rejected',
      code: 'bad-name',
    })
  })

  it('契约缺段', async () => {
    const h = harness()
    expect(
      await h.controller.spawn(
        id('web'),
        request({ contract: { objective: ' ', format: 'md', boundaries: ['x'] } }),
      ),
    ).toMatchObject({ code: 'bad-contract' })
    expect(
      await h.controller.spawn(
        id('web'),
        request({ contract: { objective: 'x', format: 'md', boundaries: [] } }),
      ),
    ).toMatchObject({ code: 'bad-contract' })
  })

  it('产出不含 summary.md', async () => {
    const h = harness()
    expect(
      await h.controller.spawn(
        id('web'),
        request({ outputs: [{ path: 'other.md', mediaType: 'text/markdown' }] }),
      ),
    ).toMatchObject({ code: 'missing-summary-output' })
  })

  it('tool 节点必须给 tool', async () => {
    const h = harness()
    expect(await h.controller.spawn(id('web'), request({ kind: 'tool' }))).toMatchObject({
      code: 'bad-tool',
    })
  })

  it('拒绝时没有 nodeId，也不发事件', async () => {
    const h = harness()
    const result = await h.controller.spawn(id('web'), request({ name: 'X' }))
    expect(result).not.toHaveProperty('nodeId')
    expect(h.events).toEqual([])
    expect(h.launched).toEqual([])
  })
})

describe('闸门都是返回值', () => {
  it('深度到 4', async () => {
    const h = harness({ seed: [node('deep', 4, 'running')] })
    expect(await h.controller.spawn(id('deep'), request())).toMatchObject({
      code: 'depth-limit-reached',
    })
  })

  it('单父 8 个孩子', async () => {
    const children = Array.from({ length: 8 }, (_, i) => ({
      ...node(`root/k-${i + 1}`, 1, 'succeeded'),
      spawnedBy: id('root'),
    }))
    const h = harness({ seed: [node('root', 0), ...children] })
    expect(await h.controller.spawn(id('root'), request())).toMatchObject({
      code: 'children-limit-reached',
    })
  })

  it('可开的子节点数随深度收窄：depth 1 只给 4 个', async () => {
    const children = Array.from({ length: 4 }, (_, i) => ({
      ...node(`web/k-${i + 1}`, 2, 'succeeded'),
      spawnedBy: id('web'),
    }))
    const h = harness({ seed: [node('root', 0), node('web', 1), ...children] })
    expect(await h.controller.spawn(id('web'), request())).toMatchObject({
      code: 'children-limit-reached',
      message: expect.stringContaining('最多 4 个'),
    })
  })

  it('depth 2 只给 2 个', async () => {
    const children = Array.from({ length: 2 }, (_, i) => ({
      ...node(`web/a-1/k-${i + 1}`, 3, 'succeeded'),
      spawnedBy: id('web/a-1'),
    }))
    const h = harness({ seed: [node('root', 0), node('web', 1), node('web/a-1', 2), ...children] })
    expect(await h.controller.spawn(id('web/a-1'), request())).toMatchObject({
      code: 'children-limit-reached',
      message: expect.stringContaining('最多 2 个'),
    })
  })

  it('全 run 节点数', async () => {
    const h = harness({ limits: { maxNodes: 2 } })
    expect(await h.controller.spawn(id('web'), request())).toMatchObject({
      code: 'node-limit-reached',
    })
  })

  it('全 run 会话数只算 agent', async () => {
    const h = harness({ limits: { maxSessions: 1 } })
    expect(await h.controller.spawn(id('web'), request({ await: false }))).toMatchObject({
      state: 'spawned',
    })
    expect(await h.controller.spawn(id('web'), request({ name: 'b' }))).toMatchObject({
      code: 'session-limit-reached',
    })
    expect(
      await h.controller.spawn(
        id('web'),
        request({ name: 't', kind: 'tool', tool: 'x', await: false }),
      ),
    ).toMatchObject({ state: 'spawned' })
  })
})

describe('输入必须真实存在', () => {
  it('needs 指向不存在的节点', async () => {
    const h = harness()
    expect(await h.controller.spawn(id('web'), request({ needs: [id('ghost')] }))).toMatchObject({
      code: 'unknown-need',
    })
  })

  it('来源节点不存在 / 路径没声明', async () => {
    const h = harness()
    expect(
      await h.controller.spawn(
        id('web'),
        request({ inputs: [{ from: { kind: 'node', node: id('ghost'), path: 'summary.md' } }] }),
      ),
    ).toMatchObject({ code: 'unknown-input' })
    expect(
      await h.controller.spawn(
        id('web'),
        request({ inputs: [{ from: { kind: 'node', node: id('root'), path: 'nope.md' } }] }),
      ),
    ).toMatchObject({ code: 'unknown-input' })
  })

  it('来源没终结就取产物：input-missing，并提示写 needs', async () => {
    const h = harness()
    const result = await h.controller.spawn(
      id('web'),
      request({ inputs: [{ from: { kind: 'node', node: id('root'), path: 'summary.md' } }] }),
    )
    expect(result).toMatchObject({ code: 'input-missing' })
    expect(result.state === 'rejected' && result.message).toContain('needs')
  })

  it('来源失败拿不到产物', async () => {
    const h = harness({ seed: [node('root', 0), node('web', 1), node('bad', 1, 'failed')] })
    expect(
      await h.controller.spawn(
        id('web'),
        request({ inputs: [{ from: { kind: 'node', node: id('bad'), path: 'summary.md' } }] }),
      ),
    ).toMatchObject({ code: 'input-missing' })
  })

  it('非必需输入缺了也放行', async () => {
    const h = harness()
    expect(
      await h.controller.spawn(
        id('web'),
        request({
          inputs: [{ from: { kind: 'graph', name: 'topic' }, required: false }],
          await: false,
        }),
      ),
    ).toMatchObject({ state: 'spawned' })
  })

  it('包超 24 个文件', async () => {
    const h = harness()
    const files = Array.from({ length: 25 }, (_, i) => ({
      from: { kind: 'graph' as const, name: `f${i}` },
    }))
    for (let i = 0; i < 25; i += 1) h.graphInputs.set(`f${i}`, { sha256: 'b'.repeat(64), bytes: 1 })
    expect(await h.controller.spawn(id('web'), request({ inputs: files }))).toMatchObject({
      code: 'pack-overflow',
    })
  })

  it('落点重名 / 越界', async () => {
    const h = harness()
    h.graphInputs.set('a', { sha256: 'c'.repeat(64), bytes: 1 })
    expect(
      await h.controller.spawn(
        id('web'),
        request({
          inputs: [
            { from: { kind: 'graph', name: 'a' }, as: 'x.md' },
            { from: { kind: 'graph', name: 'a' }, as: 'x.md' },
          ],
        }),
      ),
    ).toMatchObject({ code: 'alias-collision' })
    expect(
      await h.controller.spawn(
        id('web'),
        request({ inputs: [{ from: { kind: 'graph', name: 'a' }, as: '../x.md' }] }),
      ),
    ).toMatchObject({ code: 'bad-alias' })
  })
})

describe('会话租约', () => {
  it('池满时排队，落定后放行下一个', async () => {
    const h = harness({ concurrency: 1 })
    void h.controller.spawn(id('web'), request({ await: false }))
    const queued = h.controller.spawn(id('web'), request({ name: 'b', await: false }))

    await flush()
    expect(h.launched).toHaveLength(1)
    expect(h.controller.pool.waiting).toBe(1)

    await h.controller.settle(id('web/verify-1'), { state: 'succeeded', summary: '好' })
    expect(await queued).toEqual({ state: 'spawned', nodeId: id('web/b-2') })
  })

  it('tool 节点不占会话池', async () => {
    const h = harness({ concurrency: 1 })
    await h.controller.spawn(id('web'), request({ await: false }))
    expect(
      await h.controller.spawn(
        id('web'),
        request({ name: 't', kind: 'tool', tool: 'x', await: false }),
      ),
    ).toMatchObject({ state: 'spawned' })
    expect(h.controller.pool.active).toBe(1)
  })
})

describe('回放对账', () => {
  it('记录的入参哈希对不上就抛 replay-diverged', async () => {
    const recorded = [{ spawner: id('web'), requestSha: requestHash(request({ await: false })) }]
    const h = harness({ replay: recorded })
    await expect(h.controller.spawn(id('web'), request({ await: false }))).resolves.toMatchObject({
      state: 'spawned',
    })
    await expect(
      h.controller.spawn(
        id('web'),
        request({ contract: { ...request().contract, objective: '改' } }),
      ),
    ).rejects.toBeInstanceOf(ReplayDivergedError)
  })
})
