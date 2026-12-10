import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { NodeId, RunId } from '@wh/contracts'
import { compileFile, graphPath } from '@wh/graph'
import {
  Cas,
  appendBoard,
  casRoot,
  manifestHash,
  nodeDir,
  outDir,
  planPack,
  writePack,
} from '@wh/runs'
import { checkFixtures, fixtureDir, recordFixtures } from '../src/fixtures.ts'

let root = ''
let graphs = ''
let data = ''

const GRAPH = (version: number, extra = ''): string => `
id: demo
version: ${version}
schemaVersion: 1
title: 演示
trigger:
  kind: manual
concurrency:
  maxConcurrentSessions: 1
  sharedLevel: serial
onFailure: abort
inputs:
  - name: note
    required: false
budget:
  tokens: 1000
  wallMs: 1000
  diskBytes: 100000
nodes:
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
${extra}`

const RUN = 'run-1' as RunId

/** 造一场跑完的 run：CAS 里放输入与 summary，节点目录放 pack.json，board 放事件。 */
async function fakeRun(nodeText: string, summary = '结论：完成'): Promise<void> {
  const file = graphPath(graphs, 'demo', 1)
  await writeFile(file, nodeText, 'utf8')
  const graph = await compileFile(file, graphs)
  const node = graph.nodes[0]!
  const cas = new Cas(casRoot(data))
  const note = await cas.put(Buffer.from('输入正文', 'utf8'))
  const pack = await planPack({
    node,
    depth: 0,
    resolve: async () => note,
    now: 1,
  })
  const dir = nodeDir(data, RUN, node.id)
  await mkdir(outDir(data, RUN, node.id), { recursive: true })
  await writePack(dir, pack)
  const bytes = Buffer.from(summary, 'utf8')
  await writeFile(join(outDir(data, RUN, node.id), 'summary.md'), bytes)
  const committed = await cas.put(bytes)

  await appendBoard(data, RUN, {
    kind: 'run-start',
    graph: { id: 'demo' as never, version: 1 },
    title: '演示',
  })
  await appendBoard(data, RUN, {
    kind: 'pack-frozen',
    node: node.id,
    manifestSha: pack.manifestSha,
    detail: '',
  })
  await appendBoard(data, RUN, {
    kind: 'node-done',
    node: node.id,
    outputs: [
      {
        path: 'summary.md',
        mediaType: 'text/markdown',
        sha256: committed.sha256,
        size: bytes.length,
      },
    ],
  })
  expect(manifestHash(pack.entries)).toBe(pack.manifestSha)
}

function cli(...args: string[]) {
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'packages/kernel/src/cli.ts', 'fixtures', ...args],
    { cwd: process.cwd(), env: { ...process.env, WH_GRAPHS: graphs }, encoding: 'utf8' },
  )
  return { code: result.status, out: `${result.stdout}${result.stderr}` }
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'wh-fixtures-'))
  graphs = join(root, 'graphs')
  data = join(root, 'data')
  await mkdir(join(graphs, 'demo'), { recursive: true })
  await mkdir(data, { recursive: true })
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('fixtures record', () => {
  it('录下输入、pack、summary 与登记表', async () => {
    await rm(join(graphs, 'demo', 'fixtures'), { recursive: true, force: true })
    await fakeRun(GRAPH(1), '结论：完成，附注')

    const results = await recordFixtures({
      dataRoot: data,
      graphsRoot: graphs,
      runId: RUN,
      nodes: ['root' as NodeId],
      mustContain: ['结论'],
    })
    expect(results).toHaveLength(1)

    const dir = fixtureDir(graphs, 'demo', 'root' as NodeId)
    expect(await readFile(join(dir, 'inbox', 'note.md'), 'utf8')).toBe('输入正文')
    expect(await readFile(join(dir, 'summary.md'), 'utf8')).toContain('附注')
    const fixture = await readFile(join(dir, 'fixture.yaml'), 'utf8')
    expect(fixture).toContain('node: root')
    expect(fixture).toContain('must_contain')
    expect(fixture).toContain('name: note')
  })

  it('已有 fixture 要 --force', async () => {
    await expect(
      recordFixtures({ dataRoot: data, graphsRoot: graphs, runId: RUN, nodes: ['root' as NodeId] }),
    ).rejects.toThrow('--force')
    await expect(
      recordFixtures({
        dataRoot: data,
        graphsRoot: graphs,
        runId: RUN,
        nodes: ['root' as NodeId],
        force: true,
      }),
    ).resolves.toHaveLength(1)
  })

  it('关键词不在 summary 里就拒录', async () => {
    await expect(
      recordFixtures({
        dataRoot: data,
        graphsRoot: graphs,
        runId: RUN,
        nodes: ['root' as NodeId],
        mustContain: ['不存在的词'],
        force: true,
      }),
    ).rejects.toThrow('不存在的词')
  })

  it('没跑完的节点拒录', async () => {
    await fakeRun(
      GRAPH(1).replace('        mediaType: text/markdown\n', '        mediaType: text/markdown\n'),
      'x',
    )
    await expect(
      recordFixtures({
        dataRoot: data,
        graphsRoot: graphs,
        runId: RUN,
        nodes: ['nope' as NodeId],
        force: true,
      }),
    ).rejects.toThrow('图上没有节点')
  })

  it('动态节点拒录', async () => {
    await fakeRun(GRAPH(1), 'x')
    // 运行期 spawn 出来的子节点只在 board 里有，graph 文件永远写不出 `/`。
    await appendBoard(data, RUN, {
      kind: 'node-done',
      node: 'root/child' as NodeId,
      outputs: [],
    })
    await expect(
      recordFixtures({
        dataRoot: data,
        graphsRoot: graphs,
        runId: RUN,
        nodes: ['root/child' as NodeId],
        force: true,
      }),
    ).rejects.toThrow('动态节点')
  })

  it('CLI 能录', async () => {
    await fakeRun(GRAPH(1), '结论：完成')
    const run = cli('record', RUN, '--node', 'root', '--force', '--data', data)
    expect(run.code, run.out).toBe(0)
    expect(run.out).toContain('录下 root')
  })
})

