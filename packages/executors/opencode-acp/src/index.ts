import { existsSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BaseExecutor,
  type Capability,
  type ExecHandle,
  type RunCtx,
  type RunEvent,
  type RunRequest,
} from '@wh/contracts'
import { fenceCapability, openFence, type Fence } from '@wh/sandbox'
import { openSpawnBridge, type SpawnBridge } from './bridge.ts'
import { writeAgentConfig, type PermissionTier, type ProviderConfig } from './config.ts'
import { mcpServerEntry } from './mcp.ts'
import { AcpSession, type PermissionPolicy } from './session.ts'

/** 节点内存硬顶 1 GiB；进程数上限与 ADR-0007 的表一致。 */
const MEMORY_BYTES = 1024 * 1024 * 1024
const MAX_PROCESSES = 16

export interface AcpExecutorOptions {
  /** ACP 可执行文件；默认 `opencode`。 */
  readonly command?: string
  readonly args?: readonly string[]
  /** `provider/model`；节点可用 `req.model` 覆盖。 */
  readonly model: string
  /** provider 名与可用模型，写进节点配置。 */
  readonly provider?: readonly string[]
  readonly providerConfig?: readonly ProviderConfig[]
  /** 额外环境变量（测试注入假 ACP 用）。 */
  readonly env?: Readonly<Record<string, string>>
  /**
   * 安装根；权限闸门只放行它往下。缺省按节点路径上跳六层推
   * （`<data>/runs/<run>/nodes/<id>/work`），那只在 `data/` 位于安装目录内时成立，
   * 所以 CLI 会显式传 cwd。
   */
  readonly root?: string
}

export class AcpExecutor extends BaseExecutor {
  readonly kind = 'opencode-acp'
  readonly #sessions = new Map<string, AcpSession>()
  readonly #fences = new Map<string, Fence>()

  constructor(readonly options: AcpExecutorOptions) {
    super()
  }

  capabilities(): readonly Capability[] {
    return ['stream', 'tools', 'resume', 'cancel', 'sandbox']
  }

  /**
   * 权限回调按路径来：只放行 harness 自己的目录树 —— 安装根往下（`graphs/`、`data/`、
   * 本次 run 全在下面），再往外一律拒绝。节点会想翻图定义和 board，挡在 run 里只会逼它
   * 反复换路径、烧 token；真正拦写靠 ACL。`bash`（kind 是 `execute`）一律放行 ——
   * 路径闸门管不住命令里的路径。
   */
  #policy(req: RunRequest): PermissionPolicy {
    // work 在 `<data>/runs/<runId>/nodes/<id>/work`：上跳六层是安装根。
    const up = (path: string, times: number): string =>
      times === 0 ? path : up(dirname(path), times - 1)
    const roots = [this.options.root ?? up(req.paths.work, 6)]
    if (req.paths.share !== undefined) roots.push(req.paths.share)

