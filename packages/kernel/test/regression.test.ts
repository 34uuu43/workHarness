import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Executor, NodeId, RunId, RunEvent, RunCtx, RunRequest } from '@wh/contracts'
import { graphPath } from '@wh/graph'
import { fixtureDir } from '../src/fixtures.ts'
import { recordFixtures } from '../src/fixtures.ts'
import { regression } from '../src/regression.ts'
import { GRAPH, fakeRun } from './graph-run.ts'

let root = ''
let graphs = ''
let data = ''
const RUN = 'run-r' as RunId

/** 按节点写产物；`extra` 是真在 out/ 里多写一份。 */
function stub(
  handler: (id: string, out: string) => Promise<void> = async () => {},
  extra: readonly string[] = [],
): Executor {
  return {
    kind: 'stub',
    capabilities: () => [],
    async cancel() {},
    async *run(req: RunRequest, _ctx: RunCtx): AsyncIterable<RunEvent> {
      const out = join(req.paths.work, '..', 'out')
      await mkdir(out, { recursive: true })
      await handler(req.nodeId as string, out)
      for (const name of extra) await writeFile(join(out, name), '多', 'utf8')
      yield { kind: 'done', stopReason: 'completed' }
    },
  }
}

const writes = (text: string) => async (_id: string, out: string) =>
  writeFile(join(out, 'summary.md'), text, 'utf8')

/** 录一份干净的 fixture；带录制时的模型，溯源用。 */
async function record(summary = '结论：完成', mustContain?: string[]): Promise<void> {
  await fakeRun(graphs, data, RUN, 'demo', GRAPH('demo', 1), summary, 'deep/m')
  await recordFixtures({
    dataRoot: data,
    graphsRoot: graphs,
    runId: RUN,
    nodes: ['root' as NodeId],
    ...(mustContain === undefined ? {} : { mustContain }),
    force: true,
  })
}

const TABLE = new Map([['deep', { baseURL: 'http://127.0.0.1:1/v1', models: ['m'] }]])

