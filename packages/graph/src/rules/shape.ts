import { asArray, asRecord } from '../types.ts'
import type { Ctx } from '../types.ts'
import { GRAPH_FIELDS, type FieldSpec } from '../schema/v1.ts'

/**
 * 未知字段是拼写错误的唯一出口。宁可报错，也不静默丢字段。
 * 字段清单来自 `schema/v1.ts`，这里不再抄一份；嵌套层也照查。
 */
function walk(
  ctx: Ctx,
  value: unknown,
  specs: readonly FieldSpec[],
  base: (string | number)[],
): void {
  const holder = asRecord(value)
  if (holder === undefined) return
  const known = new Set(specs.map((spec) => spec.name))

  for (const key of Object.keys(holder)) {
    if (known.has(key)) continue
    ctx.report(
      'shape/unknown-field',
      'error',
      'unknown-field',
      [...base, key],
      `未知字段 \`${key}\``,
      `可用字段：${[...known].join('、')}`,
    )
  }

  for (const spec of specs) {
    const child = holder[spec.name]
    if (child === undefined) continue
    if (spec.fields !== undefined) walk(ctx, child, spec.fields, [...base, spec.name])
    if (spec.items?.kind === 'object') {
      asArray(child).forEach((item, index) => {
        walk(ctx, item, spec.items?.fields ?? [], [...base, spec.name, index])
      })
    }
  }
}

export function unknownFields(ctx: Ctx): void {
  walk(ctx, ctx.raw, GRAPH_FIELDS, [])
}