describe('fixtures check', () => {
  it('录完就干净', async () => {
    await fakeRun(GRAPH(1), '结论：完成')
    await recordFixtures({
      dataRoot: data,
      graphsRoot: graphs,
      runId: RUN,
      nodes: ['root' as NodeId],
      force: true,
    })
    const result = await checkFixtures(graphs)
    expect(result.findings).toEqual([])
    expect(result.checked).toBe(1)
  })

  it('字节被改报 fixture-bad', async () => {
    await writeFile(join(fixtureDir(graphs, 'demo', 'root' as NodeId), 'inbox', 'note.md'), '改过')
    const result = await checkFixtures(graphs)
    const hit = result.findings.find((f) => f.code === 'fixture-bad')
    expect(hit?.level).toBe('error')
    expect(hit?.message).toContain('对不上')
  })

  it('多出未登记文件报 fixture-bad', async () => {
    const dir = fixtureDir(graphs, 'demo', 'root' as NodeId)
    await writeFile(join(dir, 'inbox', 'extra.md'), '多')
    const result = await checkFixtures(graphs)
    expect(result.findings.some((f) => f.message.includes('没登记'))).toBe(true)
    await rm(join(dir, 'inbox', 'extra.md'))
  })

  it('输入边变了报 fixture-stale', async () => {
    const v2 = `${GRAPH(2).replace('as: note.md', 'as: other.md')}`
    const staled = v2.replace(/nodes:\n[\s\S]*$/, `${v2.slice(v2.indexOf('nodes:'))}`)
    await writeFile(graphPath(graphs, 'demo', 2), staled, 'utf8')
    await writeFile(
      graphPath(graphs, 'demo', 2).replace('v2.yaml', 'v2.migration.yaml'),
      'from: 1\nto: 2\nchanges:\n  - path: nodes[0].inputs[0].as\n    kind: edge\n    reason: 改名\n',
      'utf8',
    )
    const result = await checkFixtures(graphs, ['demo@2'])
    const hit = result.findings.find((f) => f.code === 'fixture-stale')
    expect(hit?.level).toBe('warn')
    expect(hit?.message).toContain('输入边变了')
  })

  it('节点没了报 fixture-orphan', async () => {
    await fakeRun(GRAPH(1), '结论：完成')
    const v3 = GRAPH(3).replace('id: root', 'id: other').replace('as: note.md', 'as: other.md')
    await writeFile(graphPath(graphs, 'demo', 3), v3, 'utf8')
    await writeFile(
      graphPath(graphs, 'demo', 3).replace('v3.yaml', 'v3.migration.yaml'),
      'from: 2\nto: 3\nchanges:\n  - path: nodes[0]\n    kind: node-remove\n    reason: 换名\n  - path: nodes[0].id\n    kind: node-add\n    reason: 换名\n',
      'utf8',
    )
    const result = await checkFixtures(graphs, ['demo@3'])
    expect(result.findings).toContainEqual(
      expect.objectContaining({ code: 'fixture-orphan', level: 'warn' }),
    )
  })

  it('缺 summary 报 fixture-bad', async () => {
    await rm(join(fixtureDir(graphs, 'demo', 'root' as NodeId), 'summary.md'))
    const result = await checkFixtures(graphs, ['demo@1'])
    expect(result.findings).toContainEqual(
      expect.objectContaining({ code: 'fixture-bad', message: 'summary.md 不在' }),
    )
  })

  it('must_contain 不满足报错', async () => {
    await fakeRun(GRAPH(1), '结论：完成')
    await recordFixtures({
      dataRoot: data,
      graphsRoot: graphs,
      runId: RUN,
      nodes: ['root' as NodeId],
      mustContain: ['结论'],
      force: true,
    })
    const file = join(fixtureDir(graphs, 'demo', 'root' as NodeId), 'summary.md')
    await writeFile(file, '换了内容')
    const result = await checkFixtures(graphs, ['demo@1'])
    expect(result.findings).toContainEqual(
      expect.objectContaining({ code: 'fixture-must-contain', level: 'error' }),
    )
  })

  it('CLI 有 error 就退出码 1，--json 可读', async () => {
    const run = cli('check', 'demo@1', '--json')
    expect(run.code).toBe(1)
    const parsed = JSON.parse(
      run.out.slice(run.out.indexOf('{'), run.out.lastIndexOf('}') + 1),
    ) as {
      findings: { code: string }[]
    }
    expect(parsed.findings.some((f) => f.code === 'fixture-must-contain')).toBe(true)
  })

  it('没有 fixture 的图不报', async () => {
    await mkdir(join(graphs, 'empty'), { recursive: true })
    await writeFile(
      graphPath(graphs, 'empty', 1),
      GRAPH(1).replace('id: demo', 'id: empty'),
      'utf8',
    )
    const result = await checkFixtures(graphs, ['empty'])
    expect(result.checked).toBe(0)
    expect(result.findings).toEqual([])
  })
})
