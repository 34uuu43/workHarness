import { normalizeAlias } from '@wh/contracts'
import { asArray, asRecord, asString } from '../types.ts'
import { derivedAlias } from './pack.ts'
import type { Ctx } from '../types.ts'

const MENTION = /inbox\/[A-Za-z0-9._\-/]+/g

function textOf(node: Record<string, unknown>): string {
  const contract = asRecord(node['contract'])
  if (contract === undefined) return ''
  const parts: string[] = []
  for (const field of ['objective', 'format'] as const) {
    const value = asString(contract[field])
    if (value !== undefined) parts.push(value)
  }
  for (const boundary of asArray(contract['boundaries'])) {
    const value = asString(boundary)
    if (value !== undefined) parts.push(value)
  }
  return parts.join('\n')
}

/**
 * 文本层只告警：正文提到的东西包里没有，八成是父节点忘了递。
 * 启发式，不当硬门槛。
 */
export function text(ctx: Ctx): void {
  asArray(asRecord(ctx.raw)?.['nodes']).forEach((raw, index) => {
    const node = asRecord(raw)
    if (node === undefined) return

    const inputs = asArray(node['inputs'])
    const aliases = new Set<string>()
    for (const input of inputs) {
      const record = asRecord(input)
      const from = asRecord(record?.['from'])
      const alias =
        asString(record?.['as']) ??
        derivedAlias(asString(from?.['kind']), asString(from?.['path']), from)
      if (alias !== undefined) aliases.add(`inbox/${normalizeAlias(alias)}`)
    }

    const body = textOf(node)
    const mentioned = new Set(body.match(MENTION) ?? [])

    for (const path of mentioned) {
      if (!aliases.has(path)) {
        ctx.report(
          'text/mention',
          'warn',
          'mention-not-packed',
          ['nodes', index, 'contract'],
          `契约提到 \`${path}\`，但输入包里没有这个落点`,
          '加一条对应的 inputs，或改掉正文',
        )
      }
    }

    for (const alias of aliases) {
      if (!mentioned.has(alias)) {
        ctx.report(
          'text/mention',
          'warn',
          'packed-not-mentioned',
          ['nodes', index, 'inputs'],
          `输入 \`${alias}\` 声明了但契约正文从未提到`,
          '父节点可能白递了，或正文漏写',
        )
      }
    }
  })
}
