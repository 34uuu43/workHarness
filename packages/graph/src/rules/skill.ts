import { isExtensionName } from '@wh/contracts'
import { asArray, asRecord, asString } from '../types.ts'
import type { Ctx } from '../types.ts'

/**
 * 执行器 → 它声明支持的能力，只在 lint 里做静态判断。
 * 不认识执行器就透传（执行器是运行期注册的，lint 不读注册表）。
 * 已知条目的能力必须与执行器 `capabilities()` 对齐，改一边记得改另一边。
 */
const EXECUTOR_CAPABILITIES: Readonly<Record<string, readonly string[]>> = {
  'opencode-acp': ['stream', 'tools', 'skills', 'resume', 'cancel', 'sandbox'],
  // 测试替身，用来钉住"已知执行器但没有 skills"这条分支。
  stub: ['stream'],
}

/** 安装名形状：与 `install` 同规（小写字母/数字/短横线，≤40，`wh` 前缀保留）。 */
const nameOf = (value: unknown): string | undefined => {
  const name = asString(value)
  if (name === undefined) return undefined
  if (name === 'wh' || name.startsWith('wh-')) return undefined
  return isExtensionName(name) ? name : undefined
}

/**
 * `skills` 只在 agent 节点上有意义，逐条验名字与重复，并核对执行器能力。
 * 装没装、哈希对不对 lint 看不到（不读 `data/`），归运行期 `skill-not-found` / `skill-drift`。
 */
export function skill(ctx: Ctx): void {
  const graph = asRecord(ctx.raw)
  if (graph === undefined) return

  asArray(graph['nodes']).forEach((item, index) => {
    const node = asRecord(item)
    if (node === undefined) return
    const declared = node['skills']
    if (declared === undefined) return

    if (node['kind'] !== 'agent') {
      ctx.report(
        'skill/not-agent',
        'error',
        'skill-not-agent',
        ['nodes', index, 'skills'],
        '只有 agent 节点能挂 skills；join / tool 不上会话',
      )
      return
    }

    const list = asArray(declared)
    const seen = new Set<string>()
    list.forEach((raw, at) => {
      const name = nameOf(raw)
      if (name === undefined) {
        ctx.report(
          'skill/shape',
          'error',
          'bad-skill',
          ['nodes', index, 'skills', at],
          `\`${asString(raw) ?? String(raw)}\` 不是合法的 skill 名`,
          '小写字母/数字/短横线，≤40，`wh` 前缀保留给宿主',
        )
        return
      }
      if (seen.has(name)) {
        ctx.report(
          'skill/duplicate',
          'error',
          'duplicate-skill',
          ['nodes', index, 'skills', at],
          `skill \`${name}\` 在同一节点写了两次`,
        )
        return
      }
      seen.add(name)
    })

    if (list.length === 0) return
    const executor = asString(node['executor'])
    if (executor === undefined) return
    const known = EXECUTOR_CAPABILITIES[executor]
    if (known !== undefined && !known.includes('skills')) {
      ctx.report(
        'skill/capability',
        'error',
        'skill-capability',
        ['nodes', index, 'skills'],
        `执行器 \`${executor}\` 没有 skills 能力，挂不上 skill`,
      )
    }
  })
}
