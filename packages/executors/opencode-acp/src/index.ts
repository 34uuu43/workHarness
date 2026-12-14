import { existsSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BaseExecutor,
  HOST_TOOLS,
  type Capability,
  type ExecHandle,
  type ProviderTable,
  type RunCtx,
  type RunEvent,
  type RunRequest,
} from '@wh/contracts'
import { fenceCapability, openFence, readOnly, type Fence } from '@wh/sandbox'
import { openBridge, type Bridge } from './bridge.ts'
import { writeAgentConfig, type PermissionTier } from './config.ts'
import { mcpServerEntry } from './mcp.ts'
import { AcpSession, type PermissionPolicy } from './session.ts'
import { snapshotTools } from './tools.ts'

/** 节点内存硬顶 1 GiB；进程数上限与 ADR-0007 的表一致。 */
const MEMORY_BYTES = 1024 * 1024 * 1024
const MAX_PROCESSES = 16

export interface AcpExecutorOptions {
  /** ACP 可执行文件；默认 `opencode`。 */
  readonly command?: string
  readonly args?: readonly string[]
  /** `provider/model`；节点可用 `req.model` 覆盖。 */
  readonly model: string
  /** 连接表（名字 → 连接块）；只写当前模型那一条进节点配置，其余连接的 key 不外溢。 */
  readonly providers?: ProviderTable
  /** 额外环境变量（测试注入假 ACP 用）。 */
  readonly env?: Readonly<Record<string, string>>
  /**
   * 安装根；权限闸门只放行它往下。缺省按节点路径上跳六层推
   * （`<data>/runs/<run>/nodes/<id>/work`），那只在 `data/` 位于安装目录内时成立，
   * 所以 CLI 会显式传 cwd。
   */
  readonly root?: string
}

/**
 * 认 `git push`，也认 `git -C <dir> push`、`git.exe push`、`& git push`。
 * 只按标题里的命令文本判，不解析 shell。
 */
