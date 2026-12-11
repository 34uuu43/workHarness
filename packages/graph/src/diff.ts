import type { GraphDef } from '@wh/contracts'
import { canonical } from './version.ts'
import { asRecord, pathText } from './types.ts'

/** diff 分类即迁移条目的 `kind`，两边共用一套词。 */
export type DiffKind =
  | 'node-add'
  | 'node-remove'
  | 'prompt'
  | 'output'
  | 'input'
  | 'edge'
  | 'budget'
  | 'gate'
  | 'retry'
  | 'executor'
  | 'model'
  | 'kind-change'
  | 'text'
  | 'trigger'
  | 'concurrency'
  | 'graph-budget'
  | 'graph-input'
  | 'meta'

export type DiffLayer = 'graph' | 'node' | 'field'

/** 全部 kind；迁移文件只许用这套词。 */
export const DIFF_KINDS: ReadonlySet<DiffKind> = new Set<DiffKind>([
  'node-add',
  'node-remove',
  'prompt',
  'output',
  'input',
  'edge',
  'budget',
  'gate',
  'retry',
  'executor',
  'model',
  'kind-change',
  'text',
  'trigger',
  'concurrency',
  'graph-budget',
  'graph-input',
  'meta',
])

export interface DiffItem {
  readonly layer: DiffLayer
  /** 规范化路径：节点写成它在**自己那一侧**的下标。 */
  readonly path: string
  readonly kind: DiffKind
  readonly node?: string
  readonly before?: unknown
  readonly after?: unknown
}

const GRAPH_KIND: Readonly<Record<string, DiffKind>> = {
  trigger: 'trigger',
  concurrency: 'concurrency',
  budget: 'graph-budget',
  inputs: 'graph-input',
  onFailure: 'meta',
  title: 'text',
  description: 'text',
  defaultModel: 'model',
}

const NODE_KIND: Readonly<Record<string, DiffKind>> = {
  contract: 'prompt',
  inputs: 'input',
  outputs: 'output',
  needs: 'edge',
  budget: 'budget',
  gate: 'gate',
  retry: 'retry',
  executor: 'executor',
  model: 'model',
  kind: 'kind-change',
}

const nodeKind = (key: string): DiffKind => NODE_KIND[key] ?? 'meta'

/** 数组里逐个比对：元素增删用字段主类，元素内部按边/产物细分。 */
function walk(
  before: unknown,
  after: unknown,
  path: readonly (string | number)[],
  kind: DiffKind,
  layer: DiffLayer,
  node: string | undefined,
  out: DiffItem[],
): void {
  const left = canonical(before)
  const right = canonical(after)
  if (left === right) return

  const a = asRecord(before)
  const b = asRecord(after)
  if (a !== undefined && b !== undefined) {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()
    for (const key of keys) {
      const next = layer === 'node' ? nodeKind(key) : kind
      const nextPath = [...path, key]
      const hasA = key in a
      const hasB = key in b
      if (!hasA || !hasB) {
        out.push({
          layer,
          path: pathText(nextPath),
          kind: next,
          ...(node === undefined ? {} : { node }),
          ...(hasA ? { before: a[key] } : {}),
          ...(hasB ? { after: b[key] } : {}),
        })
        continue
      }
      walk(a[key], b[key], nextPath, next, layer, node, out)
    }
    return
  }

  if (Array.isArray(before) && Array.isArray(after)) {
    const leaf = kind === 'input' ? 'edge' : kind
    const size = Math.max(before.length, after.length)
    for (let index = 0; index < size; index += 1) {
      const nextPath = [...path, index]
      if (index >= before.length || index >= after.length) {
        out.push({
          layer,
          path: pathText(nextPath),
          kind,
          ...(node === undefined ? {} : { node }),
          ...(index < before.length ? { before: before[index] } : {}),
          ...(index < after.length ? { after: after[index] } : {}),
        })
        continue
      }
      walk(before[index], after[index], nextPath, leaf, layer, node, out)
    }
    return
  }

  out.push({
    layer,
    path: pathText(path),
    kind,
    ...(node === undefined ? {} : { node }),
    before,
    after,
  })
}

