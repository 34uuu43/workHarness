import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { nodeId, runId, type Budget, type Node, type PackOrigin, type RunId } from '@wh/contracts'
import {
  AliasCollisionError,
  MissingInputError,
  UnsafeAliasError,
  planPack,
  readPack,
} from '../src/pack.ts'
import { Cas, CasCorruptError, hashOf } from '../src/cas.ts'
import { casRoot, inboxDir, levelIndexPath, nodeDir, outDir } from '../src/layout.ts'
import { materialize, verifyInbox } from '../src/materialize.ts'
import { commitOutputs, OutputTooLargeError } from '../src/commit.ts'
import { appendBoard, readBoard } from '../src/board.ts'
import { levelOfNode } from '../src/types.ts'

const roots: string[] = []
const run = runId('20261209-aaa111') as RunId

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'wh-runs-'))
  roots.push(root)
  return root
}

const budget: Budget = { tokens: 1000, wallMs: 1000, diskBytes: 1024 * 1024 }

const makeNode = (
  id: string,
  inputs: Node['inputs'],
  outputs: Node['outputs'] = [{ path: 'summary.md', mediaType: 'text/markdown' }],
  parent?: string,
): Node => ({
  id: nodeId(id),
  kind: 'agent',
  ...(parent === undefined ? {} : { parent: nodeId(parent) }),
  contract: { objective: `目标 ${id}`, format: 'markdown', boundaries: ['只读 inbox'] },
  ...(inputs === undefined ? {} : { inputs }),
  outputs,
})

async function seed(dataRoot: string, text: string): Promise<PackOrigin> {
  const blob = await new Cas(casRoot(dataRoot)).put(Buffer.from(text, 'utf8'))
  return { kind: 'node', node: nodeId('seed'), path: blob.relPath }
}

/** 把 CAS 相对路径当作源：resolver 从 CAS 里查回大小。 */
const blobResolver = (dataRoot: string) => async (origin: PackOrigin) => {
  if (origin.kind !== 'node') return null
  const match = /^cas\/([0-9a-f]{2})\/([0-9a-f]{64})$/.exec(origin.path)
  if (match === null) return null
  const info = await stat(join(dataRoot, origin.path)).catch(() => null)
  if (info === null) return null
  return { sha256: match[2]!, size: info.size, relPath: origin.path }
}

describe('CAS', () => {
  it('同内容只存一份', async () => {
    const root = await workspace()
    const cas = new Cas(casRoot(root))
    const a = await cas.put(Buffer.from('同样的话'))
    const b = await cas.put(Buffer.from('同样的话'))
    expect(a.sha256).toBe(b.sha256)
    expect(await readdir(join(casRoot(root), a.sha256.slice(0, 2)))).toHaveLength(1)
  })

  it('读取要重算哈希，被截断就报损坏', async () => {
    const root = await workspace()
    const cas = new Cas(casRoot(root))
    const blob = await cas.put(Buffer.from('原始内容'))
    await writeFile(cas.pathOf(blob.sha256), Buffer.from('短'))
    await expect(cas.get(blob)).rejects.toThrow(CasCorruptError)
  })

  it('相对路径不能逃出根', async () => {
    const root = await workspace()
    const cas = new Cas(casRoot(root))
    expect(() => cas.resolve('../x')).toThrow(/逃出/)
    expect(cas.resolve('cas/ab/x')).toContain('x')
  })
})

