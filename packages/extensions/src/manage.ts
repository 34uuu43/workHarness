import { HOST_PLUGIN_TOOL, HOST_SKILL_TOOL, isExtensionName, type Tool } from '@wh/contracts'

import { ExtensionError, sourceText } from './errors.ts'
import type { PluginHost, PluginView } from './host.ts'
import { install, list, remove } from './install.ts'
import type { ExtensionKind } from './layout.ts'
import type { ToolRegistry } from './tools.ts'

/** 自装工具的单次上限：安装含拷贝与激活，给足 300 秒硬顶。 */
export const WH_TOOL_TIMEOUT_MS = 300_000

const short = (sha: string): string => sha.slice(0, 12)

const PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['install', 'list', 'remove'] },
    name: { type: 'string', description: '扩展名（install/remove 必填）' },
    path: { type: 'string', description: '本地来源目录，必须是绝对路径' },
    spec: { type: 'string', description: 'npm 来源 name@精确版本' },
    allowDrift: { type: 'boolean', description: '内容或来源变了也重钉' },
  },
  required: ['action'],
  additionalProperties: false,
}

/** 宿主给管理工具的最小能力；CLI 没有宿主，但管理工具只在 kernel 里注册。 */
export interface ManageHost {
  load(name: string): Promise<void>
  detach(name: string): Promise<readonly string[]>
  status(name: string): PluginView | undefined
}

export interface ManageOptions {
  readonly dataRoot: string
  readonly host?: ManageHost
}

const text = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ExtensionError('manage-args', `缺参数 \`${field}\``)
  }
  return value.trim()
}

const nameOf = (args: Record<string, unknown>): string => {
  const name = text(args['name'], 'name')
  if (!isExtensionName(name)) throw new ExtensionError('manage-args', `名字不合法：${name}`)
  return name
}

const action = (args: Record<string, unknown>): string => text(args['action'], 'action')

async function doInstall(
  options: ManageOptions,
  kind: ExtensionKind,
  args: Record<string, unknown>,
): Promise<string> {
  const name = nameOf(args)
  const path = typeof args['path'] === 'string' ? args['path'] : undefined
  const spec = typeof args['spec'] === 'string' ? args['spec'] : undefined
  if (path === undefined && spec === undefined) {
    throw new ExtensionError(
      'manage-args',
      'install 要给 `path`（绝对目录）或 `spec`（npm 精确版本）',
    )
  }
  if (path !== undefined && spec !== undefined) {
    throw new ExtensionError('manage-args', 'install 的 `path` 与 `spec` 只能给一个')
  }
  const result = await install({
    dataRoot: options.dataRoot,
    kind,
    name,
    ...(path === undefined ? {} : { path }),
    ...(spec === undefined ? {} : { npm: spec }),
    ...(args['allowDrift'] === true ? { allowDrift: true } : {}),
  })
  const head = result.duplicate
    ? `已在安装根（同来源同哈希，未重复拷贝）：${name}@${result.version}`
    : `${result.repinned ? '已重钉' : '已安装'} ${kind} ${name}@${result.version} ${short(result.treeSha)}`
  if (kind !== 'plugin' || options.host === undefined) return `${head}；下次起会话生效。`
  try {
    await options.host.load(name)
    return `${head}；已装载，下一个节点可用。`
  } catch (error) {
    return `${head}；装载失败：${(error as Error).message}（lock 已写，修好后热加载会重试）`
  }
}

async function doRemove(
  options: ManageOptions,
  kind: ExtensionKind,
  args: Record<string, unknown>,
): Promise<string> {
  const name = nameOf(args)
  const host = options.host
  const result = await remove(
    options.dataRoot,
    kind,
    name,
    host === undefined ? {} : { detach: (target) => host.detach(target) },
  )
  const head = result.residue
    ? `已删目录与代码；${name}@${result.version} 有残留，lock 条目改标 residue`
    : `已移除 ${kind} ${name}@${result.version}；目录与 lock 条目都删了`
  if (result.notes.length === 0) return `${head}。`
  return `${head}：\n${result.notes.map((note) => `- ${note}`).join('\n')}`
}

async function doList(options: ManageOptions, kind: ExtensionKind): Promise<string> {
  const entries = await list(options.dataRoot, kind)
  if (entries.length === 0) return `（没有装 ${kind}）`
  const lines = entries.map((entry) => {
    const live = kind === 'plugin' ? options.host?.status(entry.name) : undefined
    const state = live?.status ?? entry.state
    const pending =
      live !== undefined && live.pending.length > 0 ? `: ${live.pending.join(',')}` : ''
    const extra = live?.note === undefined ? '' : `（${live.note}）`
    return `${entry.name}  ${entry.entry.version}  ${short(entry.entry.treeSha)}  ${sourceText(entry.entry.source)}  ${state}${pending}${extra}`
  })
  return lines.join('\n')
}

/** 一个管理工具的 `run`：动作三分支，参数都在 `args` 里。 */
export function manageTool(kind: ExtensionKind, options: ManageOptions): Tool {
  return {
    name: kind === 'plugin' ? HOST_PLUGIN_TOOL : HOST_SKILL_TOOL,
    description:
      kind === 'plugin'
        ? '装、列、卸插件。装完下一个节点就能用（当前会话的工具面是快照）。'
        : '装、列、卸 skill。装完下一个带 skills 的节点可用。',
    parameters: PARAMETERS,
    async run(args: Record<string, unknown>): Promise<string> {
      const verb = action(args)
      if (verb === 'install') return doInstall(options, kind, args)
      if (verb === 'remove') return doRemove(options, kind, args)
      if (verb === 'list') return doList(options, kind)
      throw new ExtensionError('manage-args', `不认识的 action：${verb}`)
    },
  }
}

/**
 * 把 `wh_plugin` / `wh_skill` 注册进注册表（白名单之外常开）。
 * 它们在 `boot()` 里注册一次，随 kernel 存亡。
 */
export function registerWhTools(registry: ToolRegistry, options: ManageOptions): () => void {
  const offPlugin = registry.register(HOST_PLUGIN_TOOL, 'wh', manageTool('plugin', options), {
    timeoutMs: WH_TOOL_TIMEOUT_MS,
  })
  const offSkill = registry.register(HOST_SKILL_TOOL, 'wh', manageTool('skill', options), {
    timeoutMs: WH_TOOL_TIMEOUT_MS,
  })
  return () => {
    offSkill()
    offPlugin()
  }
}

export type { PluginHost }
