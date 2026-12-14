import type { Context, Fiber } from '@deepseek-ai/cordis'
import { watch as watchFs, type FSWatcher } from 'node:fs'
import { mkdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { ExtensionError, describeKind } from './errors.ts'
import { treeHash } from './hash.ts'
import { extensionRoot, extensionsRoot, isTmpName } from './layout.ts'
import { mutateLock, readLock, writeLock } from './lock.ts'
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
/** 文件事件去抖：一次编辑常连着好几个事件，合并后再处理。 */
export const WATCH_DEBOUNCE_MS = 300

/** Cordis `FiberState` 是 `const enum`，这里按数值用，免得运行时取不到。 */
const PENDING = 0
const ACTIVE = 2
const FAILED = 3
/** `uid === null` 之后的状态；卸载断言要求落在这一档。 */
const DISPOSED = 4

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
  /** 盯 `data/plugins` 做热加载（daemon 常驻才开；`run` 只在启动时扫一遍）。 */
  readonly watch?: boolean
  /** 文件事件去抖，默认 300 ms；测试可改小。 */
  readonly debounceMs?: number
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
  readonly #watch: boolean
  readonly #debounceMs: number
  readonly #live = new Map<string, Live>()
  readonly #faulting = new Map<string, Promise<void>>()
  readonly #watchers = new Map<string, FSWatcher>()
  #rootWatcher: FSWatcher | undefined
  #pending: ReturnType<typeof setTimeout> | undefined
  #queue: Promise<void> = Promise.resolve()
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
    this.#watch = options.watch === true
    this.#debounceMs = options.debounceMs ?? WATCH_DEBOUNCE_MS
    // 工具抛出/超时由注册表回调；宿主是熔断的 owner，自己接上。
    options.tools.setFaultSink((fullName) => this.toolFault(fullName))
  }

  /** 开机扫一遍 lock；逐个装，单个失败不挡别的，也不挡开机。开热加载就在这里挂 watcher。 */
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
    if (this.#watch) await this.#startWatching()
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

  /**
   * 挂 watcher：根目录盯 `lock.json` 与目录增删，每个安装目录再各挂一个非递归的
   * （插件目录不放嵌套工程；递归在部分文件系统上退化成不触发）。
   * 每次处理完都整套重建，安装时的 `rename` 换目录也能跟上。
   */
  async #startWatching(): Promise<void> {
    if (this.#rootWatcher !== undefined || this.#disposed) return
    const root = extensionsRoot(this.#dataRoot, 'plugin')
    await mkdir(root, { recursive: true }).catch(() => undefined)
    if (this.#disposed) return
    try {
      this.#rootWatcher = watchFs(root, () => this.#schedule())
    } catch (error) {
      this.#logger.warn('插件目录挂不上 watch，热加载退化：%s', (error as Error).message)
      return
    }
    this.#rootWatcher.on('error', (error) => this.#logger.warn('watch 出错：%s', error.message))
    void this.#syncWatchers()
  }

  /** 按 lock 里的名字重建各目录 watcher；`disabled`/`quarantined`/临时目录不盯。 */
  #syncWatchers(): void {
    for (const [name, watcher] of this.#watchers) {
      watcher.close()
      this.#watchers.delete(name)
    }
    if (this.#disposed) return
    void readLock(this.#dataRoot, 'plugin').then(async (lock) => {
      for (const name of Object.keys(lock)) {
        if (this.#disposed || isTmpName(name)) continue
        const dir = extensionRoot(this.#dataRoot, 'plugin', name)
        if (
          !(await stat(dir).then(
            () => true,
            () => false,
          ))
        )
          continue
        try {
          const watcher = watchFs(dir, () => this.#schedule())
          watcher.on('error', () => watcher.close())
          this.#watchers.set(name, watcher)
        } catch {
          // 目录可能正好被卸掉，下一轮再挂。
        }
      }
    })
  }

  #schedule(): void {
    if (this.#disposed) return
    if (this.#pending !== undefined) clearTimeout(this.#pending)
    this.#pending = setTimeout(() => {
      this.#pending = undefined
      this.#enqueue(() => this.#reconcile())
    }, this.#debounceMs)
    this.#pending.unref?.()
  }

  #enqueue(task: () => Promise<void>): Promise<void> {
    const next = this.#queue.then(task)
    this.#queue = next.catch((error: unknown) => {
      this.#logger.warn('热加载一轮失败：%s', (error as Error).message)
    })
    return this.#queue
  }

  /** 等去抖与在途的一轮都跑完；再补跑一轮，测试里就是确定的。 */
  async settled(): Promise<void> {
    if (this.#pending !== undefined) {
      clearTimeout(this.#pending)
      this.#pending = undefined
    }
    await this.#enqueue(() => this.#reconcile())
  }

  /**
   * 一轮对账：lock 与目录哈希都重读，增→装、删→卸、哈希变→卸后重钉。
   * 休眠态（停用、隔离、目录不在）只卸不装。单个失败不挡别人。
   */
  async #reconcile(): Promise<void> {
    if (this.#disposed) return
    const lock = await readLock(this.#dataRoot, 'plugin')
    const state = await readState(this.#dataRoot)
    const names = [...new Set([...Object.keys(lock), ...this.#live.keys()])].sort()

    for (const name of names) {
      const entry = lock[name]
      if (entry === undefined) {
        if (this.#live.has(name)) await this.#unload(name)
        continue
      }
      const off = this.#allow.size > 0 && !this.#allow.has(name)
      if (off || !entry.enabled || quarantinedAt(state, name) !== undefined) {
        if (this.#live.has(name)) await this.#unload(name)
        continue
      }
      const dir = extensionRoot(this.#dataRoot, 'plugin', name)
      const hash = await treeHash(dir).catch(() => undefined)
      if (hash === undefined) {
        if (this.#live.has(name)) await this.#unload(name)
        continue
      }
      if (hash.sha256 !== entry.treeSha) {
        if (this.#live.has(name)) await this.#unload(name)
        await mutateLock(this.#dataRoot, 'plugin', async (fresh) => {
          const current = fresh[name]
          if (current === undefined || current.treeSha !== entry.treeSha) return
          fresh[name] = { ...current, treeSha: hash.sha256 }
          await writeLock(this.#dataRoot, 'plugin', fresh)
        })
        this.#logger.info(
          '插件 %s 目录变了，重钉 %s → %s 后重装',
          name,
          entry.treeSha.slice(0, 12),
          hash.sha256.slice(0, 12),
        )
        await this.load(name).catch((error: unknown) =>
          this.#logger.warn('插件 %s 重钉后装载失败：%s', name, (error as Error).message),
        )
        continue
      }
      if (!this.#live.has(name)) {
        await this.load(name, { lock: { [name]: entry }, state }).catch((error: unknown) =>
          this.#logger.warn('插件 %s 热加载失败：%s', name, (error as Error).message),
        )
      }
    }
    this.#syncWatchers()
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
    await this.#unload(name)
  }

  /** 返回是否超时放手；给残留断言用。 */
  async #unload(name: string): Promise<boolean> {
    const live = this.#live.get(name)
    if (live === undefined) return false
    this.#live.delete(name)
    live.offStatus()
    dropTools(this.#tools, name)
    if (live.fiber.uid === null) return false

    let timer: ReturnType<typeof setTimeout> | undefined
    const slow = new Promise<'slow'>((resolve) => {
      timer = setTimeout(resolve, this.#disposeMs, 'slow')
    })
    try {
      const outcome = await Promise.race([live.fiber.dispose().then(() => 'done' as const), slow])
      if (outcome === 'slow') {
        this.#logger.warn('插件 %s 卸载超过 %dms 未完成，先放手', name, this.#disposeMs)
        return true
      }
      return false
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * 卸载并断言没有残留：fiber 状态、effect、注册表、别人的监听。
   * 返回非空就是残留说明；调用方据此把 lock 条目改标 `residue`。
   */
  async detach(name: string): Promise<readonly string[]> {
    const live = this.#live.get(name)
    if (live === undefined) return []
    const residue: string[] = []
    if (await this.#unload(name)) residue.push(`fiber 在 ${this.#disposeMs}ms 内没卸完`)
    if (live.fiber.uid !== null) residue.push(`fiber 引用未释放（uid=${live.fiber.uid}）`)
    if (live.fiber.state !== DISPOSED)
      residue.push(`fiber 状态是 ${live.fiber.state}，不是 DISPOSED`)
    const effects = live.fiber.getEffects()
    if (effects.length > 0) {
      residue.push(
        `fiber 仍挂着 ${effects.length} 项 effect：${effects.map((item) => item.label).join(', ')}`,
      )
    }
    const tools = this.#tools.namesOf(name)
    if (tools.length > 0) residue.push(`工具面仍有：${tools.join(', ')}`)
    const hooks = this.#hooksOf(live.fiber)
    if (hooks.length > 0) residue.push(`监听仍在：${hooks.join(', ')}`)
    return residue
  }

  /** 还有哪些事件上挂着这个 fiber 的监听（`internal/plugin` 是广播，不算）。 */
  #hooksOf(fiber: Fiber): string[] {
    const events = this.#ctx.events as unknown as {
      readonly _hooks?: Record<string, readonly { readonly ctx?: Context }[]>
    }
    const out: string[] = []
    for (const [name, hooks] of Object.entries(events._hooks ?? {})) {
      if (name === 'internal/plugin') continue
      if ((hooks ?? []).some((hook) => hook.ctx?.fiber === fiber)) out.push(name)
    }
    return out.sort()
  }

  /** 当前活着的插件及其锁定哈希；kernel 写 `pluginSetSha` 用。 */
  pins(): { readonly name: string; readonly treeSha: string }[] {
    return [...this.#live.keys()]
      .sort()
      .map((name) => ({ name, treeSha: this.#live.get(name)!.entry.treeSha }))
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
    if (this.#pending !== undefined) clearTimeout(this.#pending)
    this.#pending = undefined
    this.#rootWatcher?.close()
    this.#rootWatcher = undefined
    for (const watcher of this.#watchers.values()) watcher.close()
    this.#watchers.clear()
    await this.#queue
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
