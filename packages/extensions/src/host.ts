import type { Context, Fiber } from '@deepseek-ai/cordis'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { ExtensionError, describeKind } from './errors.ts'
import { treeHash } from './hash.ts'
import { extensionRoot } from './layout.ts'
import { readLock } from './lock.ts'
import { readPluginManifest } from './manifest.ts'
import { proxyContext } from './plugin-ctx.ts'
import {
  FAULT_LIMIT,
  forgetFaults,
  noteFault,
  quarantinedAt,
  readState,
  type PluginStateFile,
} from './state.ts'
import { dropTools, type ToolRegistry } from './tools.ts'
import type { ExtensionSource, LockEntry, PluginManifest } from './types.ts'
import { createWh } from './wh.ts'

/** 激活超时；到点还在 LOADING 就按故障处理。测试可改小。 */
export const ACTIVATION_TIMEOUT_MS = 5_000
/** 卸载宽限：超过就不再等这个 fiber，只记日志。 */
export const DISPOSE_TIMEOUT_MS = 2_000

/** Cordis `FiberState` 是 `const enum`，这里按数值用，免得运行时取不到。 */
const PENDING = 0
const ACTIVE = 2
const FAILED = 3

export type PluginStatus =
  'active' | 'pending' | 'installed' | 'disabled' | 'quarantined' | 'drift' | 'residue'

export interface PluginView {
  readonly name: string
  readonly status: PluginStatus
  readonly version?: string
  readonly treeSha?: string
  readonly source?: ExtensionSource
  /** 缺的服务：只在 `pending` 时有值，原样给出来。 */
  readonly pending: readonly string[]
  /** 已注册的工具全名。 */
  readonly tools: readonly string[]
  readonly note?: string
}

export interface PluginLogger {
  debug(...args: unknown[]): void
  info(...args: unknown[]): void
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
}

export interface PluginHostOptions {
  readonly dataRoot: string
  readonly tools: ToolRegistry
  readonly logger: PluginLogger
  /** profile 白名单；给了就只装这些名字。 */
  readonly allow?: readonly string[]
  readonly now?: () => number
  readonly activationTimeoutMs?: number
  /** 卸载等多久算卡住；超时只记日志，不再等。 */
  readonly disposeTimeoutMs?: number
}

interface Live {
  status: 'active' | 'pending'
  readonly entry: LockEntry
  readonly manifest: PluginManifest
  readonly fiber: Fiber
  pending: string[]
  tools: string[]
  readonly offStatus: () => boolean
}

/** 缺哪些服务。不能读 `ctx[name]`：非 strict 读会在核心里抛。 */
const missingServices = (fiber: Fiber): string[] =>
  Object.keys(fiber.inject).filter((name) => fiber.ctx.reflect.get(name, false) === undefined)

const importModule = async (file: string, sha: string): Promise<unknown> => {
  try {
    return await import(`${pathToFileURL(file).href}?sha=${sha}`)
  } catch (error) {
    throw new ExtensionError('plugin-module', `入口导入失败 ${file}：${(error as Error).message}`)
  }
}

/**
 * 插件宿主：一次装载只起一个 fiber，白名单代理 ctx，失败按窗口计数熔断。
 *
 * 坏插件只影响自己：激活失败记一次故障并卸载，够 3 次进 `quarantined`，
 * 之后开机跳过；`--reset` 清计数。drift 单独判，不算故障。
 */
export class PluginHost {
  readonly #ctx: Context
  readonly #dataRoot: string
  readonly #tools: ToolRegistry
  readonly #logger: PluginLogger
  readonly #allow: ReadonlySet<string>
  readonly #now: () => number
  readonly #timeoutMs: number
  readonly #disposeMs: number
  readonly #live = new Map<string, Live>()
  readonly #faulting = new Map<string, Promise<void>>()
  #disposed = false

  constructor(ctx: Context, options: PluginHostOptions) {
    this.#ctx = ctx
    this.#dataRoot = options.dataRoot
    this.#tools = options.tools
    this.#logger = options.logger
    this.#allow = new Set(options.allow ?? [])
    this.#now = options.now ?? (() => Date.now())
    this.#timeoutMs = options.activationTimeoutMs ?? ACTIVATION_TIMEOUT_MS
    this.#disposeMs = options.disposeTimeoutMs ?? DISPOSE_TIMEOUT_MS
    // 工具抛出/超时由注册表回调；宿主是熔断的 owner，自己接上。
    options.tools.setFaultSink((fullName) => this.toolFault(fullName))
  }

