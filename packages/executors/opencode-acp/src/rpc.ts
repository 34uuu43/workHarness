import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { fenceSpawnOptions } from '@wh/sandbox'
import { spawnSpec } from './spawn-spec.ts'

export type Json = Record<string, unknown>

export interface RpcError {
  readonly code: number
  readonly message: string
  readonly data?: unknown
}

export class RpcCallError extends Error {
  readonly code = 'rpc-error'
  constructor(readonly rpc: RpcError) {
    super(`${rpc.code} ${rpc.message}`)
    this.name = 'RpcCallError'
  }
}

export class RpcClosedError extends Error {
  readonly code = 'rpc-closed'
  constructor(readonly exitCode: number | null) {
    super(`ACP 进程已退出（${exitCode ?? '信号'}）`)
    this.name = 'RpcClosedError'
  }
}

/** 进程压根没能起来（`ENOENT`，没装执行器）。 */
export class RpcSpawnError extends Error {
  readonly code = 'rpc-spawn'
  constructor(
    readonly command: string,
    readonly cause: Error,
  ) {
    super(`起不了 ACP 进程 ${command}：${cause.message}`)
    this.name = 'RpcSpawnError'
  }
}

export interface RpcOptions {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
  readonly log: (line: string) => void
  /** 服务端主动通知：不回复。 */
  readonly onNotification?: (method: string, params: Json) => void
  /** 服务端发起请求：必须回复，抛错回成 JSON-RPC error。 */
  readonly onRequest?: (method: string, params: Json) => Promise<unknown>
}

interface Pending {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

/**
 * ACP 是**按行分隔的 JSON-RPC**（不是 LSP 的 `Content-Length` 头）。
 * 一次只认一行；解析失败的行原样进日志，不吞。
 */
export class Rpc {
  readonly #child: ChildProcessWithoutNullStreams
  readonly #pending = new Map<number, Pending>()
  #nextId = 1
  #buffer = ''
  #closed: RpcClosedError | RpcSpawnError | null = null
  /** `stdin.end()` 之后就不能再写了 —— 关会话与回权限应答会撞在一起。 */
  #ended = false

  constructor(readonly options: RpcOptions) {
    const spec = spawnSpec(options.command, options.args)
    this.#child = spawn(spec.file, [...spec.args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(spec.verbatim ? { windowsVerbatimArguments: true } : {}),
      ...fenceSpawnOptions(),
    })
    this.#child.stdout.setEncoding('utf8')
    this.#child.stdout.on('data', (chunk: string) => this.#read(chunk))
    this.#child.stderr.setEncoding('utf8')
    this.#child.stderr.on('data', (chunk: string) => {
      for (const line of chunk.split('\n')) if (line.trim() !== '') options.log(`[stderr] ${line}`)
    })
    this.#child.on('close', (code) => {
      const error = new RpcClosedError(code)
      this.#closed = error
      for (const pending of this.#pending.values()) pending.reject(error)
      this.#pending.clear()
    })
    // 进程没起来时只会发 `error`，不补这个监听就是 unhandled，整个 CLI 崩栈。
    this.#child.on('error', (cause: Error) => {
      const error = new RpcSpawnError(spec.file, cause)
      this.#closed = error
      for (const pending of this.#pending.values()) pending.reject(error)
      this.#pending.clear()
      options.log(error.message)
    })
  }

  get pid(): number {
    return this.#child.pid ?? -1
  }

  get closed(): boolean {
    return this.#closed !== null
  }

  request<T = unknown>(method: string, params: Json): Promise<T> {
    if (this.#closed !== null) return Promise.reject(this.#closed)
    const id = this.#nextId++
    const promise = new Promise<T>((resolve, reject) => {
      this.#pending.set(id, { resolve: resolve as (value: unknown) => void, reject })
    })
    this.#write({ jsonrpc: '2.0', id, method, params })
    return promise
  }

  /** 通知不带 `id`；`session/cancel` 只能走这条路。 */
  notify(method: string, params: Json): void {
    if (this.#closed !== null) return
    this.#write({ jsonrpc: '2.0', method, params })
  }

  async close(): Promise<void> {
    this.#ended = true
    if (this.#child.exitCode !== null) return
    this.#child.stdin.end()
    const exited = new Promise<void>((resolve) => this.#child.once('close', () => resolve()))
    await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 2000))])
    if (this.#child.exitCode === null) this.#child.kill()
  }

  #write(message: Json): void {
    if (this.#ended) return
    this.#child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  #read(chunk: string): void {
    this.#buffer += chunk
    let index: number
    while ((index = this.#buffer.indexOf('\n')) >= 0) {
      const line = this.#buffer.slice(0, index).trim()
      this.#buffer = this.#buffer.slice(index + 1)
      if (line === '') continue
      let message: Json
      try {
        message = JSON.parse(line) as Json
      } catch {
        this.options.log(`[raw] ${line}`)
        continue
      }
      this.#dispatch(message)
    }
  }

  #dispatch(message: Json): void {
    const id = typeof message['id'] === 'number' ? message['id'] : undefined
    const method = typeof message['method'] === 'string' ? message['method'] : undefined
    const params = (message['params'] ?? {}) as Json

    if (method !== undefined && id !== undefined) {
      this.#answer(id, method, params)
      return
    }
    if (method !== undefined) {
      this.options.onNotification?.(method, params)
      return
    }
    if (id === undefined) return

    const pending = this.#pending.get(id)
    if (pending === undefined) return
    this.#pending.delete(id)
    if (message['error'] !== undefined) {
      pending.reject(new RpcCallError(message['error'] as RpcError))
    } else {
      pending.resolve(message['result'])
    }
  }

  #answer(id: number, method: string, params: Json): void {
    if (this.options.onRequest === undefined) {
      this.#write({ jsonrpc: '2.0', id, result: {} })
      return
    }
    void this.options
      .onRequest(method, params)
      .then((result) => {
        if (this.#ended || this.#closed !== null) return
        this.#write({ jsonrpc: '2.0', id, result })
      })
      .catch((error: unknown) => {
        if (this.#ended || this.#closed !== null) return
        this.#write({
          jsonrpc: '2.0',
          id,
          error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
        })
      })
  }
}
