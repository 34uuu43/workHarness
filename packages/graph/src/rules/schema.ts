import { isSlug } from '@wh/contracts'
import { asRecord } from '../types.ts'
import type { Ctx } from '../types.ts'
import { GRAPH_FIELDS, LATEST_SCHEMA, MIGRATIONS, type FieldSpec } from '../schema/v1.ts'

/** 与 `contract.ts` 的 `safePath` 同一口径：产物路径不许逃出 `out/`。 */
function safePath(path: string): boolean {
  if (path.length === 0 || path.startsWith('/') || path.startsWith('\\')) return false
  if (/^[a-zA-Z]:/.test(path)) return false
  return !path.split(/[\\/]/).includes('..')
}

const TYPE_TEXT: Readonly<Record<string, string>> = {
  slug: 'slug（小写字母数字与 ._-）',
  text: '字符串',
  string: '字符串',
  model: '`<连接名>/<模型>` 字符串',
  'positive-int': '正整数',
  'non-negative-int': '≥0 的整数',
  boolean: '布尔值',
  'out-path': 'out/ 内的相对路径',
  capability: '能力名字符串',
  object: '映射',
  array: '数组',
}

function typeOk(kind: FieldSpec['kind'], value: unknown): boolean {
  switch (kind) {
    case 'slug':
      return isSlug(value)
    case 'text':
    case 'string':
    case 'model':
    case 'capability':
      return typeof value === 'string'
    case 'out-path':
      return typeof value === 'string' && safePath(value)
    case 'positive-int':
      return typeof value === 'number' && Number.isInteger(value) && value > 0
    case 'non-negative-int':
      return typeof value === 'number' && Number.isInteger(value) && value >= 0
    case 'boolean':
      return typeof value === 'boolean'
    case 'object':
      return asRecord(value) !== undefined
    case 'array':
      return Array.isArray(value)
    default:
      return true
  }
}

/** `{ removed: true }` 是删继承字段的占位，类型检查放行，形状归 version/removed 管。 */
const isRemoved = (value: unknown): boolean => asRecord(value)?.['removed'] === true

/** `when` 不成立时该字段没有意义，跳过内容检查（只查类型）。 */
function active(spec: FieldSpec, holder: Record<string, unknown>): boolean {
  if (spec.when === undefined) return true
  return holder[spec.when.field] === spec.when.equals
}

function walk(
  ctx: Ctx,
  holder: Record<string, unknown>,
  specs: readonly FieldSpec[],
  base: (string | number)[],
): void {
  for (const spec of specs) {
    const value = holder[spec.name]
    if (value === undefined) continue
    if (isRemoved(value)) continue
    const path = [...base, spec.name]

    if (!typeOk(spec.kind, value)) {
      const condition =
        spec.when === undefined ? '' : `（${spec.when.field}: ${spec.when.equals} 时）`
      // `when` 不成立时占位值不再细究，只报类型。
      ctx.report(
        'schema/type',
        'error',
        'bad-type',
        path,
        `${spec.name}${condition}必须是${TYPE_TEXT[spec.kind] ?? spec.kind}`,
        spec.doc,
      )
      continue
    }

    if (!active(spec, holder)) continue

    if (spec.enum !== undefined && !spec.enum.some((item) => item === value)) {
      ctx.report(
        'schema/type',
        'error',
        'bad-enum',
        path,
        `${spec.name} 只能是 ${spec.enum.join(' / ')}`,
        spec.doc,
      )
      continue
    }

    if (spec.kind === 'array' && spec.items !== undefined) {
      const items = value as unknown[]
      items.forEach((item, index) => {
        if (spec.items!.kind === 'object') {
          const record = asRecord(item)
          if (record === undefined) {
            ctx.report(
              'schema/type',
              'error',
              'bad-type',
              [...path, index],
              `${spec.name} 的元素必须是映射`,
              spec.doc,
            )
            return
          }
          walk(ctx, record, spec.items!.fields ?? [], [...path, index])
          return
        }
        if (!typeOk(spec.items!.kind, item)) {
          ctx.report(
            'schema/type',
            'error',
            'bad-type',
            [...path, index],
            `${spec.name} 的元素必须是${TYPE_TEXT[spec.items!.kind] ?? spec.items!.kind}`,
            spec.doc,
          )
        }
      })
    }

    if (spec.kind === 'object') walk(ctx, value as Record<string, unknown>, spec.fields ?? [], path)
  }
}

/**
 * 类型与枚举按表判。必填性归各条规则（表里记 owner），这里只管"写出来的是不是这个形状"。
 * 顺带守住 `schemaVersion` 与迁移器注册表：升版没写迁移器就不许发布。
 */
export function schema(ctx: Ctx): void {
  const graph = asRecord(ctx.raw)
  if (graph === undefined) return

  const declared = graph['schemaVersion']
  if (typeof declared === 'number') {
    if (declared > LATEST_SCHEMA) {
      ctx.report(
        'schema/version',
        'error',
        'bad-schema',
        ['schemaVersion'],
        `schemaVersion ${declared} 高于本程序支持的 ${LATEST_SCHEMA}`,
        '升级 harness，或把 schemaVersion 改回来',
      )
    } else {
      for (let next = declared + 1; next <= LATEST_SCHEMA; next += 1) {
        if (MIGRATIONS[next] === undefined) {
          ctx.report(
            'schema/version',
            'error',
            'bad-schema',
            ['schemaVersion'],
            `缺 v${next - 1}→v${next} 的迁移器`,
            '在 schema/v1.ts 的 MIGRATIONS 里补一条',
          )
        }
      }
    }
  }

  walk(ctx, graph, GRAPH_FIELDS, [])
}
