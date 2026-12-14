import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { NodeId, RunId } from '@wh/contracts'
import { graphPath } from '@wh/graph'
import { appendBoard } from '@wh/runs'
import { checkFixtures, fixtureDir, recordFixtures } from '../src/fixtures.ts'
import { GRAPH, fakeRun } from './graph-run.ts'

let root = ''
let graphs = ''
let data = ''

const RUN = 'run-1' as RunId

const demo = (version: number, extra = ''): string => GRAPH('demo', version, extra)
const make = (nodeText: string, summary?: string): Promise<void> =>
  fakeRun(graphs, data, RUN, 'demo', nodeText, summary)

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
    await make(demo(1), '结论：完成，附注')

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
    await make(demo(1), 'x')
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

  it('种子目录 `_<id>` 的 fixture 跟着图目录走', async () => {
    const run = 'run-seed' as RunId
    await mkdir(join(graphs, '_seed'), { recursive: true })
    await fakeRun(graphs, data, run, 'seed', GRAPH('seed', 1), '结论：完成')
    await recordFixtures({
      dataRoot: data,
      graphsRoot: graphs,
      runId: run,
      nodes: ['root' as NodeId],
    })
    expect(
      await readFile(join(graphs, '_seed', 'fixtures', 'root', 'fixture.yaml'), 'utf8'),
    ).toContain('node: root')
    const result = await checkFixtures(graphs, ['seed'])
    expect(result.checked).toBe(1)
    expect(result.findings).toEqual([])
  })

  it('动态节点拒录', async () => {
    await make(demo(1), 'x')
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
    await make(demo(1), '结论：完成')
    const run = cli('record', RUN, '--node', 'root', '--force', '--data', data)
    expect(run.code, run.out).toBe(0)
    expect(run.out).toContain('录下 root')
  })
})

describe('fixtures check', () => {
  it('录完就干净', async () => {
    await make(demo(1), '结论：完成')
    await recordFixtures({
      dataRoot: data,
      graphsRoot: graphs,
      runId: RUN,
      nodes: ['root' as NodeId],
      force: true,
    })
    const result = await checkFixtures(graphs, ['demo'])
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
    const v2 = demo(2).replace('as: note.md', 'as: other.md')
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
    await make(demo(1), '结论：完成')
    const v3 = demo(3).replace('id: root', 'id: other').replace('as: note.md', 'as: other.md')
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
    await make(demo(1), '结论：完成')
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
    await writeFile(graphPath(graphs, 'empty', 1), demo(1).replace('id: demo', 'id: empty'), 'utf8')
    const result = await checkFixtures(graphs, ['empty'])
    expect(result.checked).toBe(0)
    expect(result.findings).toEqual([])
  })

  it('输入没写 as 也不会刚录完就判 stale', async () => {
    const noAs = demo(1).replace('        as: note.md\n', '')
    expect(noAs).not.toContain('as: note.md')
    await make(noAs, '结论：完成')
    await recordFixtures({
      dataRoot: data,
      graphsRoot: graphs,
      runId: RUN,
      nodes: ['root' as NodeId],
      force: true,
    })
    const result = await checkFixtures(graphs, ['demo@1'])
    expect(result.findings.some((f) => f.code === 'fixture-stale')).toBe(false)
  })
})
