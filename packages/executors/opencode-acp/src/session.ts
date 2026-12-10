import { existsSync } from 'node:fs'
import type { RunEvent, Usage } from '@wh/contracts'
import { Rpc, type Json } from './rpc.ts'

interface ToolPart {
  readonly type?: string
  readonly content?: { readonly type?: string; readonly text?: string }
}

/** `session/update` 里我们认得的形状；其余原样丢给日志。 */
interface Update {
  readonly sessionUpdate: string
  readonly content?: { readonly type?: string; readonly text?: string } | readonly ToolPart[]
  readonly toolCallId?: string
  readonly title?: string
  readonly kind?: string
  readonly rawInput?: unknown
  readonly status?: string
}

export interface PermissionRequest {
  readonly sessionId: string
  readonly tool: string
  readonly title: string
  readonly input: unknown
  readonly options: readonly { readonly optionId: string; readonly kind?: string }[]
}

/** 返回 `null` = 原样给模型的第一个允许项；由调用策略决定。 */
export type PermissionPolicy = (request: PermissionRequest) => 'once' | 'always' | 'reject' | null

export interface PromptResult extends Json {
  readonly stopReason?: string
  readonly usage?: {
    readonly inputTokens?: number
    readonly outputTokens?: number
    readonly totalTokens?: number
  }
}

export interface SessionOptions {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
  readonly log: (line: string) => void
  /** 已有会话 id：走 `session/load` 续上，不再 `session/new`。 */
  readonly resume?: string
  readonly mcpServers?: readonly Json[]
  readonly policy: PermissionPolicy
  /** 每次权限决定后回调；执行器据此知道刚被拒过，不会被一句拒绝直接带停。 */
  readonly onDecision?: (decision: 'once' | 'always' | 'reject' | null) => void
  readonly onSession: (sessionId: string) => void
}

/** 正文可能是单段，也可能是 `tool_call_update` 的 part 数组。 */
function contentText(content: Update['content']): string {
  if (content === undefined) return ''
  if (Array.isArray(content)) return content.map((part) => part.content?.text ?? '').join('')
  return (content as { readonly text?: string }).text ?? ''
}

/**
 * 一条 ACP 会话。事件用推队列转成 AsyncIterable —— 生成器不能让 stdout 监听器等。
 * 断线、取消、prompt settle 都会终结 `events()`，不会悬着。
 */
export class AcpSession {
  #rpc: Rpc | null = null
  #sessionId = ''
  readonly #queue: RunEvent[] = []
  readonly #waiters: ((event: RunEvent | null) => void)[] = []
  #ended = false
  /** 还没发 prompt 就被取消：直接以 cancelled 收尾，别等服务器。 */
  #cancelRequested = false

  constructor(readonly options: SessionOptions) {}

  get sessionId(): string {
    return this.#sessionId
  }

  get pid(): number {
    return this.#rpc?.pid ?? -1
  }

  /** 起进程、握手、建/载会话、设模式。 */
  async open(mode: string, model: string): Promise<void> {
    const rpc = new Rpc({
      command: this.options.command,
      args: this.options.args,
      cwd: this.options.cwd,
      env: this.options.env,
      log: this.options.log,
      onNotification: (method, params) => this.#notification(method, params),
      onRequest: (method, params) => this.#request(method, params),
    })
    this.#rpc = rpc

    try {
      await rpc.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
      })

      const created = (
        (await this.options.resume) === undefined
          ? await rpc.request('session/new', {
              cwd: this.options.cwd,
              mcpServers: this.options.mcpServers ?? [],
            })
          : await rpc.request('session/load', {
              sessionId: this.options.resume,
              cwd: this.options.cwd,
              mcpServers: this.options.mcpServers ?? [],
            })
      ) as { sessionId?: string }

      const sessionId = created.sessionId ?? this.options.resume
      if (sessionId === undefined) throw new Error('会话没有返回 sessionId')
      this.#sessionId = sessionId
      this.options.onSession(sessionId)

