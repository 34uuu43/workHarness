import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { lint } from '../src/validate.ts'
import { compile } from '../src/validate.ts'
import { loadGraph } from '../src/load.ts'
import { pinOf } from '../src/version.ts'
import { GRAPH, put } from './helpers.ts'

let root = ''

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'wh-migration-'))
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

const read = (file: string): Promise<string> => readFile(file, 'utf8')

const pinOfFile = async (file: string): Promise<string> =>
  pinOf(loadGraph(await read(file), file).raw)

/** 子版把 objective 改掉——diff 只有 `nodes[0].contract.objective`（prompt）。 */
async function child(
  id: string,
  migration: string | null,
): Promise<{ text: string; file: string }> {
  const parent = await put(root, id, 1, GRAPH(id, 1))
  const text = `extends: ${id}@1#${await pinOfFile(parent)}\n${GRAPH(id, 2)
    .replace('objective: 写', 'objective: 改窄')
    .replace(`标题 ${id} v2`, `标题 ${id} v1`)}`
  const file = await put(root, id, 2, text, migration)
  return { text, file }
}

const codes = (text: string, file: string): string[] =>
  lint(text, file, { graphsRoot: root }).findings.map((f) => f.code)

const GOOD =
  'from: 1\nto: 2\nchanges:\n  - path: nodes[0].contract.objective\n    kind: prompt\n    reason: 收窄\n'

describe('迁移文件对账', () => {
  it('补齐且 kind 对得上就干净', async () => {
    const { text, file } = await child('good', GOOD)
    const result = lint(text, file, { graphsRoot: root })
    expect(result.findings.filter((f) => f.rule.startsWith('migration'))).toEqual([])
    expect(compile(text, file, { graphsRoot: root }).version).toBe(2)
  })

  it('第一版不需要迁移文件', async () => {
    const file = await put(root, 'first', 1, GRAPH('first', 1))
    expect(
      lint(await read(file), file, { graphsRoot: root }).findings.map((f) => f.code),
    ).not.toContain('migration-missing')
  })

  it('缺文件报 migration-missing', async () => {
    const { text, file } = await child('missing', null)
    expect(codes(text, file)).toContain('migration-missing')
  })

  it('from/to 不对报 migration-from-to', async () => {
    const { text, file } = await child('fromto', GOOD.replace('from: 1', 'from: 2'))
    expect(codes(text, file)).toContain('migration-from-to')
  })

  it('有差异但 changes 为空报 migration-empty', async () => {
    const { text, file } = await child('empty', 'from: 1\nto: 2\nchanges: []\n')
    expect(codes(text, file)).toContain('migration-empty')
  })

  it('漏掉改动报 migration-uncovered，指回图文件', async () => {
    const { text, file } = await child('uncovered', 'from: 1\nto: 2\nchanges: []\n')
    const hit = lint(text, file, { graphsRoot: root }).findings.find(
      (f) => f.code === 'migration-uncovered',
    )
    expect(hit?.path).toBe('nodes[0].contract.objective')
    expect(hit?.file).toBe(file)
  })

  it('多写没变的路径报 migration-extra，指在迁移文件里', async () => {
    const { text, file } = await child(
      'extra',
      `${GOOD}  - path: description\n    kind: text\n    reason: 没变\n`,
    )
    const hit = lint(text, file, { graphsRoot: root }).findings.find(
      (f) => f.code === 'migration-extra',
    )
    expect(hit?.file).toBe(file.replace('v2.yaml', 'v2.migration.yaml'))
    expect(hit?.path).toBe('changes[1].path')
  })

  it('同一路径写两遍报 migration-duplicate', async () => {
    const { text, file } = await child(
      'dup',
      `${GOOD}  - path: nodes[0].contract.objective\n    kind: prompt\n    reason: 又来一遍\n`,
    )
    expect(codes(text, file)).toContain('migration-duplicate')
  })

  it('kind 与 diff 分类不一致报 migration-kind-mismatch', async () => {
    const { text, file } = await child('kind', GOOD.replace('kind: prompt', 'kind: text'))
    expect(codes(text, file)).toContain('migration-kind-mismatch')
  })

  it('理由为空报 migration-no-reason', async () => {
    const { text, file } = await child('reason', GOOD.replace('reason: 收窄', "reason: ''"))
    expect(codes(text, file)).toContain('migration-no-reason')
  })

  it('kind 不在词表里报 migration-bad-kind', async () => {
    const { text, file } = await child('word', GOOD.replace('kind: prompt', 'kind: whatever'))
    expect(codes(text, file)).toContain('migration-bad-kind')
  })

  it('迁移文件写法坏掉报 migration-bad', async () => {
    const { text, file } = await child('syntax', 'from: [\nto: 2\n')
    expect(codes(text, file)).toContain('migration-bad')
  })

  it('模型绑定改动归 model，两处都要写条目', async () => {
    const parent = await put(root, 'bound', 1, GRAPH('bound', 1))
    const text = `extends: bound@1#${await pinOfFile(parent)}\n${GRAPH('bound', 2)
      .replace('executor: opencode-acp', 'executor: opencode-acp\n    model: fast/cheap')
      .replace('defaultModel: deep/m', 'defaultModel: deep/other')
      .replace('标题 bound v2', '标题 bound v1')}`
    const file = await put(root, 'bound', 2, text, 'from: 1\nto: 2\nchanges: []\n')

    const uncovered = lint(text, file, { graphsRoot: root })
      .findings.filter((f) => f.code === 'migration-uncovered')
      .map((f) => f.path)
      .sort()
    expect(uncovered).toEqual(['defaultModel', 'nodes[0].model'])

    const good =
      'from: 1\nto: 2\nchanges:\n' +
      '  - path: defaultModel\n    kind: model\n    reason: 换默认档\n' +
      '  - path: nodes[0].model\n    kind: model\n    reason: 这个节点要更快\n'
    const filled = await put(root, 'bound', 2, text, good)
    expect(codes(text, filled).filter((code) => code.startsWith('migration-'))).toEqual([])
  })

  it('删节点要用 node-remove 单独一条', async () => {
    const childText = `extends: cut@1#${pinOf(loadGraph(GRAPH('cut', 1), 'x').raw)}\n${GRAPH(
      'cut',
      2,
    )
      .replace(/nodes:\n[\s\S]*$/, 'nodes:\n  - id: root\n    removed: true\n')
      .replace('标题 cut v2', '标题 cut v1')}`
    const parent = await put(root, 'cut', 1, GRAPH('cut', 1))
    const text = childText.replace(
      '#0123456789ab',
      `#${pinOf(loadGraph(await read(parent), parent).raw)}`,
    )
    const good =
      'from: 1\nto: 2\nchanges:\n  - path: nodes[0]\n    kind: node-remove\n    reason: 不要了\n'
    const file = await put(root, 'cut', 2, text, good)
    const result = lint(text, file, { graphsRoot: root })
    expect(result.findings.filter((f) => f.rule.startsWith('migration'))).toEqual([])

    const field = await put(root, 'cut', 2, text, good.replace('kind: node-remove', 'kind: prompt'))
    expect(codes(text, field)).toContain('migration-kind-mismatch')
  })
})
