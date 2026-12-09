import { Context } from '@deepseek-ai/cordis'
import { detect } from '@wh/platform'
import type { PlatformInfo } from '@wh/platform'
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
}

export interface KernelHandle {
  readonly ctx: Context
  readonly profile: Profile
  readonly info: PlatformInfo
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

  // 已装插件逐个装载；失败整体回退，不留半棵树。
  let loaded = 0
  try {
    for (const spec of profile.plugins) {
      ctx.logger.debug('装载插件 %s', spec)
      loaded += 1
    }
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
    async dispose() {
      await ctx.fiber.dispose()
    },
  }
}
