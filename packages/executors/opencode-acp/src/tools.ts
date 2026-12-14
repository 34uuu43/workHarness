import { mcpToolName, type ToolDescriptor } from '@wh/contracts'
import type { BridgeTool } from './bridge.ts'

export interface ToolSnapshot {
  readonly tools: readonly BridgeTool[]
  /** 契约里点名、但注册表上没有的（插件没装、被隔离、名字写错）。 */
  readonly missing: readonly string[]
}

/**
 * 会话建立时拍快照：拿 `always`（宿主常开工具）再拼 `contract.tools` 里点名的，
 * 映射成 MCP 名字。之后注册表怎么变都不改这一份 —— 同一节点里工具面是稳定的。
 */
export function snapshotTools(
  declared: readonly string[],
  available: readonly ToolDescriptor[],
  always: readonly string[] = [],
): ToolSnapshot {
  const byName = new Map(available.map((tool) => [tool.name, tool]))
  const tools: BridgeTool[] = []
  const missing: string[] = []
  for (const name of [...always, ...declared]) {
    if (tools.some((tool) => tool.full === name)) continue
    const tool = byName.get(name)
    if (tool === undefined) {
      // 常开工具不在注册表里是 kernel 装配问题，不按"契约写错"算。
      if (!always.includes(name)) missing.push(name)
      continue
    }
    tools.push({
      name: mcpToolName(tool.name),
      full: tool.name,
      description: tool.description,
      inputSchema: tool.parameters,
    })
  }
  return { tools, missing }
}
