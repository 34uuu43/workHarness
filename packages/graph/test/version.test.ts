import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { lintDir, loadGraph, resolveExtends } from '../src/index.ts'
import { lint, compile } from '../src/validate.ts'
import { canonical, graphPath, parseExtends, parseRef, pinOf, versionsIn } from '../src/version.ts'
import { GRAPH, put as putAt } from './helpers.ts'

let root = ''

const put = (id: string, version: number, text: string, migration?: string | null) =>
  putAt(root, id, version, text, migration)

const pin = async (id: string, version: number): Promise<string> => {
  const file = join(root, id, `v${version}.yaml`)
  return pinOf(loadGraph(await read(file), file).raw)
}

async function read(file: string): Promise<string> {
  return readFile(file, 'utf8')
}

const codes = (text: string, file: string) =>
  lint(text, file, { graphsRoot: root }).findings.map((f) => f.code)

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'wh-version-'))
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('引用与 pin 的字面规则', () => {
  it('parseRef 认 id、id@N，拒绝乱写', () => {
    expect(parseRef('alpha')).toEqual({ id: 'alpha' })
    expect(parseRef('alpha@3')).toEqual({ id: 'alpha', version: 3 })
    expect(parseRef('alpha@0')).toContain('≥1')
    expect(parseRef('Alpha')).toContain('slug')
    expect(parseRef('alpha@x')).toContain('≥1')
  })

  it('parseExtends 必须带 12 位 pin', () => {
    expect(parseExtends('a@2#0123456789ab')).toEqual({ id: 'a', version: 2, sha: '0123456789ab' })
    expect(parseExtends('a@2')).toContain('<id>@<N>#<sha12>')
    expect(parseExtends('a@2#abc')).toContain('12 位')
  })

  it('canonical 与键序无关，pin 随内容变', () => {
    expect(canonical({ b: 1, a: 2 })).toBe(canonical({ a: 2, b: 1 }))
    expect(pinOf({ a: 1 })).not.toBe(pinOf({ a: 2 }))
    expect(pinOf({ a: 1 })).toMatch(/^[0-9a-f]{12}$/)
  })

  it('versionsIn 从高到低，只认 v<N>.yaml', async () => {
    await put('order', 2, GRAPH('order', 2))
    await put('order', 10, GRAPH('order', 10))
    await writeFile(join(root, 'order', 'v3.txt'), 'x')
    expect(versionsIn(join(root, 'order'))).toEqual([10, 2])
  })

  it('种子目录 `_<id>` 用裸 id 也能寻址', async () => {
    await put('_seed', 1, GRAPH('seed', 1))
    expect(graphPath(root, 'seed', 1)).toBe(join(root, '_seed', 'v1.yaml'))
  })
})