  /** 开机扫一遍 lock；逐个装，单个失败不挡别的，也不挡开机。 */
  async loadAll(): Promise<void> {
    const lock = await readLock(this.#dataRoot, 'plugin')
    const state = await readState(this.#dataRoot)
    for (const name of Object.keys(lock).sort()) {
      if (this.#allow.size > 0 && !this.#allow.has(name)) continue
      try {
        await this.load(name, { lock: { [name]: lock[name]! }, state })
      } catch (error) {
        this.#logger.warn('插件 %s 跳过：%s', name, (error as Error).message)
      }
    }
  }

  /** 装一个插件；不给名字就扫一遍（同 `loadAll`）。状态不对就诚实抛出，不装。 */
  async load(
    name?: string,
    known?: { lock: Record<string, LockEntry>; state: PluginStateFile },
  ): Promise<void> {
    if (name === undefined) return this.loadAll()
    if (this.#disposed) throw new ExtensionError('plugin-load', '宿主已关闭')
    if (this.#live.has(name)) await this.unload(name)

    const lock = known?.lock ?? (await readLock(this.#dataRoot, 'plugin'))
    const state = known?.state ?? (await readState(this.#dataRoot))
    const entry = lock[name]
    if (entry === undefined) {
      throw new ExtensionError('extension-missing', `没有装${describeKind('plugin')} \`${name}\``)
    }
    if (!entry.enabled) throw new ExtensionError('plugin-disabled', `插件 \`${name}\` 已停用`)
    if (quarantinedAt(state, name) !== undefined) {
      throw new ExtensionError(
        'plugin-quarantined',
        `插件 \`${name}\` 在隔离中；\`plugin enable ${name} --reset\` 后重试`,
      )
    }

    const dir = extensionRoot(this.#dataRoot, 'plugin', name)
    const hash = await treeHash(dir).catch((error: unknown) => {
      throw new ExtensionError('extension-missing', `${name} 目录不在：${(error as Error).message}`)
    })
    if (hash.sha256 !== entry.treeSha) {
      throw new ExtensionError(
        'extension-drift',
        `${name} 的目录哈希与 lock 不符（${entry.treeSha.slice(0, 12)} → ${hash.sha256.slice(0, 12)}）`,
      )
    }

    const manifest = await readPluginManifest(dir, name)
    const declared = (manifest.tools ?? []).map((tool) => tool.name)
    const binder = this.#tools.bind(name, declared, manifest.timeoutMs ?? 60_000)
    const wh = createWh({
      dataRoot: this.#dataRoot,
      dir,
      permissions: new Set(manifest.permissions ?? []),
    })

    const loaded = await importModule(join(dir, manifest.main), entry.treeSha)
    const candidate = (loaded as { default?: unknown }).default ?? loaded
    const activate =
      typeof candidate === 'function'
        ? (candidate as (ctx: unknown, config: Record<string, unknown>) => unknown)
        : typeof (candidate as { apply?: unknown })?.apply === 'function'
          ? (candidate as { apply: (ctx: unknown, config: Record<string, unknown>) => unknown })
              .apply
          : undefined
    if (activate === undefined) {
      throw new ExtensionError('plugin-module', `${manifest.main} 没有导出函数或 { apply }`)
    }

    // 必须是箭头函数：普通 `function` 有 prototype，Cordis 会 `new` 掉它，
    // 于是 async 插件返回的 promise 被丢掉，卡住的插件也当场算激活成功。
    let timedOut = false
    const wrapped = (ctx: Context): Promise<void> => {
      const body = Promise.resolve(
        activate(
          proxyContext(ctx, {
            tools: binder,
            log: (line) => this.#logger.info('[%s] %s', name, line),
            wh,
          }),
          {},
        ),
      ).then(() => undefined)
      // 时限以内层竞速收口：卡住的激活也要让 fiber 落定，否则 dispose 会一直等。
      let timer: ReturnType<typeof setTimeout> | undefined
      const guard = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true
          resolve()
        }, this.#timeoutMs)
      })
      return Promise.race([body, guard]).finally(() => {
        clearTimeout(timer)
      })
    }
    Object.defineProperty(wrapped, 'name', { value: name })
    const inject = (candidate as { inject?: unknown }).inject
    if (inject !== undefined) Object.defineProperty(wrapped, 'inject', { value: inject })

    const fiber = this.#ctx.plugin(wrapped) as Fiber & PromiseLike<Fiber>
    const live: Live = {
      status: 'pending',
      entry,
      manifest,
      fiber,
      pending: [],
      tools: [],
      // 不能比身份：`ctx.on` 会把收到的参数 trace 一层，代理跟原对象不相等。
      offStatus: this.#ctx.on('internal/status', (changed) => {
        if (this.#live.get(name) !== live || changed.uid !== fiber.uid) return
        void this.#onStatus(name, changed)
      }),
    }
    this.#live.set(name, live)

    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.#timeoutMs + 1_000)
    })
    try {
      await Promise.race([fiber.then(() => undefined), deadline])
    } catch (error) {
      if (!this.#live.has(name)) return
      await this.#fault(name, 'plugin-load', `激活失败：${(error as Error).message}`)
      await this.unload(name)
      return
    } finally {
      clearTimeout(timer)
    }
    if (!this.#live.has(name)) return

    // 缺服务：fiber 停在 PENDING 不算故障，服务到位后 `internal/status` 会再叫醒。
    if (fiber.state === PENDING) {
      live.status = 'pending'
      live.pending = missingServices(fiber)
      this.#logger.info('插件 %s 待服务：%s', name, live.pending.join(', ') || '(未解析)')
      return
    }

    if (timedOut) {
      await this.#fault(name, 'plugin-timeout', `激活超过 ${this.#timeoutMs}ms`)
      await this.unload(name)
      return
    }

    try {
      await this.#settle(name, live, declared)
    } catch (error) {
      await this.#fault(name, 'plugin-load', (error as Error).message)
      await this.unload(name)
    }
  }

  async #onStatus(name: string, fiber: Fiber): Promise<void> {
    const live = this.#live.get(name)
    if (live === undefined) return
    if (fiber.state === ACTIVE) {
      const declared = (live.manifest.tools ?? []).map((tool) => tool.name)
      try {
        await this.#settle(name, live, declared)
      } catch (error) {
        await this.#fault(name, 'plugin-load', (error as Error).message)
        await this.unload(name)
      }
      return
    }
    if (fiber.state === FAILED) {
      await this.#fault(name, 'plugin-load', 'fiber 落到 FAILED')
      await this.unload(name)
    }
  }

  /** fiber 到 ACTIVE 后核对工具面：声明与注册必须完全一致。 */
  async #settle(name: string, live: Live, declared: readonly string[]): Promise<void> {
    const got = this.#tools
      .namesOf(name)
      .map((full) => full.slice(name.length + 1))
      .sort()
    const want = [...declared].sort()
    if (got.join('\0') !== want.join('\0')) {
      throw new ExtensionError(
        'plugin-load',
        `工具面与清单不一致：声明 [${want.join(', ') || '无'}] 实际 [${got.join(', ') || '无'}]`,
      )
    }
    live.status = 'active'
    live.pending = []
    live.tools = this.#tools.namesOf(name)
    this.#logger.info(
      '插件 %s@%s 已激活，工具 %d 个',
      name,
      live.manifest.version,
      live.tools.length,
    )
  }

  /** 一次故障只记一次：并发的调用方一起等同一笔写入，别各记一笔也别提前返回。 */
  async #fault(name: string, code: string, message: string): Promise<void> {
    const running = this.#faulting.get(name)
    if (running !== undefined) {
      await running
      return
    }
    const task = this.#recordFault(name, code, message)
    this.#faulting.set(name, task)
    try {
      await task
    } finally {
      if (this.#faulting.get(name) === task) this.#faulting.delete(name)
    }
  }

  async #recordFault(name: string, code: string, message: string): Promise<void> {
    const result = await noteFault(this.#dataRoot, name, this.#now())
    this.#logger.warn(
      '插件 %s 故障 %d/%d：%s（%s）',
      name,
      result.faults,
      FAULT_LIMIT,
      message,
      code,
    )
    if (result.quarantined) {
      this.#logger.warn(
        '插件 %s 已隔离，开机不再装载；`plugin enable %s --reset` 可恢复',
        name,
        name,
      )
      const live = this.#live.get(name)
      if (live !== undefined) await this.unload(name)
    }
  }

  /** 工具调用抛出或超时由注册表回调进来。 */
  toolFault(fullName: string): void {
    const at = fullName.indexOf('.')
    const name = at < 0 ? fullName : fullName.slice(0, at)
    if (!this.#live.has(name)) return
    void this.#fault(name, 'tool-fault', `工具 ${fullName} 调用失败`)
  }

  /** 卸一个：先收工具与监听，再 dispose fiber。卡住的卸载只等 `disposeTimeoutMs`。 */
  async unload(name: string): Promise<void> {
    const live = this.#live.get(name)
    if (live === undefined) return
    this.#live.delete(name)
    live.offStatus()
    dropTools(this.#tools, name)
    if (live.fiber.uid === null) return

    let timer: ReturnType<typeof setTimeout> | undefined
    const slow = new Promise<'slow'>((resolve) => {
      timer = setTimeout(resolve, this.#disposeMs, 'slow')
    })
    try {
      const outcome = await Promise.race([live.fiber.dispose().then(() => 'done' as const), slow])
      if (outcome === 'slow') {
        this.#logger.warn('插件 %s 卸载超过 %dms 未完成，先放手', name, this.#disposeMs)
      }
    } finally {
      clearTimeout(timer)
    }
  }

  /** 内存里的活状态；没有就是没装/没起。 */
  status(name: string): PluginView | undefined {
    const live = this.#live.get(name)
    if (live === undefined) return undefined
    return {
      name,
      status: live.status,
      version: live.entry.version,
      treeSha: live.entry.treeSha,
      source: live.entry.source,
      pending: live.pending,
      tools: [...live.tools],
    }
  }

  list(): PluginView[] {
    return [...this.#live.keys()].sort().map((name) => this.status(name)!)
  }

  activeCount(): number {
    return this.list().filter((view) => view.status === 'active').length
  }

  async dispose(): Promise<void> {
    this.#disposed = true
    this.#tools.setFaultSink(() => undefined)
    for (const name of [...this.#live.keys()]) await this.unload(name)
  }
}

/**
 * 不执行插件代码的列表：目录、哈希与 state.json 就够判
 * `disabled` / `quarantined` / `drift` / `residue`；活状态由宿主覆盖。
 */
export async function inspect(dataRoot: string): Promise<PluginView[]> {
  const lock = await readLock(dataRoot, 'plugin')
  const state = await readState(dataRoot)
  const out: PluginView[] = []
  for (const name of Object.keys(lock).sort()) {
    const entry = lock[name]!
    const dir = extensionRoot(dataRoot, 'plugin', name)
    const base = { name, version: entry.version, treeSha: entry.treeSha, source: entry.source }
    const hash = await treeHash(dir).catch(() => undefined)
    if (hash === undefined) {
      out.push({ ...base, status: 'residue', pending: [], tools: [], note: '目录不在' })
      continue
    }
    if (hash.sha256 !== entry.treeSha) {
      out.push({ ...base, status: 'drift', pending: [], tools: [], note: '哈希与 lock 不符' })
      continue
    }
    if (!entry.enabled) {
      out.push({ ...base, status: 'disabled', pending: [], tools: [] })
      continue
    }
    const at = quarantinedAt(state, name)
    if (at !== undefined) {
      out.push({
        ...base,
        status: 'quarantined',
        pending: [],
        tools: [],
        note: `隔离于 ${new Date(at).toISOString()}`,
      })
      continue
    }
    out.push({ ...base, status: 'installed', pending: [], tools: [] })
  }
  return out
}

/** 卸载时顺手清熔断状态。 */
export async function forget(dataRoot: string, name: string): Promise<void> {
  await forgetFaults(dataRoot, name)
}