const run = (extra: Parameters<typeof stub>[1] = [], handler?: Parameters<typeof stub>[0]) =>
  regression({
    dataRoot: data,
    graphsRoot: graphs,
    ref: 'demo@1',
    override: 'deep/m',
    table: TABLE,
    executor: () => stub(handler, extra),
  })

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'wh-regression-'))
  graphs = join(root, 'graphs')
  data = join(root, 'data')
  await mkdir(join(graphs, 'demo'), { recursive: true })
  await mkdir(data, { recursive: true })
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('regression', () => {
  it('契约满足就是 pass', async () => {
    await record()
    const report = await run([], writes('结论：完成'))
    expect(report.ok).toBe(true)
    expect(report.nodes).toMatchObject([{ node: 'root', verdict: 'pass' }])
  })

  it('多写文件是 drift，不再 pass', async () => {
    await record()
    const report = await run(['extra.md'], writes('结论：完成'))
    expect(report.ok).toBe(false)
    expect(report.nodes[0]?.verdict).toBe('drift')
    expect(report.nodes[0]?.reason).toContain('extra.md')
  })

  it('没写 summary 是 fail', async () => {
    await record()
    const report = await run([])
    expect(report.nodes[0]?.verdict).toBe('fail')
    expect(report.ok).toBe(false)
  })

  it('关键词少了是 fail', async () => {
    await record('结论：完成', ['结论'])
    const report = await run([], writes('换了内容'))
    expect(report.nodes[0]?.verdict).toBe('fail')
    expect(report.nodes[0]?.reason).toContain('结论')
  })

  it('fixture 记下录制时的模型，换了绑定只提示不拦', async () => {
    await record()
    const file = join(fixtureDir(graphs, 'demo', 'root' as NodeId), 'fixture.yaml')
    expect(await readFile(file, 'utf8')).toMatch(/model: deep\/m/)
    // 模拟 fixture 是别的模型录的
    await writeFile(
      file,
      (await readFile(file, 'utf8')).replace('model: deep/m', 'model: other/x'),
      'utf8',
    )

    const report = await run([], writes('结论：完成'))
    expect(report.ok).toBe(true)
    expect(report.notes.map((note) => note.code)).toContain('fixture-model-drift')
    expect(report.notes.find((note) => note.code === 'fixture-model-drift')?.reason).toContain(
      'other/x',
    )
  })

  it('--require-all 缺 fixture 直接失败', async () => {
    await record()
    const v2 = GRAPH('demo', 2, '', '').replace(/nodes:\n[\s\S]*$/, '').concat(`nodes:
  - id: root
    kind: agent
    executor: opencode-acp
    inputs:
      - from:
          kind: graph
          name: note
        as: note.md
    outputs:
      - path: summary.md
        mediaType: text/markdown
    contract:
      objective: 写
      format: markdown
      boundaries: [别编]
  - id: b
    kind: agent
    executor: opencode-acp
    outputs:
      - path: summary.md
        mediaType: text/markdown
    contract:
      objective: 写
      format: markdown
      boundaries: [别编]
`)
    await writeFile(graphPath(graphs, 'demo', 2), v2, 'utf8')
    await writeFile(
      graphPath(graphs, 'demo', 2).replace('v2.yaml', 'v2.migration.yaml'),
      'from: 1\nto: 2\nchanges:\n  - path: nodes[1].id\n    kind: node-add\n    reason: 新增\n',
      'utf8',
    )

    const report = await regression({
      dataRoot: data,
      graphsRoot: graphs,
      ref: 'demo@2',
      override: 'deep/m',
      table: TABLE,
      requireAll: true,
      executor: () => stub(async (_id, out) => writeFile(join(out, 'summary.md'), 'x')),
    })
    expect(report.nodes).toContainEqual(expect.objectContaining({ node: 'b', verdict: 'fail' }))
  })

  it('节点没了，fixture 记 fixture-orphan 提示', async () => {
    await record()
    const file = graphPath(graphs, 'demo', 1)
    const text = await readFile(file, 'utf8')
    await writeFile(file, text.replace('id: root', 'id: other'), 'utf8')
    const report = await run([], writes('结论：完成'))
    expect(report.nodes).toEqual([])
    expect(report.notes).toContainEqual(
      expect.objectContaining({ code: 'fixture-orphan', node: 'root' }),
    )
    expect(report.notes).toContainEqual(
      expect.objectContaining({ code: 'fixture-missing', node: 'other' }),
    )
  })

  it('闸门自动放行', async () => {
    await fakeRun(
      graphs,
      data,
      RUN,
      'demo',
      GRAPH('demo', 1, '', '    gate:\n      kind: human\n      summary: 看一眼\n'),
      '结论：完成',
    )
    await recordFixtures({
      dataRoot: data,
      graphsRoot: graphs,
      runId: RUN,
      nodes: ['root' as NodeId],
      force: true,
    })
    const report = await run([], writes('结论：完成'))
    expect(report.ok).toBe(true)
  })

  it('--jobs 夹住并发', async () => {
    await record()
    let active = 0
    let peak = 0
    const slow = async (_id: string, out: string) => {
      active += 1
      peak = Math.max(peak, active)
      await new Promise((resolve) => setTimeout(resolve, 60))
      await writeFile(join(out, 'summary.md'), '结论：完成', 'utf8')
      active -= 1
    }
    await regression({
      dataRoot: data,
      graphsRoot: graphs,
      ref: 'demo@1',
      override: 'deep/m',
      table: TABLE,
      jobs: 1,
      executor: () => stub(slow),
    })
    expect(peak).toBe(1)
  })

  it('fixture 目录还在', async () => {
    await record()
    expect(
      await readFile(join(fixtureDir(graphs, 'demo', 'root' as NodeId), 'fixture.yaml'), 'utf8'),
    ).toContain('node: root')
  })

  it('旧产物清单不参与判定：删掉的旧产物不算少', async () => {
    // 录制版声明 summary + notes 两份，v2 只留 summary；只写 summary 也是 pass。
    const two = GRAPH('demo', 1).replace(
      '    outputs:\n      - path: summary.md\n        mediaType: text/markdown\n',
      '    outputs:\n      - path: summary.md\n        mediaType: text/markdown\n      - path: notes.md\n        mediaType: text/markdown\n',
    )
    await fakeRun(graphs, data, RUN, 'demo', two, '结论：完成')
    await recordFixtures({
      dataRoot: data,
      graphsRoot: graphs,
      runId: RUN,
      nodes: ['root' as NodeId],
      force: true,
    })

    const one = GRAPH('demo', 2, '', '')
    await writeFile(graphPath(graphs, 'demo', 2), one, 'utf8')
    await writeFile(
      graphPath(graphs, 'demo', 2).replace('v2.yaml', 'v2.migration.yaml'),
      'from: 1\nto: 2\nchanges:\n  - path: nodes[0].outputs[1]\n    kind: output\n    reason: 合并\n',
      'utf8',
    )

    const report = await regression({
      dataRoot: data,
      graphsRoot: graphs,
      ref: 'demo@2',
      override: 'deep/m',
      table: TABLE,
      executor: () => stub(writes('结论：完成')),
    })
    expect(report.nodes[0]).toMatchObject({ verdict: 'pass' })
  })

  it('fixture 字节坏了记 fixture-bad 提示并跳过', async () => {
    await record()
    await writeFile(
      join(fixtureDir(graphs, 'demo', 'root' as NodeId), 'inbox', 'note.md'),
      '改过',
      'utf8',
    )
    const report = await run([], writes('结论：完成'))
    expect(report.nodes).toEqual([])
    expect(report.notes[0]).toMatchObject({ code: 'fixture-bad', node: 'root' })
  })

  it('超 token 预算记 drift', async () => {
    await record()
    const greedy: Executor = {
      kind: 'stub',
      capabilities: () => [],
      async cancel() {},
      async *run(req: RunRequest): AsyncIterable<RunEvent> {
        const out = join(req.paths.work, '..', 'out')
        await mkdir(out, { recursive: true })
        await writeFile(join(out, 'summary.md'), '结论：完成', 'utf8')
        yield { kind: 'usage', usage: { inputTokens: 900, outputTokens: 900, wallMs: 1 } }
        yield { kind: 'done', stopReason: 'completed' }
      },
    }
    const report = await regression({
      dataRoot: data,
      graphsRoot: graphs,
      ref: 'demo@1',
      override: 'deep/m',
      table: TABLE,
      executor: () => greedy,
    })
    expect(report.nodes[0]?.verdict).toBe('fail')
    expect(report.nodes[0]?.reason).toContain('budget-exceeded')
  })

  it('连接对不上就在建 run 目录之前拒，一次说清', async () => {
    await record()
    await expect(
      regression({
        dataRoot: data,
        graphsRoot: graphs,
        ref: 'demo@1',
        override: 'nope/m',
        table: TABLE,
        executor: () => stub(),
      }),
    ).rejects.toThrow('连接表里没有 nope')
  })

  it('模型按节点下发给执行器', async () => {
    await record()
    const seen: (string | undefined)[] = []
    await regression({
      dataRoot: data,
      graphsRoot: graphs,
      ref: 'demo@1',
      override: 'deep/m',
      table: TABLE,
      executor: () => ({
        kind: 'stub',
        capabilities: () => [],
        async cancel() {},
        async *run(req) {
          seen.push(req.model)
          const out = join(req.paths.work, '..', 'out')
          await mkdir(out, { recursive: true })
          await writeFile(join(out, 'summary.md'), 'x', 'utf8')
          yield { kind: 'done', stopReason: 'completed' }
        },
      }),
    })
    expect(seen).toEqual(['deep/m'])
  })
})
