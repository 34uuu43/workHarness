import { MAX_INBOX_BYTES, MAX_INBOX_FILES } from '@wh/contracts'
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

function inboxOf(ctx: Ctx, index: number, node: Record<string, unknown>): void {
  const inputs = asArray(node['inputs'])
  if (inputs.length === 0) return

  let bytes = 0
  const aliases = new Map<string, number>()
  let missingAliases = 0

  inputs.forEach((raw, inputIndex) => {
    const input = asRecord(raw)
    const path = asString(asRecord(input?.['from'])?.['path'])
    bytes += estimateOf(ctx, path)

    // 没写 as 时由源文件名决定，静态期无法完全确认，只统计能确认的冲突。
    const alias = asString(input?.['as'])
    if (alias === undefined) {
      missingAliases += 1
      return
    }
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

  if (missingAliases >= 2) {
    ctx.report(
      'pack/alias',
      'warn',
      'alias-derived',
      ['nodes', index, 'inputs'],
      `${missingAliases} 条输入没写 as，落点名由源文件名决定，静态期查不出冲突`,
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