    /** 请求里会出现 `…\*`、带引号的路径、成段的命令行，先剥壳；整段命令直接放过。 */
    const inside = (raw: string): boolean => {
      const cleaned = raw
        .replace(/([\\/])\*+$/, '')
        .trim()
        .replace(/^["']|["']$/g, '')
      if (cleaned === '' || /[;|]/.test(cleaned)) return true
      const absolute = resolve(req.paths.work, cleaned)
      return roots.some((root) => absolute === root || !relative(root, absolute).startsWith('..'))
    }
    return (request) => {
      if (request.tool === 'bash' || request.tool === 'execute') return 'once'
      const paths = collectPaths(request)
      if (paths.length > 0 && !paths.every(inside)) {
        // 拒是常态（节点会去翻 node_modules、临时目录），只在 WH_DEBUG 下打印，别糊住正常输出。
        if (process.env.WH_DEBUG !== undefined) {
          console.error('[policy] bad', JSON.stringify(paths.filter((p) => !inside(p)).slice(0, 4)))
        }
        return 'reject'
      }
      return 'once'
    }
  }

  async *run(req: RunRequest, ctx: RunCtx): AsyncIterable<RunEvent> {
    const key = sessionKey(req)
    const agentDir = join(dirname(req.paths.work), 'agent')
    await mkdir(agentDir, { recursive: true })

    const model = req.model ?? this.options.model
    const tier: PermissionTier = await writeAgentConfig(
      {
        dir: agentDir,
        model,
        ...(this.options.provider === undefined ? {} : { provider: this.options.provider }),
        ...(this.options.providerConfig === undefined
          ? {}
          : { fallbackProviders: this.options.providerConfig }),
      },
      req.depth,
    )

    let bridge: SpawnBridge | null = null
    let fence: Fence | null = null
    let session: AcpSession | null = null
    let onAbort: (() => void) | null = null

    try {
      bridge = await openSpawnBridge(ctx.spawn)
      fence = openFence({ memoryBytes: MEMORY_BYTES, maxProcesses: MAX_PROCESSES })
      this.#fences.set(key, fence)

      // 编译产物优先；没有就用 `.ts` 源码（Node 22 自带类型擦除）。
      const compiled = fileURLToPath(new URL('./mcp-entry.js', import.meta.url))
      const entry = existsSync(compiled)
        ? compiled
        : fileURLToPath(new URL('./mcp-entry.ts', import.meta.url))
      session = new AcpSession({
        command: this.options.command ?? 'opencode',
        args: this.options.args ?? ['acp', '--pure', '--cwd', req.paths.work],
        cwd: req.paths.work,
        env: {
          ...process.env,
          ...this.options.env,
          ...req.env,
          OPENCODE_CONFIG_DIR: agentDir,
        },
        log: ctx.log,
        ...(req.resumeToken === undefined ? {} : { resume: req.resumeToken }),
        mcpServers: [mcpServerEntry(entry, bridge.url)],
        policy: this.#policy(req),
        onSession: () => {},
      })
      this.#sessions.set(key, session)

      const abort = (): void => session?.cancel()
      onAbort = abort
      ctx.signal.addEventListener('abort', abort, { once: true })

      try {
        await session.open(tier, model)
        fence.assign(session.pid)
      } catch (error) {
        ctx.signal.removeEventListener('abort', abort)
        yield {
          kind: 'done',
          stopReason: 'failed',
          error: {
            code: 'executor-spawn-failed',
            message: error instanceof Error ? error.message : String(error),
            detail: { fence: fenceCapability() },
          },
        }
        return
      }

      ctx.log(`[acp] 会话 ${session.sessionId}（${tier}，${model}）`)
      const brief = await briefOf(req).catch(() => '（brief.md 读不到）')

      // 若在开进程/建会话期间就被取消，`cancel()` 会打上标记，`prompt()` 见到标记直接以
      // cancelled 收尾、不再发请求 —— 因为 cancel 早于 prompt 到达时服务端会把它丢掉。
      if (ctx.signal.aborted) session.cancel()
      void session.prompt(`${brief}\n\n${PROMPT}`).catch((error: unknown) => {
        ctx.log(`[acp] prompt 结束异常：${error instanceof Error ? error.message : String(error)}`)
      })

      for await (const event of session.events()) {
        if (event.kind === 'done') {
          yield { ...event, resumeToken: session.sessionId }
          return
        }
        yield event
      }

      yield { kind: 'done', stopReason: ctx.signal.aborted ? 'cancelled' : 'completed' }
    } finally {
      if (onAbort !== null) ctx.signal.removeEventListener('abort', onAbort)
      this.#sessions.delete(key)
      await session?.close().catch(() => {})
      await fence?.close().catch(() => {})
      this.#fences.delete(key)
      await bridge?.close().catch(() => {})
    }
  }

  async cancel(handle: ExecHandle): Promise<void> {
    const key = `${handle.runId}/${handle.nodeId}`
    this.#sessions.get(key)?.cancel()
    await this.#fences.get(key)?.kill()
  }
}

const PROMPT = [
  '按 ../brief.md 干活。输入都在 ../inbox/（只读），产物写 ../out/。',
  '路径都相对 cwd（work/）写；安装目录之外的东西先别管，够不着就算了。',
  'node_modules、.git 别翻，翻也翻不出结论。',
  '找不到材料就用现有输入作答，别一直翻；务必留出写 summary 的时间。',
  '结束时必须写 ../out/summary.md，≤8 KB，只写结论与留给父节点的话。',
  '需要子节点就调 `wh_spawn`；它默认等子节点结束并回摘要。',
].join('\n')

const sessionKey = (req: RunRequest): string => `${req.runId}/${req.nodeId}`

/** 从权限请求里抠路径字面量；认相对与绝对两种写法。 */
function collectPaths(request: { readonly input: unknown; readonly title: string }): string[] {
  const found: string[] = []
  const scan = (value: unknown): void => {
    if (typeof value === 'string') {
      if (/^[A-Za-z]:[\\/]|^\/|^\.\.?[\\/]/.test(value) || /[\\/]/.test(value)) found.push(value)
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) scan(item)
      return
    }
    if (value !== null && typeof value === 'object') {
      for (const item of Object.values(value)) scan(item)
    }
  }
  scan(request.input)
  if (found.length === 0) scan(request.title)
  return found
}

const briefOf = (req: RunRequest): Promise<string> =>
  readFile(join(dirname(req.paths.work), 'brief.md'), 'utf8')

export { checkModel, tierFor } from './config.ts'
