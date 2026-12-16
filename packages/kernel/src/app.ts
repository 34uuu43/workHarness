import { Context } from '@deepseek-ai/cordis'
import { PluginHost, registerWhTools, ToolRegistry } from '@wh/extensions'
import { detect, resolveHome } from '@wh/platform'
import type { PlatformInfo } from '@wh/platform'
import { BUILTIN_TOOLS } from './builtin.ts'
import { DEFAULT_PROFILE, gateProfile, parseProfile } from './profile.ts'
import type { Profile } from './profile.ts'
import { ExecutorRegistry } from './services/executors.ts'

declare module '@deepseek-ai/cordis' {
  interface Events {
    'harness/ready'(payload: { readonly profile: string; readonly plugins: number }): void
  }
}

export interface BootOptions {
  readonly profile?: Profile | unknown
  readonly info?: PlatformInfo
  /** 数据根；缺省走安装态数据目录。插件从 `<data>/plugins` 装。 */
  readonly dataRoot?: string
  /** 盯安装根做热加载；只有 daemon 常驻时开。 */
  readonly watch?: boolean
}

export interface KernelHandle {
  readonly ctx: Context
  readonly profile: Profile
  readonly info: PlatformInfo
  readonly host: PluginHost
  dispose(): Promise<void>
}

/**
 * 唯一允许装配插件树的地方。平台不满足就在建树前失败。
 */
export async function boot(options: BootOptions = {}): Promise<KernelHandle> {
  const info = options.info ?? detect(process.platform, process.arch)
  const profile = parseProfile(options.profile, DEFAULT_PROFILE)
  gateProfile(profile, info)

  const ctx = new Context()
  ctx.logger.info('kernel 启动：profile=%s platform=%s', profile.name, info.key)
  await ctx.plugin(ExecutorRegistry)
  await ctx.plugin(ToolRegistry)
  // 宿主内置工具（不装插件也在）：publish.report 让 `graphs/_reference` 的快速开始能跑完。
  for (const tool of BUILTIN_TOOLS) {
    ctx.tools.register(tool.name, 'builtin', tool, { timeoutMs: 60_000 })
  }
  const dataRoot = options.dataRoot ?? resolveHome().data

  // 已装插件逐个装载；失败只记故障，不带走整棵树。
  const host = new PluginHost(ctx, {
    dataRoot,
    tools: ctx.tools,
    logger: ctx.logger('plugins'),
    allow: profile.plugins,
    ...(options.watch === true ? { watch: true } : {}),
  })
  // 自装工具白名单之外常开：任何 agent 节点都能自己装/卸/列。
  registerWhTools(ctx.tools, { dataRoot, host })
  ctx.effect(() => () => host.dispose())

  let loaded = 0
  try {
    await host.loadAll()
    loaded = host.activeCount()
  } catch (error) {
    ctx.logger.error('插件装载失败，回退：%s', (error as Error).message)
    await ctx.fiber.dispose()
    throw error
  }

  ctx.emit('harness/ready', { profile: profile.name, plugins: loaded })

  return {
    ctx,
    profile,
    info,
    host,
    async dispose() {
      await ctx.fiber.dispose()
    },
  }
}
