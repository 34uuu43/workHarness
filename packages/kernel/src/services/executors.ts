import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import { missing, satisfies } from '@wh/contracts'
import type { Capability, Executor } from '@wh/contracts'

export class NoExecutorError extends Error {
  readonly code = 'no-executor'

  constructor(readonly need: readonly Capability[]) {
    super(`没有执行器满足能力需求：${need.join(', ') || '(无)'}`)
    this.name = 'NoExecutorError'
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    executors: ExecutorRegistry
  }
}

/**
 * 执行器注册表。路由只按能力匹配，匹配不到就诚实失败，不降级。
 */
export class ExecutorRegistry extends Service {
  private readonly entries = new Map<string, Executor>()

  constructor(ctx: Context) {
    super(ctx, 'executors')
  }

  register(executor: Executor): void {
    if (this.entries.has(executor.kind)) {
      throw new Error(`执行器已注册：${executor.kind}`)
    }
    this.entries.set(executor.kind, executor)
    this.ctx.effect(() => () => void this.entries.delete(executor.kind))
  }

  list(): Executor[] {
    return [...this.entries.values()]
  }

  pick(need: readonly Capability[]): Executor {
    const hit = this.list().find((e) => satisfies(e.capabilities(), need))
    if (!hit) throw new NoExecutorError(need)
    return hit
  }

  /** 诊断用：每个执行器缺什么能力。 */
  diagnose(need: readonly Capability[]): Array<{ kind: string; missing: Capability[] }> {
    return this.list().map((e) => ({ kind: e.kind, missing: missing(e.capabilities(), need) }))
  }
}