describe('包计划', () => {
  const blob = async () => ({ sha256: 'a'.repeat(64), size: 1, relPath: 'cas/aa/x' })

  it('重复落点名报错', async () => {
    const node = makeNode('a', [
      { from: { kind: 'graph', name: 't' }, as: 'same.md' },
      { from: { kind: 'graph', name: 'u' }, as: 'same.md' },
    ])
    await expect(planPack({ node, depth: 0, resolve: blob })).rejects.toThrow(AliasCollisionError)
  })

  it('落点名不许跳出 inbox', async () => {
    const node = makeNode('a', [{ from: { kind: 'graph', name: 't' }, as: '../x.md' }])
    await expect(planPack({ node, depth: 0, resolve: blob })).rejects.toThrow(UnsafeAliasError)
  })

  it('必需输入缺失报错，可选缺失跳过', async () => {
    const needed = makeNode('a', [{ from: { kind: 'graph', name: 't' } }])
    await expect(planPack({ node: needed, depth: 0, resolve: async () => null })).rejects.toThrow(
      MissingInputError,
    )

    const optional = makeNode('a', [{ from: { kind: 'graph', name: 't' }, required: false }])
    expect(
      (await planPack({ node: optional, depth: 0, resolve: async () => null })).entries,
    ).toHaveLength(0)
  })

  it('清单哈希对落点名敏感', async () => {
    const left = await planPack({
      node: makeNode('a', [{ from: { kind: 'graph', name: 't' }, as: 'a.md' }]),
      depth: 0,
      resolve: blob,
    })
    const right = await planPack({
      node: makeNode('a', [{ from: { kind: 'graph', name: 't' }, as: 'b.md' }]),
      depth: 0,
      resolve: blob,
    })
    expect(left.manifestSha).not.toBe(right.manifestSha)
  })
})

describe('物化', () => {
  it('复制进 inbox、冻结 pack、生成 brief、登记到层索引', async () => {
    const root = await workspace()
    const origin = await seed(root, '来源内容')
    const node = makeNode('child', [{ from: origin, as: 'seed.md' }])

    const { pack } = await materialize({
      dataRoot: root,
      runId: run,
      node,
      depth: 1,
      budget,
      resolve: blobResolver(root),
    })

    expect(await readFile(join(inboxDir(root, run, node.id), 'seed.md'), 'utf8')).toBe('来源内容')
    expect(pack.entries).toHaveLength(1)

    const brief = await readFile(join(nodeDir(root, run, node.id), 'brief.md'), 'utf8')
    expect(brief).toContain('目标 child')
    expect(brief).toContain('inbox/seed.md')

    const index = await readFile(levelIndexPath(root, run, 'root'), 'utf8')
    expect(JSON.parse(index.trim())).toMatchObject({ by: ['child'] })
  })

  it('两个兄弟共享一份字节：CAS 一份，inbox 两份，层索引合并 by', async () => {
    const root = await workspace()
    const origin = await seed(root, '共享内容')
    const a = makeNode('a', [{ from: origin, as: 'seed.md' }])
    const b = makeNode('b', [{ from: origin, as: 'seed.md' }])

    await materialize({
      dataRoot: root,
      runId: run,
      node: a,
      depth: 0,
      budget,
      resolve: blobResolver(root),
    })
    await materialize({
      dataRoot: root,
      runId: run,
      node: b,
      depth: 0,
      budget,
      resolve: blobResolver(root),
    })

    const records = (await readFile(levelIndexPath(root, run, 'root'), 'utf8')).trim().split('\n')
    expect(records).toHaveLength(1)
    expect(JSON.parse(records[0]!).by).toEqual(['a', 'b'])

    expect((await stat(join(inboxDir(root, run, a.id), 'seed.md'))).nlink).toBe(1)
    expect((await stat(join(inboxDir(root, run, b.id), 'seed.md'))).nlink).toBe(1)
  })

  it('改写一个子节点的 inbox 不污染另一个，也不污染 CAS', async () => {
    const root = await workspace()
    const origin = await seed(root, '原始')
    const a = makeNode('a', [{ from: origin, as: 'seed.md' }])
    const b = makeNode('b', [{ from: origin, as: 'seed.md' }])

    const { pack } = await materialize({
      dataRoot: root,
      runId: run,
      node: a,
      depth: 0,
      budget,
      resolve: blobResolver(root),
    })
    await materialize({
      dataRoot: root,
      runId: run,
      node: b,
      depth: 0,
      budget,
      resolve: blobResolver(root),
    })

    await writeFile(join(inboxDir(root, run, a.id), 'seed.md'), '被改了')

    expect(await readFile(join(inboxDir(root, run, b.id), 'seed.md'), 'utf8')).toBe('原始')
    expect(await verifyInbox(root, run, pack)).toEqual(['seed.md 被就地改动'])
  })

  it('冻结包可以原样重放，不再解析输入', async () => {
    const root = await workspace()
    const origin = await seed(root, '重放')
    const node = makeNode('a', [{ from: origin, as: 'seed.md' }])
    const first = await materialize({
      dataRoot: root,
      runId: run,
      node,
      depth: 0,
      budget,
      resolve: blobResolver(root),
    })

    const again = await materialize({
      dataRoot: root,
      runId: run,
      node,
      depth: 0,
      budget,
      frozen: first.pack,
      resolve: async () => null,
    })

    expect(again.pack.manifestSha).toBe(first.pack.manifestSha)
    expect(await readFile(join(inboxDir(root, run, node.id), 'seed.md'), 'utf8')).toBe('重放')
  })

  it('pack.json 被手改会被发现', async () => {
    const root = await workspace()
    const origin = await seed(root, 'x')
    const node = makeNode('a', [{ from: origin, as: 'seed.md' }])
    await materialize({
      dataRoot: root,
      runId: run,
      node,
      depth: 0,
      budget,
      resolve: blobResolver(root),
    })

    const file = join(nodeDir(root, run, node.id), 'pack.json')
    const raw = JSON.parse(await readFile(file, 'utf8')) as { entries: { as: string }[] }
    raw.entries[0]!.as = 'changed.md'
    await writeFile(file, JSON.stringify(raw))

    await expect(readPack(nodeDir(root, run, node.id))).rejects.toThrow(/被改动/)
  })
})

