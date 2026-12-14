import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseModel, type ProviderTable } from '@wh/contracts'

/**
 * 权限档按深度分。**必须给每个节点写自己的 agent 并显式 `default_agent`**：
 * 根 `permission` 会被全局 agent 覆盖，实测 0 次回调（见 spike §2）。
 * 切档用 `session/set_mode`，所以三档都在配置里，深度只决定初始档。
 */
export type PermissionTier = 'wh-node' | 'wh-deep' | 'wh-leaf'

export interface AgentConfigOptions {
  readonly dir: string
  readonly model: string
  /** 连接表；只把 `model` 前缀那一条写进节点配置，别的连接的 key 不外溢。 */
  readonly providers?: ProviderTable
  /** skill 目录的绝对路径；写进 `skills` 数组，交给 opencode 自己挂。 */
  readonly skills?: readonly string[]
}

const tierOf = (depth: number): PermissionTier => {
  if (depth <= 1) return 'wh-node'
  if (depth <= 3) return 'wh-deep'
  return 'wh-leaf'
}

const PERMISSIONS: Readonly<Record<PermissionTier, Readonly<Record<string, string>>>> = {
  'wh-node': { bash: 'ask', edit: 'ask', webfetch: 'allow', external_directory: 'ask' },
  'wh-deep': { bash: 'ask', edit: 'ask', webfetch: 'deny', external_directory: 'ask' },
  'wh-leaf': { bash: 'deny', edit: 'ask', webfetch: 'deny', external_directory: 'ask' },
}

/** 只认 `provider/model`：写错了会话建出来也没模型，不如早炸。 */
export function checkModel(model: string): void {
  if (parseModel(model) === null) throw new Error(`模型必须是 provider/model：${model}`)
}

/**
 * 写进节点自己的 `OPENCODE_CONFIG_DIR`，返回初始 mode。
 * `model` 写进配置兜底，同时后面还会 `set_config_option` 显式设一遍 ——
 * 会话建出来那一刻不能没有模型。
 */
export async function writeAgentConfig(
  options: AgentConfigOptions,
  depth: number,
): Promise<PermissionTier> {
  checkModel(options.model)
  const tier = tierOf(depth)

  const config: Record<string, unknown> = {
    $schema: 'https://opencode.ai/config.json',
    model: options.model,
    default_agent: tier,
    agent: Object.fromEntries(
      (Object.keys(PERMISSIONS) as PermissionTier[]).map((name) => [
        name,
        { mode: 'primary', permission: PERMISSIONS[name] },
      ]),
    ),
  }

  if (options.skills !== undefined && options.skills.length > 0) {
    // 数组形式是本版正解；对象 `{ paths }` 已 deprecated。
    config['skills'] = [...options.skills]
  }

  if (options.providers !== undefined && options.providers.size > 0) {
    const ref = parseModel(options.model)
    if (ref === null) throw new Error(`模型必须是 provider/model：${options.model}`)
    const block = options.providers.get(ref.connection)
    if (block === undefined) {
      throw new Error(`连接表里没有 ${ref.connection}（模型 ${options.model}）`)
    }
    if (!block.models.includes(ref.model)) {
      throw new Error(`连接 ${ref.connection} 没提供模型 ${ref.model}`)
    }
    config['provider'] = {
      [ref.connection]: {
        ...(block.npm === undefined ? {} : { npm: block.npm }),
        // `baseURL` 是常用字段，`options` 里也可以带鉴权；两边都给就合并，别丢地址。
        options: {
          ...(block.baseURL === undefined ? {} : { baseURL: block.baseURL }),
          ...block.options,
        },
        models: Object.fromEntries(block.models.map((model) => [model, { name: model }])),
      },
    }
  }

  await writeFile(
    join(options.dir, 'opencode.json'),
    `${JSON.stringify(config, null, 2)}\n`,
    'utf8',
  )
  return tier
}

export const tierFor = tierOf
