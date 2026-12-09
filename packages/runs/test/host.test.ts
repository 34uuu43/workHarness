import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { nodeId, runId, type Node, type NodeId, type SpawnRequest } from '@wh/contracts'
import { readBoard } from '../src/board.ts'
import type { CommittedOutput } from '../src/commit.ts'
import { createSpawnRuntime, ledgerResolver, replayFromBoard } from '../src/host.ts'
import { ReplayDivergedError } from '../src/spawn.ts'

const id = (raw: string): NodeId => nodeId(raw)
const rid = runId('r1')
const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

const workspace = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'wh-host-'))
  roots.push(root)
  return root
}

const OUTPUT = [{ path: 'summary.md', mediaType: 'text/markdown' }] as const

const staticNode = (raw: string, parent?: string): Node => ({
  id: id(raw),
  kind: 'agent',
  ...(parent === undefined ? {} : { parent: id(parent) }),
  contract: { objective: '核对', format: 'markdown', boundaries: ['只读 inbox'] },
  outputs: OUTPUT,
  executor: 'stub',
})

const request = (over: Partial<SpawnRequest> = {}): SpawnRequest => ({
  name: 'verify',
  kind: 'agent',
  contract: { objective: '核对', format: 'markdown', boundaries: ['只读 inbox'] },
  await: false,
  ...over,
})

const committed = (path: string, sha256: string, size: number): CommittedOutput => ({
  path,
  mediaType: 'text/markdown',
  sha256,
  size,
})

function runtime(dataRoot: string) {
  return createSpawnRuntime({ dataRoot, runId: rid, launch: async () => {} })
}

describe('seedGraph', () => {
  it('从图定义推深度与 spawnedBy，状态是 pending', async () => {
    const dataRoot = await workspace()
    const rt = runtime(dataRoot)
    rt.seedGraph([staticNode('root'), staticNode('web', 'root'), staticNode('web-lint', 'web')])

    expect(rt.controller.node(id('root'))).toMatchObject({ depth: 0, state: 'pending' })
    expect(rt.controller.node(id('web'))).toMatchObject({
      depth: 1,
      spawnedBy: id('root'),
      state: 'pending',
    })
    expect(rt.controller.node(id('web-lint'))).toMatchObject({ depth: 2, spawnedBy: id('web') })
  })

  it('静态节点已有的终态能带回来', async () => {
    const dataRoot = await workspace()
    const rt = runtime(dataRoot)
    rt.seedGraph([staticNode('root')], () => 'succeeded')
    expect(rt.controller.node(id('root'))?.state).toBe('succeeded')
  })
})

describe('board 落盘与产物账', () => {
  it('spawn 先落 node-requested/node-spawned，成功后子节点能读产物', async () => {
    const dataRoot = await workspace()
    const launched: string[] = []
    const rt = createSpawnRuntime({
      dataRoot,
      runId: rid,
      launch: async (node) => {
        launched.push(node.id)
        await rt.succeed(node.id, 'ok', [committed('summary.md', 'a'.repeat(64), 1)])
      },
    })
    rt.seedGraph([staticNode('root')])

    const result = await rt.controller.spawn(id('root'), request({ await: true }))
    if (result.state !== 'succeeded') throw new Error(`没成功：${JSON.stringify(result)}`)
    expect(result.summary).toBe('ok')
    expect(launched).toHaveLength(1)
    expect(rt.ledger.artifact(result.nodeId, 'summary.md')).toEqual({
      sha256: 'a'.repeat(64),
      bytes: 1,
    })

    const child = await rt.controller.spawn(
      id('root'),
      request({
        name: 'next',
        await: true,
        inputs: [{ from: { kind: 'node', node: result.nodeId, path: 'summary.md' } }],
      }),
    )
    expect(child).toMatchObject({ state: 'succeeded' })
    const resolver = ledgerResolver(rt.ledger)
    expect(await resolver({ kind: 'node', node: result.nodeId, path: 'summary.md' })).toEqual({
      sha256: 'a'.repeat(64),
      size: 1,
      relPath: `cas/aa/${'a'.repeat(64)}`,
    })

    const lines = await readBoard(dataRoot, rid)
    expect(lines.map((line) => line.event.kind)).toEqual([
      'node-requested',
      'node-spawned',
      'node-done',
      'node-requested',
      'node-spawned',
      'node-done',
    ])
  })

  it('未成功的节点拿不到产物', async () => {
    const dataRoot = await workspace()
    const rt = createSpawnRuntime({
      dataRoot,
      runId: rid,
      launch: async (node) => {
        await rt.fail(node.id, { state: 'failed', code: 'boom', message: '炸了' })
      },
    })
    rt.seedGraph([staticNode('root'), staticNode('web', 'root')])

    const first = await rt.controller.spawn(id('root'), request({ await: true }))
    expect(first).toMatchObject({ state: 'failed' })
    if (first.state !== 'failed') throw new Error('应当失败')
    const child = await rt.controller.spawn(
      id('root'),
      request({
        name: 'next',
        await: true,
        inputs: [{ from: { kind: 'node', node: first.nodeId, path: 'summary.md' } }],
      }),
    )
    expect(child).toMatchObject({ state: 'rejected', code: 'input-missing' })
    expect((await readBoard(dataRoot, rid)).map((l) => l.event.kind)).toContain('node-failed')
  })
})

