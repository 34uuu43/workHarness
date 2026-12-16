import { describe, expect, it } from 'vitest'
import { detect } from '@wh/platform'
import {
  BaseExecutor,
  type Capability,
  type RunEvent,
  type RunRequest,
  type RunCtx,
} from '@wh/contracts'
import { boot } from '../src/app.ts'
import { NoExecutorError } from '../src/services/executors.ts'
import { gateProfile, DEFAULT_PROFILE } from '../src/profile.ts'

class FakeExecutor extends BaseExecutor {
  readonly kind = 'fake'
  capabilities(): readonly Capability[] {
    return ['stream']
  }
  async *run(_req: RunRequest, _ctx: RunCtx): AsyncIterable<RunEvent> {
    yield { kind: 'done', stopReason: 'completed' }
  }
}

describe('kernel 装配', () => {
  it('默认 profile 能起能关', async () => {
    const kernel = await boot({ info: detect('win32', 'x64') })
    expect(kernel.profile.name).toBe(DEFAULT_PROFILE.name)
    await kernel.dispose()
  })

  it('注册表按能力选执行器，缺能力时诚实失败', async () => {
    const kernel = await boot({ info: detect('win32', 'x64') })
    kernel.ctx.executors.register(new FakeExecutor())
    expect(kernel.ctx.executors.pick(['stream']).kind).toBe('fake')
    expect(() => kernel.ctx.executors.pick(['tools'])).toThrow(NoExecutorError)
    expect(kernel.ctx.executors.diagnose(['tools'])).toEqual([{ kind: 'fake', missing: ['tools'] }])
    await kernel.dispose()
  })

  it('重复注册同一个 kind 报错', async () => {
    const kernel = await boot({ info: detect('win32', 'x64') })
    kernel.ctx.executors.register(new FakeExecutor())
    expect(() => kernel.ctx.executors.register(new FakeExecutor())).toThrow(/已注册/)
    await kernel.dispose()
  })

  it('暂缓平台在建树前失败', async () => {
    await expect(
      boot({
        info: detect('linux', 'arm64'),
        profile: { name: 'x', requires: ['executor.dsh-native'], plugins: [] },
      }),
    ).rejects.toThrow(/暂缓/)
  })

  it('暂缓平台默认 profile 只要求 cli，仍能建树（只读命令可用）', async () => {
    const kernel = await boot({ info: detect('linux', 'x64') })
    expect(kernel.profile.name).toBe(DEFAULT_PROFILE.name)
    await kernel.dispose()
  })

  it('gateProfile 对 unsupported 平台报错', () => {
    expect(() => gateProfile(DEFAULT_PROFILE, detect('darwin', 'x64'))).toThrow(/不支持平台/)
  })

  it('非法 profile 有明确错误', async () => {
    await expect(boot({ info: detect('win32', 'x64'), profile: { requires: 1 } })).rejects.toThrow(
      /profile.name 必填/,
    )
  })
})
