import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { lintDir } from '../src/index.ts'
import { lint, compile } from '../src/validate.ts'
import { canonical, parseExtends, parseRef, pinOf, versionsIn } from '../src/version.ts'

let root = ''

const GRAPH = (id: string, version: number, extra = ''): string => `
id: ${id}
version: ${version}
schemaVersion: 1
title: 标题 ${id} v${version}
trigger:
  kind: manual
concurrency:
  maxConcurrentSessions: 1
  sharedLevel: serial
onFailure: abort
budget:
  tokens: 1000
  wallMs: 1000
  diskBytes: 100000
nodes:
  - id: root
    kind: agent
    executor: opencode-acp
    outputs:
      - path: summary.md
        mediaType: text/markdown
    contract:
      objective: 写
      format: markdown
      boundaries: [别编]
${extra}`

async function put(id: string, version: number, text: string): Promise<string> {
  const dir = join(root, id)
  await mkdir(dir, { recursive: true })
  const file = join(dir, `v${version}.yaml`)
  await writeFile(file, text, 'utf8')
  return file
}

const pin = async (id: string, version: number): Promise<string> =>
  pinOf(compile(await read(join(root, id, `v${version}.yaml`)), join(root, id, `v${version}.yaml`)))

async function read(file: string): Promise<string> {
  return (await import('node:fs/promises')).readFile(file, 'utf8')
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

describe('目录约定', () => {
  it('图 id 与目录名不一致报 dir-id-mismatch', async () => {
    await put('wrong-dir', 1, GRAPH('other', 1))
    const result = await lintDir(root)
    expect(result.ok).toBe(false)
    expect(result.report).toContain('version/layout')
    expect(result.report).toContain('与目录名')
  })
})