describe('收产物', () => {
  const fill = async (root: string, node: Node, summary: string | null): Promise<void> => {
    const dir = outDir(root, run, node.id)
    await mkdir(dir, { recursive: true })
    if (summary !== null) await writeFile(join(dir, 'summary.md'), summary)
  }

  it('缺 summary.md 判失败', async () => {
    const root = await workspace()
    const node = makeNode('a', [])
    await fill(root, node, null)
    await expect(commitOutputs({ dataRoot: root, runId: run, node })).rejects.toThrow(/summary/)
  })

  it('summary 超 8 KB 判失败', async () => {
    const root = await workspace()
    const node = makeNode('a', [])
    await fill(root, node, 'x'.repeat(9000))
    await expect(commitOutputs({ dataRoot: root, runId: run, node })).rejects.toThrow(/超限/)
  })

  it('声明了 maxBytes 就按它卡', async () => {
    const root = await workspace()
    const node = makeNode(
      'a',
      [],
      [{ path: 'summary.md', mediaType: 'text/markdown', maxBytes: 5 }],
    )
    await fill(root, node, '长长长长长长')
    await expect(commitOutputs({ dataRoot: root, runId: run, node })).rejects.toThrow(
      OutputTooLargeError,
    )
  })

  it('收进 CAS 且哈希即内容', async () => {
    const root = await workspace()
    const node = makeNode('a', [])
    await fill(root, node, '结论')

    const result = await commitOutputs({ dataRoot: root, runId: run, node })
    expect(result.outputs).toHaveLength(1)

    const blob = result.outputs[0]!
    expect(blob.sha256).toBe(hashOf(Buffer.from('结论')))
    expect(result.extra).toEqual([])

    const back = await new Cas(casRoot(root)).get({ sha256: blob.sha256, size: blob.size })
    expect(back.toString('utf8')).toBe('结论')
  })

  it('未声明的产物进 extra 但不失败', async () => {
    const root = await workspace()
    const node = makeNode('a', [])
    await fill(root, node, '结论')
    await writeFile(join(outDir(root, run, node.id), 'note.txt'), '随手')

    expect((await commitOutputs({ dataRoot: root, runId: run, node })).extra).toEqual(['note.txt'])
  })
})

describe('board', () => {
  it('只追加，读回带序号', async () => {
    const root = await workspace()
    await appendBoard(root, run, { kind: 'node-ready', node: nodeId('a') })
    await appendBoard(root, run, {
      kind: 'node-failed',
      node: nodeId('a'),
      code: 'x',
      message: '坏了',
    })

    const lines = await readBoard(root, run)
    expect(lines.map((line) => line.seq)).toEqual([1, 2])
    expect(lines[1]!.event.kind).toBe('node-failed')
  })
})

describe('层级', () => {
  it('有父用父 id，没有就是 root', () => {
    expect(levelOfNode(undefined)).toBe('root')
    expect(levelOfNode(nodeId('p'))).toBe('p')
  })
})
