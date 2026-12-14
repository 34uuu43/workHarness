import type { Budget, ContextPack, Node, ToolDescriptor } from '@wh/contracts'
import { HOST_TOOL_TEXT, HOST_TOOLS, SUMMARY_MAX_BYTES } from '@wh/contracts'

const originText = (origin: ContextPack['entries'][number]['origin']): string =>
  origin.kind === 'graph' ? `图入参 ${origin.name}` : `节点 ${origin.node} 的 ${origin.path}`

/**
 * 契约简报。运行期生成，只有契约与包清单，不含任何对话。
 * 固定小节顺序，方便人读，也方便回放时做文本 diff。
 * `available` 是**确实装上**的声明工具，用来带说明；没装上的照名字标 `未装机`。
 */
export function briefOf(
  node: Node,
  pack: ContextPack,
  budget: Budget,
  available: readonly ToolDescriptor[] = [],
): string {
  const lines: string[] = []

  lines.push(`# 节点 ${node.id}`, '')
  lines.push(
    '你只看得见 `inbox/` 里的这些文件。看不见父目录、祖先和兄弟节点。',
    '需要别的东西，要由父节点递进来。',
    '',
  )
  lines.push('## 目标', '', node.contract.objective, '')
  lines.push('## 产出格式', '', node.contract.format, '')
  lines.push('## 边界', '')
  for (const boundary of node.contract.boundaries) lines.push(`- ${boundary}`)
  lines.push('')
  lines.push('## 工具', '')
  // 自装工具在 agent 上常开，白名单里再写一遍只算重复，这里滤掉。
  const tools = (node.contract.tools ?? []).filter(
    (name) => node.kind !== 'agent' || HOST_TOOL_TEXT[name] === undefined,
  )
  if (node.kind === 'agent') {
    for (const name of HOST_TOOLS) {
      lines.push(`- \`${name}\` — ${HOST_TOOL_TEXT[name]}（白名单之外常开）`)
    }
  }
  if (tools.length === 0) {
    lines.push(
      node.kind === 'agent'
        ? '没有其它插件工具；缺什么可以自己装，或让父节点递进来。'
        : '无（只能用 shell 与本目录）',
      '',
    )
  } else {
    // 只展开名字不够用：模型得知道每个工具干什么。没装上的如实标出来。
    const known = new Map(available.map((tool) => [tool.name, tool.description]))
    for (const name of tools) {
      const description = known.get(name)
      lines.push(
        description === undefined ? `- \`${name}\`（未装机）` : `- \`${name}\` — ${description}`,
      )
    }
    lines.push('')
  }
  lines.push('## 可用输入（`inbox/`，只读）', '')
  if (pack.entries.length === 0) {
    lines.push('无输入，按目标自行展开。', '')
  } else {
    for (const entry of pack.entries) {
      lines.push(
        `- \`inbox/${entry.as}\` — ${originText(entry.origin)}，${entry.bytes} 字节，sha256 ${entry.sha256.slice(0, 12)}`,
      )
    }
    lines.push('')
  }
  lines.push('## 预算', '')
  lines.push(
    `tokens ${budget.tokens} · 墙钟 ${budget.wallMs}ms · 磁盘 ${budget.diskBytes} 字节`,
    '',
  )
  lines.push('## 交回', '')
  lines.push(`产物写到 \`out/\`，只收这里声明过的路径：`)
  for (const output of node.outputs) {
    const mark =
      output.path === 'summary.md'
        ? '（必填，≤8192 字节）'
        : output.maxBytes === undefined
          ? ''
          : `（≤${output.maxBytes} 字节）`
    lines.push(`- \`out/${output.path}\` ${output.mediaType} ${mark}`.trimEnd())
  }
  if (!node.outputs.some((o) => o.path === 'summary.md')) {
    lines.push(`- \`out/summary.md\`（必填，≤${SUMMARY_MAX_BYTES} 字节）`)
  }
  lines.push('', '`work/` 可以随便写，跑完只剩声明的产物会被收走。', '')

  return lines.join('\n')
}
