import type { NodeId } from './ids.ts'

/**
 * 插件工具。`name` 是全名 `<plugin>.<tool>`，由宿主拼，插件只管后半段。
 * 返回值是文本，宿主截到 64 KB；`args` 必须是对象。
 */
export interface Tool {
  readonly name: string
  readonly description: string
  /** JSON Schema，顶层必须是 `type: object`。 */
  readonly parameters: Record<string, unknown>
  run(args: Record<string, unknown>, ctx: ToolCtx): Promise<string>
}

/**
 * 调用点给的上下文：三个目录之外不承诺别的。`paths` 是约定不是围栏 ——
 * 工具在宿主进程里跑，绕过它写别处不会当场报错。
 */
export interface ToolCtx {
  readonly signal: AbortSignal
  readonly node: NodeId
  readonly paths: {
    readonly work: string
    readonly inbox: string
    readonly out: string
  }
  readonly log: (line: string) => void
}

/** 目录用：执行器只拿这三样，拿不到 `run`。 */
export interface ToolDescriptor {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
}

/**
 * 执行器看到的工具面。宿主实现，已经按节点的 `contract.tools` 收窄；
 * 没装插件时给 `undefined`，面上就只剩执行器自己的入口。
 */
export interface ToolHost {
  list(): readonly ToolDescriptor[]
  call(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<string>
}

/** 单次工具返回的硬上限；超了截断并注明。 */
export const MAX_TOOL_TEXT = 64 * 1024

/** 工具名全形：`<plugin>.<tool>`。 */
export const TOOL_NAME = /^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9_-]*$/

export function isToolName(raw: unknown): raw is string {
  return typeof raw === 'string' && TOOL_NAME.test(raw) && raw.length <= 48
}

/** MCP 面对外的名字：`.` 换 `_`，前面加 `wh_`。 */
export function mcpToolName(fullName: string): string {
  return `wh_${fullName.replace('.', '_')}`
}