      await this.#setMode(sessionId, mode)
      await rpc.request('session/set_config_option', {
        sessionId,
        configId: 'model',
        value: model,
      })
    } catch (error) {
      await rpc.close()
      throw error
    }
  }

  /**
   * 真机（Linux）上 `set_mode` 会偶发 `mode not found`：配置明明在，刚建好的会话却还没挂上
   * 那批 agent。设不上不算致命 —— `default_agent` 已经是同一档，重试几次不行就记一笔继续，
   * 总比整轮直接失败强。
   */
  async #setMode(sessionId: string, mode: string): Promise<void> {
    const rpc = this.#rpc
    if (rpc === null) return
    for (let attempt = 1; ; attempt += 1) {
      try {
        await rpc.request('session/set_mode', { sessionId, modeId: mode })
        return
      } catch (error) {
        if (attempt >= 3) {
          this.options.log(
            `[acp] 切档失败，沿用 default_agent ${mode}：${(error as Error).message}`,
          )
          return
        }
        await new Promise((resolve) => setTimeout(resolve, attempt * 250))
      }
    }
  }

  /** 投一轮提示；结果事件由 `events()` 收。 */
  async prompt(text: string): Promise<void> {
    const rpc = this.#require()
    if (this.#cancelRequested) {
      this.#finish({ stopReason: 'cancelled' })
      return
    }
    const result = (await rpc.request('session/prompt', {
      sessionId: this.#sessionId,
      prompt: [{ type: 'text', text }],
    })) as PromptResult
    this.#finish(result)
  }

  /** 只发通知，不带 id（带 id 报 -32601）。 */
  cancel(): void {
    this.#cancelRequested = true
    this.#rpc?.notify('session/cancel', { sessionId: this.#sessionId })
  }

  async close(): Promise<void> {
    this.#end()
    await this.#rpc?.close()
  }

  async *events(): AsyncIterable<RunEvent> {
    while (true) {
      const event = await this.#shift()
      if (event === null) return
      yield event
      if (event.kind === 'done') return
    }
  }

  #require(): Rpc {
    if (this.#rpc === null) throw new Error('会话还没 open')
    return this.#rpc
  }

  #shift(): Promise<RunEvent | null> {
    const event = this.#queue.shift()
    if (event !== undefined) return Promise.resolve(event)
    if (this.#ended) return Promise.resolve(null)
    return new Promise((resolve) => this.#waiters.push(resolve))
  }

  #push(event: RunEvent): void {
    const waiter = this.#waiters.shift()
    if (waiter !== undefined) waiter(event)
    else this.#queue.push(event)
  }

  #end(): void {
    if (this.#ended) return
    this.#ended = true
    for (const waiter of this.#waiters.splice(0)) waiter(null)
  }

  #finish(result: PromptResult): void {
    const usage = result.usage
    if (usage !== undefined) {
      const counted: Usage = {
        inputTokens: usage.inputTokens ?? 0,
        outputTokens: usage.outputTokens ?? 0,
        wallMs: 0,
      }
      this.#push({ kind: 'usage', usage: counted })
    }
    const reason = result.stopReason
    this.#push({
      kind: 'done',
      stopReason:
        reason === 'cancelled'
          ? 'cancelled'
          : reason === 'max_tokens' || reason === 'max_turn_requests'
            ? 'budget-exceeded'
            : 'completed',
      ...(result['error'] === undefined
        ? {}
        : {
            error: {
              code: 'agent-error',
              message: String((result['error'] as Json)['message'] ?? '模型侧报错'),
            },
          }),
    })
    this.#end()
  }

  #notification(method: string, params: Json): void {
    if (method !== 'session/update') {
      this.options.log(`[notify] ${method} ${JSON.stringify(params).slice(0, 200)}`)
      return
    }
    const update = params['update'] as Update | undefined
    if (update === undefined) return

    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const text = contentText(update.content)
        if (text !== '') this.#push({ kind: 'text', delta: text })
        return
      }
      case 'tool_call': {
        this.#push({
          kind: 'tool-call',
          callId: update.toolCallId ?? '',
          tool: update.kind ?? update.title ?? 'tool',
          input: update.rawInput ?? null,
        })
        return
      }
      case 'tool_call_update': {
        // 只有终态才值得记，`in_progress` 会刷屏。
        if (
          update.status !== 'completed' &&
          update.status !== 'failed' &&
          update.status !== 'error'
        )
          return
        const text = contentText(update.content).trim()
        this.#push({
          kind: 'tool-result',
          callId: update.toolCallId ?? '',
          ok: update.status === 'completed',
          output: text === '' ? (update.title ?? update.status) : text,
        })
        return
      }
      default:
        return
    }
  }

  async #request(method: string, params: Json): Promise<unknown> {
    if (method !== 'session/request_permission') return {}
    const toolCall = (params['toolCall'] ?? {}) as Json
    const options = ((params['options'] ?? []) as { optionId?: string; kind?: string }[]).map(
      (option) => ({
        optionId: option.optionId ?? '',
        ...(option.kind === undefined ? {} : { kind: option.kind }),
      }),
    )
    const decision = this.options.policy({
      sessionId: this.#sessionId,
      tool: String(toolCall['kind'] ?? toolCall['title'] ?? 'tool'),
      title: String(toolCall['title'] ?? ''),
      input: toolCall['rawInput'] ?? null,
      options,
    })
    this.options.log(
      `[perm] ${decision ?? 'first'} ${String(toolCall['kind'] ?? '?')} ${String(toolCall['title'] ?? '').slice(0, 120)}`,
    )
    this.options.onDecision?.(decision)

    const pick = (wanted: string): string | undefined =>
      options.find((option) => option.kind === wanted)?.optionId

    const wanted =
      decision === null
        ? (pick('allow_once') ?? options[0]?.optionId)
        : decision === 'reject'
          ? (pick('reject_once') ?? pick('reject_always') ?? options.at(-1)?.optionId)
          : (pick(`allow_${decision}`) ?? pick(decision) ?? options.at(-1)?.optionId)

    return { outcome: { outcome: 'selected', optionId: wanted ?? 'reject' } }
  }
}

export const hasExecutable = (command: string): boolean =>
  command.includes('/') || command.includes('\\') ? existsSync(command) : true
