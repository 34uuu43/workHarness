import { asArray, asRecord, asString } from '../types.ts'
import type { Ctx } from '../types.ts'
import { parseExtends } from '../version.ts'

/**
 * `extends` 的格式与可解析性。合并期（有 graphs 根）已做完整校验，
 * 这里只在没给根时兜格式，保证内联 lint 也能立刻发现拼错。
 * `removed` 只看本文件：合并后活着的节点会把该键摘掉。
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

/**
 * 删除语法：整节点写 `{ id, removed: true }`，删父版继承来的字段写 `field: { removed: true }`。
 * 两者都只能出现在带 `extends` 的版本里，且占位对象只认 `removed` 一个键。
 */
function removed(ctx: Ctx): void {
  const graph = asRecord(ctx.own)
  if (graph === undefined) return
  const extendsText = asString(graph['extends'])

  /** 字段占位：只要看到 `removed` 键就当占位，不再往下钻。 */
  const marker = (
    value: unknown,
    at: (string | number)[],
    allowed: readonly string[] = [],
  ): void => {
    const record = asRecord(value)
    if (record === undefined || record['removed'] === undefined) return

    if (record['removed'] !== true) {
      ctx.report(
        'version/removed',
        'warn',
        'removed-not-true',
        [...at, 'removed'],
        `\`removed\` 写的是 ${String(record['removed'])}，只有 true 才删`,
        '不删就去掉这个键',
      )
      return
    }

    if (extendsText === undefined) {
      ctx.report(
        'version/removed',
        'error',
        'removed-without-extends',
        [...at, 'removed'],
        '`removed: true` 只能用在带 `extends` 的版本里',
        '先把这一版改成继承父版',
      )
    }

    const extra = Object.keys(record).filter((key) => key !== 'removed' && !allowed.includes(key))
    if (extra.length > 0) {
      ctx.report(
        'version/removed',
        'error',
        'removed-extra',
        at,
        `\`removed: true\` 的占位只认 \`removed\`，这里还写了 ${extra.map((key) => `\`${key}\``).join('、')}`,
        '删掉的东西不会被读，把这些键去掉更清楚',
      )
    }
  }

  /** 数组整体替换，元素上的 `removed` 不会删父版对应项，只能算写错。 */
  const scan = (value: unknown, at: (string | number)[]): void => {
    const record = asRecord(value)
    if (record === undefined) {
      if (Array.isArray(value)) {
        value.forEach((item, index) => {
          if (asRecord(item)?.['removed'] !== undefined) {
            ctx.report(
              'version/removed',
              'error',
              'removed-in-array',
              [...at, index],
              '数组整体替换，元素里的 `removed` 不生效',
              '要删数组元素就在子版把整个数组重写',
            )
          }
        })
      }
      return
    }
    if (record['removed'] !== undefined) {
      marker(record, at)
      return
    }
    for (const [key, child] of Object.entries(record)) scan(child, [...at, key])
  }

  for (const [key, value] of Object.entries(graph)) {
    if (key === 'nodes') continue
    scan(value, [key])
  }

  asArray(graph['nodes']).forEach((item, index) => {
    const node = asRecord(item)
    if (node === undefined) return

    if (node['removed'] !== undefined) {
      marker(node, ['nodes', index], ['id'])
      return
    }

    for (const [key, value] of Object.entries(node)) {
      if (key === 'id') continue
      scan(value, ['nodes', index, key])
    }
  })
}
