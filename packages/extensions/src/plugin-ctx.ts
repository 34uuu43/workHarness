import type { Context, Fiber } from '@deepseek-ai/cordis'
import type { Tool } from '@wh/contracts'

import type { PluginWh } from './wh.ts'

/*
 * 事件名在插件里是字符串，参数形状只有运转时才知道，所以监听器一律 `any[]`；
 * 换成 `unknown[]` 的话回调参数会被推成 `unknown`，插件作者每次都得自己收窄。
 */
/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * 插件拿到的上下文。`effect`/`on`/… 转发自它自己的 fiber ctx；
 * `tools` 是限定注册器，`wh` 按 manifest 的 `permissions` 给口子。
 *
 * `extend()` 返回的是 fiber ctx 的扩展（原样 Cordis），白名单不向下延续。
 */
export interface PluginCtx {
  readonly tools: { register(tool: Tool): () => void }
  readonly log: (line: string) => void
  readonly wh: PluginWh
  effect: Fiber['effect']
  on(name: string, listener: (...args: any[]) => unknown): () => void
  once(name: string, listener: (...args: any[]) => unknown): () => void
  off(name: string, listener: (...args: any[]) => unknown): void
  emit(name: string, ...args: any[]): void
  parallel(name: string, ...args: any[]): Promise<void>
  serial(name: string, ...args: any[]): Promise<unknown>
  bail(name: string, ...args: any[]): unknown
  waterfall(name: string, ...args: any[]): unknown
  extend(meta?: Record<string, unknown>): PluginCtx
  plugin(plugin: unknown, ...args: any[]): unknown
  inject(deps: readonly string[] | Record<string, unknown>, callback: unknown): unknown
  provide(name: string, value?: unknown): unknown
  get(name: string, strict?: boolean): unknown
  accessor(name: string, options: Record<string, unknown>): unknown
  logger(name?: string): {
    debug(...args: unknown[]): void
    info(...args: unknown[]): void
    warn(...args: unknown[]): void
    error(...args: unknown[]): void
  }
  readonly fiber: {
    readonly state: number
    getEffects(): readonly { readonly label: string; readonly children: readonly unknown[] }[]
  }
  [service: string]: unknown
}

export type PluginModule = (ctx: PluginCtx, config: Record<string, unknown>) => void | Promise<void>

export interface ProxyExtras {
  readonly tools: { register(tool: Tool): () => void }
  readonly log: (line: string) => void
  readonly wh: PluginWh
}

/**
 * 白名单代理 ctx。插件自己 `inject` 的服务也转发（否则 dsh 包没法激活），
 * 其余服务（执行器、调度器、board）读到 `undefined`。
 */
export function proxyContext(fiberCtx: Context, extras: ProxyExtras): PluginCtx {
  const fiber = fiberCtx.fiber
  const injected = new Set(Object.keys(fiber.inject))
  const disposers = new Map<
    string,
    Set<{ listener: (...args: any[]) => unknown; off: () => void }>
  >()

  const remember = (name: string, listener: (...args: any[]) => unknown, off: () => void): void => {
    const set = disposers.get(name) ?? new Set()
    set.add({ listener, off })
    disposers.set(name, set)
  }

  const proxy: Record<string, unknown> = {
    tools: extras.tools,
    log: extras.log,
    wh: extras.wh,
    effect: (execute: never, label?: string) => fiberCtx.effect(execute, label),
    on(name: string, listener: (...args: any[]) => unknown): () => void {
      const off = fiberCtx.on(name as never, listener as never) as unknown as () => boolean
      remember(name, listener, off)
      return () => void off()
    },
    once(name: string, listener: (...args: any[]) => unknown): () => void {
      const off = fiberCtx.once(name as never, listener as never) as unknown as () => boolean
      remember(name, listener, off)
      return () => void off()
    },
    off(name: string, listener: (...args: any[]) => unknown): void {
      for (const entry of disposers.get(name) ?? []) {
        if (entry.listener !== listener) continue
        entry.off()
        disposers.get(name)?.delete(entry)
      }
    },
    emit: (name: string, ...args: any[]) => fiberCtx.emit(name as never, ...(args as never[])),
    parallel: (name: string, ...args: any[]) =>
      fiberCtx.parallel(name as never, ...(args as never[])),
    serial: (name: string, ...args: any[]) => fiberCtx.serial(name as never, ...(args as never[])),
    bail: (name: string, ...args: any[]) => fiberCtx.bail(name as never, ...(args as never[])),
    waterfall: (name: string, ...args: any[]) =>
      fiberCtx.waterfall(name as never, ...(args as never[])),
    extend: (meta?: Record<string, unknown>) => fiberCtx.extend(meta) as unknown as PluginCtx,
    plugin: (plugin: unknown, ...args: any[]) =>
      (fiberCtx.plugin as (p: unknown, ...a: any[]) => unknown)(plugin, ...args),
    inject: (deps: never, callback: never) =>
      (fiberCtx.inject as (d: unknown, c: unknown) => unknown)(deps, callback),
    provide: (name: string, value?: unknown) => fiberCtx.provide(name, value),
    get: (name: string, strict?: boolean) => fiberCtx.get(name, strict),
    accessor: (name: string, options: never) => fiberCtx.accessor(name, options),
    logger: (name?: string) => fiberCtx.logger(name),
    fiber: {
      get state(): number {
        return fiber.state
      },
      getEffects: () => fiber.getEffects(),
    },
  }

  for (const name of injected) {
    Object.defineProperty(proxy, name, {
      enumerable: true,
      get: () => (fiberCtx as unknown as Record<string, unknown>)[name],
    })
  }

  return proxy as unknown as PluginCtx
}