describe('extends 合并', () => {
  it('正确 pin 的下一版能编译，且父版节点被继承', async () => {
    await put('base', 1, GRAPH('base', 1))
    const child = GRAPH('base', 2, '')
    const pinned = `extends: base@1#${await pin('base', 1)}\n${child}`
    const file = await put('base', 2, pinned)

    const result = lint(pinned, file, { graphsRoot: root })
    expect(result.findings.filter((f) => f.level === 'error').map((f) => f.code)).toEqual([])

    const graph = compile(pinned, file, { graphsRoot: root })
    expect(graph.nodes.map((node) => node.id)).toEqual(['root'])
    expect(graph.extends).toBeTruthy()
  })

  it('子版给同 id 字段时按 key 深合并，数组整体替换', async () => {
    await put('deep', 1, GRAPH('deep', 1))
    const text = `extends: deep@1#${await pin('deep', 1)}\n${GRAPH('deep', 2).replace(
      'objective: 写',
      'objective: 改过',
    )}`
    const file = await put('deep', 2, text)

    const graph = compile(text, file, { graphsRoot: root })
    expect(graph.nodes[0]?.contract.objective).toBe('改过')
    expect(graph.nodes[0]?.contract.format).toBe('markdown')
  })

  it('删父版继承来的字段用 { removed: true }，节点回落图级默认', async () => {
    await put(
      'drop',
      1,
      GRAPH('drop', 1).replace(
        'executor: opencode-acp',
        'executor: opencode-acp\n    model: fast/cheap',
      ),
    )
    const text = `extends: drop@1#${await pin('drop', 1)}\n${GRAPH('drop', 2).replace(
      'executor: opencode-acp',
      'executor: opencode-acp\n    model: { removed: true }',
    )}`
    const file = await put('drop', 2, text)

    const result = lint(text, file, { graphsRoot: root })
    expect(result.findings.filter((f) => f.level === 'error').map((f) => f.code)).toEqual([])
    const graph = compile(text, file, { graphsRoot: root })
    expect(graph.nodes[0]?.model).toBeUndefined()
    expect(graph.defaultModel).toBe('deep/m')
  })

  it('删掉图级默认后没别的绑定就报 model-missing', async () => {
    await put('dropdefault', 1, GRAPH('dropdefault', 1))
    const text = `extends: dropdefault@1#${await pin('dropdefault', 1)}\n${GRAPH(
      'dropdefault',
      2,
    ).replace('defaultModel: deep/m', 'defaultModel: { removed: true }')}`
    const file = await put('dropdefault', 2, text)

    const findings = lint(text, file, { graphsRoot: root }).findings
    expect(findings.map((f) => f.code)).toContain('model-missing')
  })

  it('删父版没有的字段报 removed-unknown，编译结果里不留占位', async () => {
    await put('dropmissing', 1, GRAPH('dropmissing', 1))
    const text = `extends: dropmissing@1#${await pin('dropmissing', 1)}\n${GRAPH(
      'dropmissing',
      2,
    ).replace(
      'title: 标题 dropmissing v2',
      'title: 标题 dropmissing v2\ndescription: { removed: true }',
    )}`
    const file = await put('dropmissing', 2, text)

    expect(codes(text, file)).toContain('removed-unknown')
    const resolved = resolveExtends(
      loadGraph(text, file).raw as Record<string, unknown>,
      file,
      root,
      () => {},
    )
    expect(resolved.raw['description']).toBeUndefined()
    expect(typeof resolved.raw['defaultModel']).toBe('string')
  })

  it('占位里多写键报 removed-extra', async () => {
    await put('dropbad', 1, GRAPH('dropbad', 1))
    const text = `extends: dropbad@1#${await pin('dropbad', 1)}\n${GRAPH('dropbad', 2).replace(
      'defaultModel: deep/m',
      'defaultModel: { removed: true, why: x }',
    )}`
    const file = await put('dropbad', 2, text)

    expect(codes(text, file)).toContain('removed-extra')
  })

  it('数组元素里写 removed 报 removed-in-array', async () => {
    await put('arr', 1, GRAPH('arr', 1))
    const text = `extends: arr@1#${await pin('arr', 1)}\n${GRAPH('arr', 2).replace(
      'boundaries: [别编]',
      'boundaries: [{ removed: true }]',
    )}`
    const file = await put('arr', 2, text)

    expect(codes(text, file)).toContain('removed-in-array')
  })

  it('pin 对不上报 extends-pin-drift', async () => {
    await put('drift', 1, GRAPH('drift', 1))
    const text = `extends: drift@1#000000000000\n${GRAPH('drift', 2)}`
    const file = join(root, 'drift', 'v2.yaml')
    expect(codes(text, file)).toContain('extends-pin-drift')
  })

  it('父版被改后 pin 立刻对不上', async () => {
    await put('moved', 1, GRAPH('moved', 1))
    const good = `extends: moved@1#${await pin('moved', 1)}\n${GRAPH('moved', 2)}`
    const file = join(root, 'moved', 'v2.yaml')
    expect(codes(good, file)).not.toContain('extends-pin-drift')

    await put('moved', 1, GRAPH('moved', 1).replace('标题 moved v1', '标题被改'))
    expect(codes(good, file)).toContain('extends-pin-drift')
  })

  it('版本必须父版 +1', async () => {
    await put('jump', 1, GRAPH('jump', 1))
    const text = `extends: jump@1#${await pin('jump', 1)}\n${GRAPH('jump', 3)}`
    expect(codes(text, join(root, 'jump', 'v3.yaml'))).toContain('extends-version')
  })

  it('父版不存在报 extends-missing', () => {
    const text = `extends: ghost@1#0123456789ab\n${GRAPH('ghost', 2)}`
    expect(codes(text, join(root, 'ghost', 'v2.yaml'))).toContain('extends-missing')
  })

  it('成环与超长都有出口', async () => {
    await put('ring', 1, `extends: ring@2#0123456789ab\n${GRAPH('ring', 1)}`)
    await put('ring', 2, `extends: ring@1#0123456789ab\n${GRAPH('ring', 2)}`)
    const ring = await read(join(root, 'ring', 'v2.yaml'))
    expect(codes(ring, join(root, 'ring', 'v2.yaml'))).toContain('extends-cycle')

    for (let version = 1; version <= 10; version += 1) {
      const head = version === 1 ? '' : `extends: long@${version - 1}#0123456789ab\n`
      await put('long', version, `${head}${GRAPH('long', version)}`)
    }
    const long = await read(join(root, 'long', 'v10.yaml'))
    expect(codes(long, join(root, 'long', 'v10.yaml'))).toContain('extends-too-long')
  })

  it('没给 graphs 根时只兜格式并提示未合并', () => {
    const text = `extends: base@1#0123456789ab\n${GRAPH('base', 2)}`
    const result = lint(text)
    expect(result.findings.map((f) => f.code)).toEqual(['extends-unresolved'])
    expect(codes(`extends: base@1\n${GRAPH('base', 2)}`, 'x.yaml')).toContain('bad-extends')
  })
})

