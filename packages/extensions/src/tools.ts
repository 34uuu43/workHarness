import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import {
  MAX_TOOL_TEXT,
  isToolName,
  type Node,
  type NodePaths,
  type Tool,
  type ToolCtx,
  type ToolDescriptor,
  type ToolHost,
} from '@wh/contracts'

import { ExtensionError } from './errors.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    tools: ToolRegistry
  }
}

interface Entry {
  readonly plugin: string
  readonly tool: Tool
  readonly timeoutMs: number
}

export interface RegisterOptions {
  readonly timeoutMs: number
}

export type FaultSink = (fullName: string) => void

/**
 * 工具注册表。名字是全名 `<plugin>.<tool>`，重名直接抛。
 *
 * 插件拿到的是限定版 `register`：名字不在它自己的 manifest 里就拒，
 * 前缀由宿主拼，插件只管后半段。
 */
export class ToolRegistry extends Service {
  private readonly entries = new Map<string, Entry>()
  private onFault: FaultSink = () => undefined

  constructor(ctx: Context) {
    super(ctx, 'tools')
  }

  /** 宿主在装配后接上熔断计数。 */
  setFaultSink(sink: FaultSink): void {
    this.onFault = sink
  }

  /** 给某个插件用的限定注册器；返回 disposer。 */
  bind(
    plugin: string,
    declared: readonly string[],
    timeoutMs: number,
  ): { register(tool: Tool): () => void } {
    const allowed = new Set(declared)
    return {
      register: (tool: Tool): (() => void) => {
        if (!allowed.has(tool.name)) {
          throw new ExtensionError(
            'undeclared-tool',
            `插件 \`${plugin}\` 注册了没声明的工具：${tool.name}`,
          )
        }
        return this.register(`${plugin}.${tool.name}`, plugin, tool, { timeoutMs })
      },
    }
  }

  register(fullName: string, plugin: string, tool: Tool, options: RegisterOptions): () => void {
    if (!isToolName(fullName)) {
      throw new ExtensionError('bad-tool-name', `工具名不合法：${fullName}`)
    }
    if (this.entries.has(fullName)) {
      throw new ExtensionError('tool-conflict', `工具已注册：${fullName}`)
    }
    this.entries.set(fullName, { plugin, tool, timeoutMs: options.timeoutMs })
    const off = (): void => void this.unregister(fullName)
    this.ctx.effect(() => () => off())
    return off
  }

  unregister(fullName: string): boolean {
    return this.entries.delete(fullName)
  }

  list(): string[] {
    return [...this.entries.keys()].sort()
  }

  get(fullName: string): Tool | undefined {
    return this.entries.get(fullName)?.tool
  }

  /** 目录用视图：只有名字、说明与参数表。 */
  describe(fullName: string): ToolDescriptor | undefined {
    const entry = this.entries.get(fullName)
    if (entry === undefined) return undefined
    return {
      name: fullName,
      description: entry.tool.description,
      parameters: entry.tool.parameters,
    }
  }

  namesOf(plugin: string): string[] {
    return this.list().filter((name) => this.entries.get(name)?.plugin === plugin)
  }

  /**
   * 调用并截到 64 KB。超时按插件 manifest 的 `timeoutMs` 掐：先 abort 信号，
   * 同时与超时竞速（工具自己不看信号也照样收口）。抛出与超时都记故障。
   * 找不到工具抛 `tool-not-found`，不记故障。
   */
  async call(fullName: string, args: Record<string, unknown>, toolCtx: ToolCtx): Promise<string> {
    const entry = this.entries.get(fullName)
    if (entry === undefined) {
      throw new ExtensionError('tool-not-found', `没有工具：${fullName}`)
    }
    const controller = new AbortController()
    let timedOut = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true
        controller.abort()
        reject(
          new ExtensionError('plugin-timeout', `工具 ${fullName} 超过 ${entry.timeoutMs}ms 被掐断`),
        )
      }, entry.timeoutMs)
    })
    const signal = toolCtx.signal.aborted ? toolCtx.signal : controller.signal
    try {
      const text = await Promise.race([entry.tool.run(args, { ...toolCtx, signal }), timeout])
      return text.length > MAX_TOOL_TEXT
        ? `${text.slice(0, MAX_TOOL_TEXT)}\n…（截断，原文 ${text.length} 字符）`
        : text
    } catch (error) {
      // 跑被外部取消（墙钟、用户停）不算插件的错；超时仍要如实收口。
      const cancelled = toolCtx.signal.aborted && !timedOut
      if (!cancelled) this.onFault(fullName)
      if (timedOut && (error as { code?: string }).code !== 'plugin-timeout') {
        throw new ExtensionError(
          'plugin-timeout',
          `工具 ${fullName} 超过 ${entry.timeoutMs}ms 被掐断`,
        )
      }
      throw error
    } finally {
      clearTimeout(timer)
    }
  }
}

/** 某插件的工具全被摘掉（卸载、隔离、漂移）；返回摘掉的条数。 */
export function dropTools(registry: ToolRegistry, plugin: string): number {
  let dropped = 0
  for (const name of registry.namesOf(plugin)) {
    if (registry.unregister(name)) dropped += 1
  }
  return dropped
}

/** 装配工具面只需要节点的这三样。 */
export type ToolNodeView = Pick<Node, 'id' | 'kind' | 'tool' | 'contract'>

/**
 * 给调度器的工具面工厂。`always` 是白名单之外常开的名字（宿主的 `wh_plugin` /
 * `wh_skill`）：agent 节点永远带它们，`tool` 节点给整张面 —— 它要按名字精确挑一个。
 * agent 面为空（没有常开名、也没写 `contract.tools`）时给 `undefined`，
 * `tool` 节点于是走旧的拼 summary 兜底。
 */
export function toolHostFor(
  registry: ToolRegistry,
  always: readonly string[] = [],
): (node: ToolNodeView, paths: NodePaths, log: (line: string) => void) => ToolHost | undefined {
  return (node, paths, log) => {
    const allow = node.kind === 'tool' ? null : new Set([...(node.contract.tools ?? []), ...always])
    if (allow !== null && allow.size === 0) return undefined
    if (allow === null && registry.list().length === 0) return undefined

    const pick = (): ToolDescriptor[] =>
      registry.list().flatMap((name) => {
        if (allow !== null && !allow.has(name)) return []
        const descriptor = registry.describe(name)
        return descriptor === undefined ? [] : [descriptor]
      })

    return {
      list: pick,
      call: (name, args, signal) =>
        registry.call(name, args, { signal, node: node.id, paths, log }),
    }
  }
}
