import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import type { Tool, ToolCtx } from '@wh/contracts'

/**
 * `publish.report`：参考图 `graphs/_reference` 的 publish 节点用的内置工具。
 *
 * 把 `args.inputs`（宿主已物化的 inbox 绝对路径）按文件名分节拼成一份 markdown：
 * 与旧「没装插件时拼 inbox」的兜底同形，这样 fixtures 里录下的产物仍然对得上。
 * 内置 = 不依赖装插件，README 的快速开始跑完 `_reference` 不再停在这一步。
 */
export const publishReport: Tool = {
  name: 'publish.report',
  description: '把 inputs（inbox 里已物化的绝对路径）按文件名分节拼成 markdown 报告',
  parameters: {
    type: 'object',
    properties: {
      inputs: { type: 'array', items: { type: 'string' } },
    },
    required: ['inputs'],
  },
  async run(args: Record<string, unknown>, _ctx: ToolCtx): Promise<string> {
    const inputs = Array.isArray(args['inputs']) ? args['inputs'] : []
    const files = inputs.filter((item): item is string => typeof item === 'string').sort()
    const sections: string[] = []
    for (const file of files) {
      const text = await readFile(file, 'utf8').catch(() => '')
      sections.push(`## ${basename(file)}\n\n${text.trim()}\n`)
    }
    return `# publish.report 产出\n\n${sections.join('\n')}`
  },
}

/** 宿主内置的工具：不装插件也在，名字沿用 `<plugin>.<tool>` 全形。 */
export const BUILTIN_TOOLS: readonly Tool[] = [publishReport]
