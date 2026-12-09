import { asArray, asRecord } from '../types.ts'
import type { Ctx } from '../types.ts'

const GRAPH_FIELDS = new Set([
  'id',
  'version',
  'extends',
  'schemaVersion',
  'title',
  'description',
  'trigger',
  'concurrency',
  'inputs',
  'nodes',
  'onFailure',
  'budget',
])

const NODE_FIELDS = new Set([
  'id',
  'kind',
  'parent',
  'contract',
  'inputs',
  'outputs',
  'share',
  'needs',
  'gate',
  'budget',
  'retry',
  'executor',
  'requires',
  'tool',
])

/**
 * 未知字段是拼写错误的唯一出口。宁可报错，也不静默丢字段。
 */
export function unknownFields(ctx: Ctx): void {
  const graph = asRecord(ctx.raw)
  if (graph === undefined) return

  for (const key of Object.keys(graph)) {
    if (GRAPH_FIELDS.has(key)) continue
    ctx.report(
      'shape/unknown-field',
      'error',
      'unknown-field',
      [key],
      `未知字段 \`${key}\``,
      `可用字段：${[...GRAPH_FIELDS].join('、')}`,
    )
  }

  asArray(graph['nodes']).forEach((raw, index) => {
    const node = asRecord(raw)
    if (node === undefined) return
    for (const key of Object.keys(node)) {
      if (NODE_FIELDS.has(key)) continue
      ctx.report(
        'shape/unknown-field',
        'error',
        'unknown-field',
        ['nodes', index, key],
        `未知字段 \`${key}\``,
        `可用字段：${[...NODE_FIELDS].join('、')}`,
      )
    }
  })
}
