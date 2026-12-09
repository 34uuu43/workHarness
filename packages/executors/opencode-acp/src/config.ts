import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * 权限档按深度分。**必须给每个节点写自己的 agent 并显式 `default_agent`**：
 * 根 `permission` 会被全局 agent 覆盖，实测 0 次回调（见 spike §2）。
 * 切档用 `session/set_mode`，所以三档都在配置里，深度只决定初始档。
 */
export type PermissionTier = 'wh-node' | 'wh-deep' | 'wh-leaf'

export interface ProviderConfig {
  readonly [key: string]: unknown
}

export interface AgentConfigOptions {
  readonly dir: string
  readonly model: string
  readonly provider?: readonly string[]
  readonly fallbackProviders?: readonly ProviderConfig[]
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
  if (!/^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/i.test(model)) {
    throw new Error(`模型必须是 provider/model：${model}`)
  }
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

  if (options.provider !== undefined && options.provider.length > 0) {
    const [provider, ...models] = options.provider
    if (provider === undefined || modelOf(options.model) === undefined) {
      throw new Error(`provider 与模型不匹配：${options.provider.join('/')}`)
    }
    const name = providerOf(options.model)
    config['provider'] = {
      [name]: {
        ...(options.fallbackProviders?.[0] ?? {}),
        models: Object.fromEntries(models.map((model) => [model, { name: model }])),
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

const providerOf = (model: string): string => model.split('/')[0] ?? ''
const modelOf = (model: string): string | undefined => model.split('/')[1]

export const tierFor = tierOf