const ids = (graph: GraphDef): string[] => graph.nodes.map((node) => node.id)

/**
 * 三层差异：图级字段、节点增删、节点内字段。共用 `canonical` 判等，
 * 所以键序不影响结果。空数组表示两版完全一致。
 */
export function diffGraphs(before: GraphDef, after: GraphDef): DiffItem[] {
  const out: DiffItem[] = []
  const a = before as unknown as Record<string, unknown>
  const b = after as unknown as Record<string, unknown>

  const graphKeys = [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .filter((key) => key !== 'nodes')
    .sort()
  for (const key of graphKeys) {
    const kind = GRAPH_KIND[key] ?? 'meta'
    if (!(key in a)) {
      out.push({ layer: 'graph', path: key, kind, after: b[key] })
      continue
    }
    if (!(key in b)) {
      out.push({ layer: 'graph', path: key, kind, before: a[key] })
      continue
    }
    walk(a[key], b[key], [key], kind, 'graph', undefined, out)
  }

  const beforeIds = ids(before)
  const afterIds = ids(after)
  for (const [index, id] of beforeIds.entries()) {
    if (afterIds.includes(id)) continue
    out.push({ layer: 'node', path: `nodes[${index}]`, kind: 'node-remove', node: id })
  }
  for (const [index, id] of afterIds.entries()) {
    if (beforeIds.includes(id)) continue
    // 加节点用 `.id` 收尾：同一位置又删又加（改名）时两条路径不会撞。
    out.push({ layer: 'node', path: `nodes[${index}].id`, kind: 'node-add', node: id })
  }

  for (const [index, node] of before.nodes.entries()) {
    const other = after.nodes.find((item) => item.id === node.id)
    if (other === undefined) continue
    const left = node as unknown as Record<string, unknown>
    const right = other as unknown as Record<string, unknown>
    const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])]
      .filter((key) => key !== 'id')
      .sort()
    for (const key of keys) {
      const kind = nodeKind(key)
      const path = ['nodes', index, key] as const
      if (!(key in left)) {
        out.push({
          layer: 'field',
          path: pathText(path),
          kind,
          node: node.id,
          after: right[key],
        })
        continue
      }
      if (!(key in right)) {
        out.push({
          layer: 'field',
          path: pathText(path),
          kind,
          node: node.id,
          before: left[key],
        })
        continue
      }
      walk(left[key], right[key], path, kind, 'field', node.id, out)
    }
  }

  return out
}

const short = (value: unknown): string => {
  const text = typeof value === 'string' ? value : canonical(value)
  return text.length > 60 ? `${text.slice(0, 57)}...` : text
}

/** 人读的三层报告。 */
export function formatDiff(items: readonly DiffItem[]): string {
  if (items.length === 0) return '无差异'
  const lines: string[] = []
  const layer = (name: string, of: DiffLayer): void => {
    const hit = items.filter((item) => item.layer === of)
    if (hit.length === 0) return
    lines.push(`[${name}]`)
    for (const item of hit) {
      if (item.kind === 'node-add') lines.push(`  + ${item.node}  ${item.path}`)
      else if (item.kind === 'node-remove') lines.push(`  - ${item.node}  ${item.path}`)
      else {
        const arrow =
          'before' in item && 'after' in item
            ? `${short(item.before)} → ${short(item.after)}`
            : 'before' in item
              ? `删 ${short(item.before)}`
              : `加 ${short(item.after)}`
        lines.push(`  ${item.path}  ${item.kind}  ${arrow}`)
      }
    }
  }
  layer('图级', 'graph')
  layer('节点', 'node')
  layer('节点内', 'field')
  return lines.join('\n')
}
