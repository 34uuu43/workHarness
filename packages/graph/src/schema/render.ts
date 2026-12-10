import { GRAPH_FIELDS, type FieldSpec } from '../schema/v1.ts'

export interface FlatField {
  readonly path: string
  readonly kind: string
  readonly required: boolean
  readonly values?: readonly (string | number)[]
  readonly when?: { readonly field: string; readonly equals: string }
  readonly owner: string
  readonly why?: string
  readonly doc: string
}

/** 展平成 `nodes[].contract.objective` 这种路径，供文档与 JSON 共用。 */
export function flatten(specs: readonly FieldSpec[] = GRAPH_FIELDS, base = ''): FlatField[] {
  const out: FlatField[] = []
  for (const spec of specs) {
    const path = base === '' ? spec.name : `${base}.${spec.name}`
    out.push({
      path,
      kind: spec.kind,
      required: spec.required === true,
      ...(spec.enum === undefined ? {} : { values: spec.enum }),
      ...(spec.when === undefined ? {} : { when: spec.when }),
      owner: spec.owner,
      ...(spec.why === undefined ? {} : { why: spec.why }),
      doc: spec.doc,
    })

    if (spec.items !== undefined) {
      const element = `${path}[]`
      out.push({
        path: element,
        kind: spec.items.kind,
        required: false,
        ...(spec.items.enum === undefined ? {} : { values: spec.items.enum }),
        owner: spec.items.owner,
        ...(spec.items.why === undefined ? {} : { why: spec.items.why }),
        doc: spec.items.doc,
      })
      if (spec.items.fields !== undefined) out.push(...flatten(spec.items.fields, element))
    }
    if (spec.fields !== undefined) out.push(...flatten(spec.fields, path))
  }
  return out
}

const cell = (text: string): string => text.replace(/\|/g, '\\|').replace(/\n/g, ' ')

export function renderMarkdown(): string {
  const rows = flatten().map((item) => {
    const values = item.values === undefined ? '' : item.values.join(' / ')
    const owner = item.owner === 'passthrough' ? `透传（${item.why ?? '—'}）` : item.owner
    return `| \`${item.path}\` | ${item.kind} | ${item.required ? '是' : '否'} | ${cell(values)} | ${owner} | ${cell(item.doc)} |`
  })

  return [
    '# 图 DSL schema v1',
    '',
    '> 本文件由 `pnpm schema:doc` 从 `packages/graph/src/schema/v1.ts` 生成，别手改；CI 会比对。',
    '>',
    '> 「校验方」是负责这条字段的 lint 规则；`透传` 表示现在只做类型检查或不校验，理由写在同一列。',
    '',
    '| 路径 | 类型 | 必填 | 取值 | 校验方 | 说明 |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows,
    '',
  ].join('\n')
}

export function renderJson(): string {
  const fields = flatten().map((item) => ({
    path: item.path,
    kind: item.kind,
    required: item.required,
    ...(item.values === undefined ? {} : { values: item.values }),
    ...(item.when === undefined ? {} : { when: item.when }),
    owner: item.owner,
    ...(item.why === undefined ? {} : { why: item.why }),
    doc: item.doc,
  }))
  return `${JSON.stringify({ schemaVersion: 1, fields }, null, 2)}\n`
}