describe('删除父版节点', () => {
  const NODES = (id: string, version: number, nodes: string): string =>
    GRAPH(id, version).replace(/nodes:\n[\s\S]*$/, `nodes:\n${nodes}`)

  it('删掉的节点不进合并结果，其它节点照旧', async () => {
    await put('cut', 1, GRAPH('cut', 1))
    const text = `extends: cut@1#${await pin('cut', 1)}\n${NODES('cut', 2, '  - id: root\n    removed: true\n')}`
    const file = await put('cut', 2, text)

    const result = lint(text, file, { graphsRoot: root })
    expect(result.findings.map((f) => f.code)).toEqual(['no-nodes'])
    expect(
      resolveExtends(
        loadGraph(text, file).raw as Record<string, unknown>,
        file,
        root,
        () => undefined,
      ).raw['nodes'],
    ).toEqual([])
  })

  it('删父版没有的节点报 removed-unknown', async () => {
    await put('gone', 1, GRAPH('gone', 1))
    const text = `extends: gone@1#${await pin('gone', 1)}\n${NODES(
      'gone',
      2,
      '  - id: root\n    removed: true\n  - id: ghost\n    removed: true\n',
    )}`
    expect(codes(text, join(root, 'gone', 'v2.yaml'))).toContain('removed-unknown')
  })

  it('没有 extends 不许写 removed', async () => {
    const text = NODES('lonely', 1, '  - id: root\n    removed: true\n')
    const result = lint(text, join(root, 'lonely', 'v1.yaml'), { graphsRoot: root })
    expect(result.findings.map((f) => f.code)).toContain('removed-without-extends')
  })

  it('removed: true 还带别的键报 removed-extra', async () => {
    await put('extra', 1, GRAPH('extra', 1))
    const text = `extends: extra@1#${await pin('extra', 1)}\n${NODES(
      'extra',
      2,
      '  - id: root\n    removed: true\n    kind: agent\n',
    )}`
    expect(codes(text, join(root, 'extra', 'v2.yaml'))).toContain('removed-extra')
  })

  it('removed: false 只提醒不删', async () => {
    await put('keep', 1, GRAPH('keep', 1))
    const text = `extends: keep@1#${await pin('keep', 1)}\n${NODES(
      'keep',
      2,
      '  - id: root\n    removed: false\n',
    )}`
    const file = await put('keep', 2, text)
    const resolved = resolveExtends(
      loadGraph(text, file).raw as Record<string, unknown>,
      file,
      root,
      () => undefined,
    )
    expect(lint(text, file, { graphsRoot: root }).findings.map((f) => f.code)).toContain(
      'removed-not-true',
    )
    expect(resolved.raw['nodes']).toHaveLength(1)
  })
})