const PUSH = /(^|[\s&;|(])git(\.exe)?(\s+-C\s+\S+)?\s+push\b/i

export class AcpExecutor extends BaseExecutor {
  readonly kind = 'opencode-acp'
  readonly #sessions = new Map<string, AcpSession>()
  readonly #fences = new Map<string, Fence>()

  constructor(readonly options: AcpExecutorOptions) {
    super()
  }

  capabilities(): readonly Capability[] {
    return ['stream', 'tools', 'skills', 'resume', 'cancel', 'sandbox']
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
      // 子节点一律不许推：谁推谁写远端历史，得由人拍板；根节点（人直接派的活）放行。
      if (req.depth >= 1 && PUSH.test(request.title)) {
        if (process.env.WH_DEBUG !== undefined)
          console.error('[policy] git push 被拒', request.title)
        return 'reject'
      }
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
    // skill 目录只读：节点改不了已注入的那一版。改不动就算了，注入照样进行。
    for (const skill of req.skills) await readOnly(skill.root).catch(() => undefined)
    const tier: PermissionTier = await writeAgentConfig(
      {
        dir: agentDir,
        model,
        ...(req.skills.length === 0 ? {} : { skills: req.skills.map((skill) => skill.root) }),
        ...(this.options.providers === undefined ? {} : { providers: this.options.providers }),
      },
      req.depth,
    )

    let bridge: Bridge | null = null
    const snapshot = snapshotTools(req.contract.tools ?? [], ctx.tools?.list() ?? [], HOST_TOOLS)
    for (const name of snapshot.missing) ctx.log(`[tools] 契约里的工具没装机：${name}`)
    const tools = ctx.tools
    let fence: Fence | null = null
    let onAbort: (() => void) | null = null
    /** 上一条工具调用是不是刚被拒；真机实测被拒后模型常直接收尾，得补一句话把轮次续上。 */
    let rejectedLast = false
    let nudged = false

    try {
      bridge = await openBridge({
        spawn: ctx.spawn,
        ...(tools === undefined
          ? {}
          : {
              tools: {
                list: () => snapshot.tools,
                call: (full: string, args: Record<string, unknown>) =>
                  tools.call(full, args, ctx.signal),
              },
            }),
      })
      fence = openFence({ memoryBytes: MEMORY_BYTES, maxProcesses: MAX_PROCESSES })
      this.#fences.set(key, fence)
      const bridgeUrl = bridge.url
      const jobFence = fence

      // 编译产物优先；没有就用 `.ts` 源码（Node 22 自带类型擦除）。
      const compiled = fileURLToPath(new URL('./mcp-entry.js', import.meta.url))
      const entry = existsSync(compiled)
        ? compiled
        : fileURLToPath(new URL('./mcp-entry.ts', import.meta.url))
      const spawn = async (resumeToken?: string): Promise<AcpSession> => {
        const created = new AcpSession({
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
          ...(resumeToken === undefined ? {} : { resume: resumeToken }),
          mcpServers: [mcpServerEntry(entry, bridgeUrl)],
          policy: this.#policy(req),
          onDecision: (decision) => {
            rejectedLast = decision === 'reject'
          },
          onSession: () => {},
        })
        await created.open(tier, model)
        jobFence.assign(created.pid)
        this.#sessions.set(key, created)
        ctx.log(`[acp] 会话 ${created.sessionId}（${tier}，${model}）`)
        return created
      }

      const abort = (): void => this.#sessions.get(key)?.cancel()
      onAbort = abort
      ctx.signal.addEventListener('abort', abort, { once: true })

      let current: AcpSession
      try {
        current = await spawn(req.resumeToken)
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

      const brief = await briefOf(req).catch(() => '（brief.md 读不到）')
      let next = `${brief}\n\n${PROMPT}`

      while (true) {
        // 若在开进程/建会话期间就被取消，`cancel()` 会打上标记，`prompt()` 见到标记直接以
        // cancelled 收尾、不再发请求 —— 因为 cancel 早于 prompt 到达时服务端会把它丢掉。
        if (ctx.signal.aborted) current.cancel()
        const text = next
        next = FOLLOW_UP
        void current.prompt(text).catch((error: unknown) => {
          ctx.log(
            `[acp] prompt 结束异常：${error instanceof Error ? error.message : String(error)}`,
          )
        })

        let nudge = false
        let finished = false
        const canNudge = (): boolean => rejectedLast && !nudged && !ctx.signal.aborted
        for await (const event of current.events()) {
          if (event.kind === 'done') {
            finished = true
            // 被拒一次就把轮次带停是模型常态：补一句话续上，只补一次，别成死循环。
            if (event.stopReason === 'completed' && canNudge()) {
              nudge = true
              break
            }
            yield { ...event, resumeToken: current.sessionId }
            return
          }
          // 又来一次工具调用，说明模型自己接着干了，拒绝标记自动作废。
          if (event.kind === 'tool-call') rejectedLast = false
          yield event
        }
        // opencode 的 ACP 进程常在一轮结束时直接退出，`done` 可能来不及推出来；
        // 没见到 done 也可能是"被拒后收了尾"，同样补一句。
        if (!finished && canNudge()) nudge = true
        if (nudge) {
          nudged = true
          rejectedLast = false
          ctx.log('[acp] 一句拒绝就把轮次带停了，补一句继续')
        }
        if (!nudge) break

        // 一轮结束后 opencode 的 ACP 进程通常已经退出，续轮只能重开进程、`session/load` 接回原会话。
        const resumeToken = current.sessionId
        await current.close().catch(() => {})
        try {
          current = await spawn(resumeToken)
        } catch (error) {
          ctx.log(`[acp] 续轮拉不起来：${error instanceof Error ? error.message : String(error)}`)
          yield { kind: 'done', stopReason: 'completed', resumeToken }
          return
        }
      }

      yield { kind: 'done', stopReason: ctx.signal.aborted ? 'cancelled' : 'completed' }
    } finally {
      if (onAbort !== null) ctx.signal.removeEventListener('abort', onAbort)
      await this.#sessions
        .get(key)
        ?.close()
        .catch(() => {})
      this.#sessions.delete(key)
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
  '某条命令被拒（reason 提示 rejected）就换个做法继续，别停；子节点没有 push 权限，推不了就把结果写进 summary。',
  '结束时必须写 ../out/summary.md，≤8 KB，只写结论与留给父节点的话。',
  '需要子节点就调 `wh_spawn`；它默认等子节点结束并回摘要。',
].join('\n')

/** 被权限拒掉后用来续轮的一句话：只补一次，别让它变成无限重试。 */
const FOLLOW_UP =
  '刚才那条命令被权限闸门拒了，不用重试同一条：换别的办法把任务做完，最后务必写 ../out/summary.md。'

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
