import { asRecord, asString } from '../types.ts'
import type { Ctx } from '../types.ts'
import { parseExtends } from '../version.ts'

/**
 * `extends` 的格式与可解析性。合并期（有 graphs 根）已做完整校验，
 * 这里只在没给根时兜格式，保证内联 lint 也能立刻发现拼错。
 */
export function version(ctx: Ctx): void {
  if (ctx.resolved) return
  const graph = asRecord(ctx.raw)
  if (graph === undefined) return
  const text = asString(graph['extends'])
  if (text === undefined) return

  const parsed = parseExtends(text)
  if (typeof parsed === 'string') {
    ctx.report('version/extends', 'error', 'bad-extends', ['extends'], parsed)
    return
  }
  ctx.report(
    'version/extends',
    'warn',
    'extends-unresolved',
    ['extends'],
    `这里没有 graphs 根，\`extends\` 按未合并处理（应为 ${parsed.id}@${parsed.version}）`,
    '给 lint 传 graphs 根，或直接用 `harness graph lint`',
  )
}