describe('溯源定位', () => {
  it('父版字段的问题指回父版文件那一行，子版自己的仍指本文件', async () => {
    const broken = GRAPH('trace', 1).replace(
      '    outputs:\n      - path: summary.md\n        mediaType: text/markdown\n',
      '',
    )
    const parentFile = await put('trace', 1, broken)
    const child = GRAPH('trace', 2)
      .replace('title: 标题 trace v2', 'title: 换了标题\nbogus: 1')
      .replace(/nodes:\n[\s\S]*$/, 'nodes: []\n')
    const text = `extends: trace@1#${await pin('trace', 1)}\n${child}`
    const file = await put('trace', 2, text)

    const result = lint(text, file, { graphsRoot: root })
    const missing = result.findings.find((f) => f.code === 'no-outputs')
    expect(missing?.file).toBe(parentFile)
    expect(missing?.line).toBe(
      broken.split('\n').findIndex((line) => line.includes('id: root')) + 1,
    )

    const bogus = result.findings.find((f) => f.code === 'unknown-field')
    expect(bogus?.file).toBe(file)
  })

  it('删掉还被 needs 的节点，错误指回父版写 needs 的那一行', async () => {
    const second =
      '  - id: second\n    kind: agent\n    parent: root\n    needs: [root]\n    executor: opencode-acp\n' +
      '    outputs:\n      - path: summary.md\n        mediaType: text/markdown\n' +
      '    contract:\n      objective: 写\n      format: markdown\n      boundaries: [别编]\n'
    const parentFile = await put('need', 1, `${GRAPH('need', 1)}${second}`)
    const child = GRAPH('need', 2).replace(
      /nodes:\n[\s\S]*$/,
      'nodes:\n  - id: root\n    removed: true\n',
    )
    const text = `extends: need@1#${await pin('need', 1)}\n${child}`

    const result = lint(text, join(root, 'need', 'v2.yaml'), { graphsRoot: root })
    const hit = result.findings.find((f) => f.code === 'unknown-need')
    expect(hit?.file).toBe(parentFile)
    expect(hit?.line).toBe(
      (await read(parentFile)).split('\n').findIndex((line) => line.includes('needs:')) + 1,
    )
  })

  it('来源表把每段指回它真正的文件', async () => {
    const parentFile = await put('origins', 1, GRAPH('origins', 1))
    const child = GRAPH('origins', 2).replace(/nodes:\n[\s\S]*$/, 'nodes: []\n')
    const file = await put('origins', 2, `extends: origins@1#${await pin('origins', 1)}\n${child}`)
    const resolved = resolveExtends(
      loadGraph(await read(file), file).raw as Record<string, unknown>,
      file,
      root,
      () => undefined,
    )
    expect(resolved.origins.get('nodes[0].contract.objective')?.file).toBe(parentFile)
    expect(resolved.origins.get('nodes[0].contract.objective')?.path).toEqual([
      'nodes',
      0,
      'contract',
      'objective',
    ])
  })
})

describe('目录约定', () => {
  it('图 id 与目录名不一致报 dir-id-mismatch', async () => {
    await put('wrong-dir', 1, GRAPH('other', 1))
    const result = await lintDir(root)
    expect(result.ok).toBe(false)
    expect(result.report).toContain('version/layout')
    expect(result.report).toContain('与目录名')
  })
})
