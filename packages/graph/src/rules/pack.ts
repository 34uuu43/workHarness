import { MAX_INBOX_BYTES, MAX_INBOX_FILES, normalizeAlias } from '@wh/contracts'
import { asArray, asRecord, asString } from '../types.ts'
import type { Ctx } from '../types.ts'

/** 静态期没有真实文件，只能按声明估算。估算值原样写进 detail，不假装精确。 */
const UNKNOWN_BYTES = 32 * 1024

function estimateOf(ctx: Ctx, path: string | undefined): number {
  if (path === undefined) return UNKNOWN_BYTES
  for (const raw of asArray(asRecord(ctx.raw)?.['nodes'])) {
    for (const output of asArray(asRecord(raw)?.['outputs'])) {
      const record = asRecord(output)
      if (asString(record?.['path']) !== path) continue
      const max = record?.['maxBytes']
      return typeof max === 'number' ? max : UNKNOWN_BYTES
    }
  }
  return UNKNOWN_BYTES
}

/** 没写 `as` 时的落点名推导，与运行期 `pack.ts` 同一套规则。 */
export function derivedAlias(
  kind: string | undefined,
  path: string | undefined,
  from: Record<string, unknown> | undefined,
): string | undefined {
  const name = asString(from?.['name'])
  if (kind === 'graph') return name === undefined ? undefined : `${name}.md`
  if (kind === 'node')
    return path === undefined ? undefined : (path.split(/[/\\]/).pop() ?? undefined)
  return undefined
}

function inboxOf(ctx: Ctx, index: number, node: Record<string, unknown>): void {
  const inputs = asArray(node['inputs'])
  if (inputs.length === 0) return

  let bytes = 0
  const aliases = new Map<string, number>()
  let derivedAliases = 0

  inputs.forEach((raw, inputIndex) => {
    const input = asRecord(raw)
    const from = asRecord(input?.['from'])
    const path = asString(from?.['path'])
    bytes += estimateOf(ctx, path)

    // 落点名与运行期同一套推导：图入参补 `.md`，节点产物取文件名。
    // 推导得出来就一起查冲突，查不出来（字段残缺）才留给运行期。
    const explicit = asString(input?.['as'])
    if (explicit === undefined) derivedAliases += 1
    const rawAlias = explicit ?? derivedAlias(asString(from?.['kind']), path, from)
    if (rawAlias === undefined) return
    const alias = normalizeAlias(rawAlias)
    const previous = aliases.get(alias)
    if (previous !== undefined) {
      ctx.report(
        'pack/alias',
        'error',
        'alias-collision',
        ['nodes', index, 'inputs', inputIndex, 'as'],
        `落点名 \`${alias}\` 与第 ${previous + 1} 条输入冲突，会互相覆盖`,
        '给其中一条换个 as',
      )
    } else {
      aliases.set(alias, inputIndex)
    }
  })

  if (derivedAliases >= 2) {
    ctx.report(
      'pack/alias',
      'warn',
      'alias-derived',
      ['nodes', index, 'inputs'],
      `${derivedAliases} 条输入没写 as，落点名按源文件名推导（同名会判冲突）`,
      '显式写 as',
    )
  }

  if (inputs.length > MAX_INBOX_FILES) {
    ctx.report(
      'pack/size',
      'error',
      'too-many-files',
      ['nodes', index, 'inputs'],
      `输入包 ${inputs.length} 个文件，超过上限 ${MAX_INBOX_FILES}`,
      '让父节点做取舍，别整目录灌进来',
    )
  }

  if (bytes > MAX_INBOX_BYTES) {
    ctx.report(
      'pack/size',
      'error',
      'too-many-bytes',
      ['nodes', index, 'inputs'],
      `输入包估计 ${Math.round(bytes / 1024)} KB，超过上限 ${Math.round(MAX_INBOX_BYTES / 1024)} KB`,
      '给大产物加 maxBytes 或拆分节点',
      { files: inputs.length, bytes, estimated: true },
    )
  }
}

export function pack(ctx: Ctx): void {
  asArray(asRecord(ctx.raw)?.['nodes']).forEach((raw, index) => {
    const node = asRecord(raw)
    if (node === undefined) return
    inboxOf(ctx, index, node)
  })
}