describe('图入参', () => {
  it('登记后能被引用，没登记报 input-missing', async () => {
    const dataRoot = await workspace()
    const rt = createSpawnRuntime({ dataRoot, runId: rid, launch: async () => {} })
    rt.seedGraph([staticNode('root')])

    const missing = await rt.controller.spawn(
      id('root'),
      request({ inputs: [{ from: { kind: 'graph', name: 'brief' } }] }),
    )
    expect(missing).toMatchObject({ code: 'input-missing' })

    rt.graphInput('brief', { sha256: 'b'.repeat(64), bytes: 7 })
    const ok = await rt.controller.spawn(
      id('root'),
      request({ inputs: [{ from: { kind: 'graph', name: 'brief' } }] }),
    )
    expect(ok).toMatchObject({ state: 'spawned' })
  })
})

describe('回放', () => {
  it('同一请求重跑对得上，改一个字就分叉', async () => {
    const dataRoot = await workspace()
    const first = createSpawnRuntime({ dataRoot, runId: rid, launch: async () => {} })
    first.seedGraph([staticNode('root')])
    await first.controller.spawn(id('root'), request({ name: 'a' }))
    await first.controller.spawn(id('root'), request({ name: 'b' }))

    const replay = await replayFromBoard(dataRoot, rid)
    expect(replay).toHaveLength(2)

    const second = createSpawnRuntime({ dataRoot, runId: rid, launch: async () => {}, replay })
    second.seedGraph([staticNode('root')])
    await expect(
      second.controller.spawn(id('root'), request({ name: 'a' })),
    ).resolves.toMatchObject({
      state: 'spawned',
    })
    await expect(
      second.controller.spawn(id('root'), request({ name: 'b' })),
    ).resolves.toMatchObject({
      state: 'spawned',
    })

    const third = createSpawnRuntime({ dataRoot, runId: rid, launch: async () => {}, replay })
    third.seedGraph([staticNode('root')])
    await expect(
      third.controller.spawn(
        id('root'),
        request({ name: 'a', contract: { objective: '改过', format: 'md', boundaries: ['x'] } }),
      ),
    ).rejects.toBeInstanceOf(ReplayDivergedError)
  })
})

describe('产物账', () => {
  it('重跑同一节点整组覆盖', async () => {
    const dataRoot = await workspace()
    const rt = createSpawnRuntime({ dataRoot, runId: rid, launch: async () => {} })
    rt.seedGraph([staticNode('root')])
    rt.ledger.record(id('root'), [
      committed('summary.md', '1'.repeat(64), 1),
      committed('a.md', '2'.repeat(64), 2),
    ])
    rt.ledger.record(id('root'), [committed('summary.md', '3'.repeat(64), 3)])
    expect(rt.ledger.artifact(id('root'), 'a.md')).toBeUndefined()
    expect(rt.ledger.artifact(id('root'), 'summary.md')?.sha256).toBe('3'.repeat(64))
  })
})

describe('board 文件', () => {
  it('追加是真写文件，不只是内存数组', async () => {
    const dataRoot = await workspace()
    const rt = createSpawnRuntime({ dataRoot, runId: rid, launch: async () => {} })
    rt.seedGraph([staticNode('root')])
    await rt.controller.spawn(id('root'), request())
    const text = await readFile(join(dataRoot, 'runs', rid, 'board.jsonl'), 'utf8')
    expect(text.trim().split('\n')).toHaveLength(2)
  })
})
