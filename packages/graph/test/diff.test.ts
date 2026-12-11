import { describe, expect, it } from 'vitest'
import type { GraphDef } from '@wh/contracts'
import { diffGraphs, formatDiff } from '../src/diff.ts'

type Node = GraphDef['nodes'][number]

const node = (id: string, extra: Record<string, unknown> = {}): Node =>
  ({
    id,
    kind: 'agent',
    executor: 'opencode-acp',
    outputs: [{ path: 'summary.md', mediaType: 'text/markdown' }],
    contract: { objective: '写', format: 'markdown', boundaries: ['别编'] },
    ...extra,
  }) as unknown as Node

const graph = (extra: Record<string, unknown> = {}): GraphDef =>
  ({
    id: 'demo',
    version: 1,
    schemaVersion: 1,
    defaultModel: 'deep/m',
    title: '标题',
    trigger: { kind: 'manual' },
    concurrency: { maxConcurrentSessions: 1, sharedLevel: 'serial' },
    onFailure: 'abort',
    budget: { tokens: 1000, wallMs: 1000, diskBytes: 100000 },
    nodes: [node('root')],
    ...extra,
  }) as unknown as GraphDef

const kinds = (a: GraphDef, b: GraphDef) =>
  diffGraphs(a, b).map((item) => `${item.layer}:${item.kind}`)

describe('三层 diff', () => {
  it('同一份内容为空，键序不影响', () => {
    const a = graph()
    const b = graph()
    expect(diffGraphs(a, b)).toEqual([])
    const renamed = { ...a, id: 'y' as GraphDef['id'] }
    expect(diffGraphs(renamed, { ...b, id: 'y' as GraphDef['id'] })).toEqual([])
  })

  it('图级字段归图层，不混进节点', () => {
    const items = diffGraphs(graph(), graph({ trigger: { kind: 'cron', cron: '0 * * * *' } }))
    expect(items.every((item) => item.layer === 'graph' && item.kind === 'trigger')).toBe(true)
    expect(items.map((item) => item.path)).toContain('trigger.kind')
  })

  it('节点增删各自成条，带 id', () => {
    const added = diffGraphs(graph(), graph({ nodes: [node('root'), node('extra')] }))
    expect(added).toMatchObject([{ layer: 'node', kind: 'node-add', node: 'extra' }])
    expect(added[0]?.path).toBe('nodes[1].id')

    const gone = diffGraphs(graph(), graph({ nodes: [] }))
    expect(gone).toMatchObject([{ layer: 'node', kind: 'node-remove', node: 'root' }])
  })

  it('模型改动归 model，图级与节点级都算', () => {
    const nodeModel = diffGraphs(
      graph(),
      graph({ nodes: [{ ...node('root'), model: 'fast/cheap' }] }),
    )
    expect(nodeModel).toMatchObject([
      { layer: 'field', path: 'nodes[0].model', kind: 'model', node: 'root' },
    ])
    const graphModel = diffGraphs(graph(), graph({ defaultModel: 'fast/cheap' }))
    expect(graphModel).toMatchObject([{ layer: 'graph', path: 'defaultModel', kind: 'model' }])
  })

  it('节点内字段按类别取名，路径带下标', () => {
    const items = diffGraphs(
      graph(),
      graph({
        nodes: [
          node('root', {
            kind: 'tool',
            contract: { objective: '改', format: 'markdown', boundaries: ['别编'] },
            outputs: [{ path: 'summary.md', mediaType: 'text/markdown', maxBytes: 10 }],
            budget: { tokens: 10, wallMs: 1000, diskBytes: 1000 },
          }),
        ],
      }),
    )
    expect(items.map((item) => item.kind)).toEqual(
      expect.arrayContaining(['kind-change', 'prompt', 'output', 'budget']),
    )
    expect(items.find((item) => item.kind === 'prompt')?.path).toBe('nodes[0].contract.objective')
    expect(items.every((item) => item.layer === 'field')).toBe(true)
  })

  it('输入的 from 变是 edge，增删一条输入是 input', () => {
    const withInput = (from: string) =>
      graph({
        nodes: [
          node('root'),
          node('a', {
            needs: ['root'],
            inputs: [{ from: { kind: 'node', node: 'root', path: from } }],
          }),
        ],
      })
    expect(kinds(withInput('summary.md'), withInput('other.md'))).toContain('field:edge')

    const swapped = graph({
      nodes: [node('root'), node('a', { needs: ['root'], inputs: [] })],
    })
    expect(kinds(withInput('summary.md'), swapped)).toContain('field:input')
  })

  it('纯文本层给人看的格式分段', () => {
    const text = formatDiff(diffGraphs(graph(), graph({ title: '别的' })))
    expect(text).toContain('[图级]')
    expect(text).toContain('title')
    expect(formatDiff([])).toBe('无差异')
  })
})
