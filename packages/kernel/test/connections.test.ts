import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { graphId, nodeId, type GraphDef, type Node } from '@wh/contracts'
import {
  ConnectionsError,
  connectionTable,
  loadConnections,
  resolveModels,
} from '../src/connections.ts'

const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

const file = async (name: string, body: unknown): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'wh-conn-'))
  roots.push(root)
  const path = join(root, name)
  await writeFile(path, typeof body === 'string' ? body : JSON.stringify(body), 'utf8')
  return path
}

const TABLE = {
  deep: { baseURL: 'http://10.0.0.1:8000/v1', models: ['a', 'b'] },
  fast: { baseURL: 'http://10.0.0.2:8000/v1', models: ['cheap'] },
}

const node = (id: string, over: Partial<Node> = {}): Node => ({
  id: nodeId(id),
  kind: 'agent',
  contract: { objective: '做事', format: 'markdown', boundaries: ['只读'] },
  outputs: [{ path: 'summary.md', mediaType: 'text/markdown' }],
  executor: 'opencode-acp',
  ...over,
})

const graph = (nodes: readonly Node[]): GraphDef => ({
  id: graphId('g'),
  version: 1,
  schemaVersion: 1,
  title: '测试图',
  trigger: { kind: 'manual' },
  concurrency: { maxConcurrentSessions: 2, sharedLevel: 'serial' },
  nodes,
  onFailure: 'abort',
  budget: { tokens: 1000, wallMs: 1000, diskBytes: 1 << 20 },
})

describe('读取连接表', () => {
  it('正常表原样读出来，options 与 npm 都保留', async () => {
    const path = await file('c.json', {
      deep: { npm: '@ai-sdk/openai-compatible', options: { baseURL: 'http://x' }, models: ['a'] },
    })
    const table = await loadConnections(path)
    expect(table.get('deep')).toMatchObject({ npm: '@ai-sdk/openai-compatible', models: ['a'] })
  })

  it('文件不在、不是 JSON、根不是对象都拒', async () => {
    await expect(loadConnections(join(tmpdir(), 'wh-nope', 'x.json'))).rejects.toThrow('读不到')
    await expect(loadConnections(await file('c.json', 'nope{'))).rejects.toThrow('不是合法 JSON')
    await expect(loadConnections(await file('c.json', []))).rejects.toThrow('必须是对象')
  })

  it('名字不合规、有不认的字段都拒', async () => {
    await expect(
      loadConnections(
        await file('c.json', { 'has space': { baseURL: 'http://x', models: ['a'] } }),
      ),
    ).rejects.toThrow('连接名')
    await expect(
      loadConnections(await file('c.json', { deep: { baseURL: 'http://x', models: ['a'], k: 1 } })),
    ).rejects.toThrow('不认的字段')
  })

  it('models 空、模型带斜杠或空格、缺 baseURL 与 options、options 不是对象都拒', async () => {
    await expect(
      loadConnections(await file('c.json', { deep: { baseURL: 'http://x', models: [] } })),
    ).rejects.toThrow('必须列出 models')
    await expect(
      loadConnections(await file('c.json', { deep: { baseURL: 'http://x', models: ['a/b'] } })),
    ).rejects.toThrow('不合法')
    await expect(
      loadConnections(await file('c.json', { deep: { baseURL: 'http://x', models: ['a b'] } })),
    ).rejects.toThrow('不合法')
    await expect(
      loadConnections(await file('c.json', { deep: { models: ['a'] } })),
    ).rejects.toThrow('baseURL 或 options')
    await expect(
      loadConnections(await file('c.json', { deep: { options: 'x', models: ['a'] } })),
    ).rejects.toThrow('options 必须是对象')
  })
})

describe('合并来源', () => {
  it('--provider 变成以 name 为键的一条', async () => {
    const path = await file('p.json', {
      name: 'deep',
      baseURL: 'http://x',
      models: ['a'],
    })
    const table = await connectionTable({ provider: path })
    expect([...table.keys()]).toEqual(['deep'])
    expect(table.get('deep')?.models).toEqual(['a'])
  })

  it('provider 文件缺 name 就拒', async () => {
    const path = await file('p.json', { baseURL: 'http://x', models: ['a'] })
    await expect(connectionTable({ provider: path })).rejects.toThrow('缺 name')
  })

  it('同名被两个来源定义就拒，不静默覆盖', async () => {
    const table = await file('c.json', TABLE)
    const provider = await file('p.json', { name: 'deep', baseURL: 'http://y', models: ['a'] })
    await expect(connectionTable({ connections: table, provider })).rejects.toThrow('重复定义')
  })

  it('环境变量给了空串就当没给', async () => {
    expect((await connectionTable({ connections: '', provider: '' })).size).toBe(0)
  })
})

describe('按节点解析模型', () => {
  it('一次列全所有坏节点，不是挤牙膏', async () => {
    const table = new Map([['deep', { baseURL: 'http://x', models: ['a'] }]])
    const target = graph([node('one'), node('two')])
    const error = await Promise.resolve()
      .then(() => resolveModels(target, table, 'nope/a'))
      .catch((item: unknown) => item)
    expect(error).toBeInstanceOf(ConnectionsError)
    expect((error as Error).message).toMatch(/model\/connection：one/)
    expect((error as Error).message).toMatch(/model\/connection：two/)
  })

  it('连接没提供这个模型就拒', async () => {
    const table = new Map([['deep', { baseURL: 'http://x', models: ['a'] }]])
    expect(() => resolveModels(graph([node('one')]), table, 'deep/b')).toThrow(
      'model/not-offered：one',
    )
  })

  it('没给模型就拒，host 节点不算', async () => {
    const table = new Map([['deep', { baseURL: 'http://x', models: ['a'] }]])
    expect(() =>
      resolveModels(graph([node('one'), node('join', { kind: 'join' })]), table, ''),
    ).toThrow('model/missing：one 没绑定模型')
  })

  it('模型形状不对就拒', async () => {
    expect(() => resolveModels(graph([node('one')]), new Map(), 'deep')).toThrow('model/shape：one')
  })

  it('齐了就把每个 agent 节点都放进表里', () => {
    const table = new Map([['deep', { baseURL: 'http://x', models: ['a'] }]])
    const models = resolveModels(
      graph([node('one'), node('two'), node('join', { kind: 'join' })]),
      table,
      'deep/a',
    )
    expect([...models.entries()]).toEqual([
      [nodeId('one'), 'deep/a'],
      [nodeId('two'), 'deep/a'],
    ])
  })

  it('没给 --model 时按节点绑定，节点没有再落图级默认', () => {
    const table = new Map([
      ['deep', { baseURL: 'http://x', models: ['a', 'b'] }],
      ['fast', { baseURL: 'http://y', models: ['cheap'] }],
    ])
    const models = resolveModels(
      { ...graph([node('one', { model: 'fast/cheap' }), node('two')]), defaultModel: 'deep/a' },
      table,
      undefined,
    )
    expect([...models.entries()]).toEqual([
      [nodeId('one'), 'fast/cheap'],
      [nodeId('two'), 'deep/a'],
    ])
  })

  it('--model 压过节点与图级绑定', () => {
    const table = new Map([
      ['deep', { baseURL: 'http://x', models: ['a'] }],
      ['fast', { baseURL: 'http://y', models: ['cheap'] }],
    ])
    const models = resolveModels(
      { ...graph([node('one', { model: 'fast/cheap' })]), defaultModel: 'fast/cheap' },
      table,
      'deep/a',
    )
    expect(models.get(nodeId('one'))).toBe('deep/a')
  })
})
