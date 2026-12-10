import { asArray, asRecord, asString } from '../types.ts'
import type { Ctx } from '../types.ts'
import { parseExtends } from '../version.ts'

/**
 * `extends` 的格式与可解析性。合并期（有 graphs 根）已做完整校验，
 * 这里只在没给根时兜格式，保证内联 lint 也能立刻发现拼错。
 * `removed: true` 只看本文件：合并后活着的节点会把该键摘掉。
 */
export function version(ctx: Ctx): void {
  removed(ctx)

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

/** 删除语法：只有带 `extends` 才谈得上删父版，且为真时除 `id` 外一律不认。 */
function removed(ctx: Ctx): void {
  const graph = asRecord(ctx.own)
  if (graph === undefined) return
  const extendsText = asString(graph['extends'])

  asArray(graph['nodes']).forEach((item, index) => {
    const node = asRecord(item)
    if (node === undefined || node['removed'] === undefined) return

    if (node['removed'] !== true) {
      ctx.report(
        'version/removed',
        'warn',
        'removed-not-true',
        ['nodes', index, 'removed'],
        `\`removed\` 写的是 ${String(node['removed'])}，只有 true 才删`,
        '不删就去掉这个键',
      )
      return
    }

    if (extendsText === undefined) {
      ctx.report(
        'version/removed',
        'error',
        'removed-without-extends',
        ['nodes', index, 'removed'],
        '`removed: true` 只能用在带 `extends` 的版本里',
        '先把这一版改成继承父版',
      )
    }

    const extra = Object.keys(node).filter((key) => key !== 'id' && key !== 'removed')
    if (extra.length > 0) {
      ctx.report(
        'version/removed',
        'error',
        'removed-extra',
        ['nodes', index],
        `\`removed: true\` 的节点只认 \`id\`，这里还写了 ${extra.map((key) => `\`${key}\``).join('、')}`,
        '删掉的节点不会被读，把这些键去掉更清楚',
      )
    }
  })
}
