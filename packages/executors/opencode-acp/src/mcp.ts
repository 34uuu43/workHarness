import type { spawn } from 'node:child_process'
import type { SpawnRequest, SpawnResult } from '@wh/contracts'
import type { BridgeTool } from './bridge.ts'

/**
 * 宿主挂给节点的 stdio MCP。默认只有 `wh_spawn` —— 动态图唯一的扩口。
 * 节点声明了 `contract.tools` 时，再按白名单多出插件工具，名字是
 * `wh_<plugin>_<tool>`，调用打回父进程的回调口。
 *
 * 服务端也走"按行 JSON"，和 ACP 一样；不引 SDK，省依赖也省版本漂移。
 */
export const SPAWN_TOOL = 'wh_spawn'

export const SPAWN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['name', 'kind', 'contract'],
  properties: {
    name: { type: 'string', description: 'slug，参与子节点 id' },
    kind: { enum: ['agent', 'tool', 'join'] },
    contract: {
      type: 'object',
      required: ['objective', 'format', 'boundaries'],
      additionalProperties: false,
      properties: {
        objective: { type: 'string' },
        format: { type: 'string' },
        boundaries: { type: 'array', items: { type: 'string' }, minItems: 1 },
        tools: { type: 'array', items: { type: 'string' } },
      },
    },
    inputs: {
      type: 'array',
      items: {
        type: 'object',
        required: ['from'],
        properties: {
          from: {
            oneOf: [
              {
                type: 'object',
                required: ['kind', 'node', 'path'],
                properties: {
                  kind: { const: 'node' },
                  node: { type: 'string' },
                  path: { type: 'string' },
                },
              },
              {
                type: 'object',
                required: ['kind', 'name'],
                properties: { kind: { const: 'graph' }, name: { type: 'string' } },
              },
            ],
          },
          as: { type: 'string' },
          required: { type: 'boolean' },
        },
      },
    },
    outputs: {
      type: 'array',
      items: {
        type: 'object',
        required: ['path', 'mediaType'],
        properties: {
          path: { type: 'string' },
          mediaType: { type: 'string' },
          maxBytes: { type: 'number' },
          required: { type: 'boolean' },
        },
      },
    },
    needs: { type: 'array', items: { type: 'string' } },
    await: { type: 'boolean', description: '默认 true：挂住到子节点终态并返回摘要' },
    budget: { type: 'object' },
    share: { const: 'level' },
    gate: { type: 'object' },
    tool: { type: 'string', description: 'kind=tool 必填' },
  },
} as const

interface Message {
  readonly jsonrpc?: string | undefined
  readonly id?: number | undefined
  readonly method?: string | undefined
  readonly params?: Record<string, unknown> | undefined
  readonly result?: unknown
}

export interface McpServerOptions {
  readonly onSpawn: (request: SpawnRequest) => Promise<SpawnResult>
  /** 本节点的工具快照；缺省 = 只有 `wh_spawn`。只取一次，之后钉住。 */
  readonly listTools?: () => Promise<readonly BridgeTool[]>
  /** 收到的是**全名**（`<plugin>.<tool>`），MCP 名字到这里已经换回来了。 */
  readonly callTool?: (fullName: string, args: Record<string, unknown>) => Promise<string>
  readonly log?: (line: string) => void
}

/** 进程内建服务端；返回可写流（测试可直接喂）。 */
export function serveMcp(
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
  options: McpServerOptions,
): void {
  const send = (payload: Message): void => {
    output.write(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`)
  }

  // 目录只取一次就钉住：父进程那边本来也是会话级快照，同一次会话里名字必须稳定。
  // 记的是 promise，两条请求并发进来也只打一次父进程。
  let loaded: Promise<readonly BridgeTool[]> | null = null
  const tools = async (): Promise<readonly BridgeTool[]> => {
    loaded ??= options.listTools === undefined ? Promise.resolve([]) : options.listTools()
    try {
      return await loaded
    } catch (error) {
      loaded = null
      throw error
    }
  }

  let buffer = ''
  input.setEncoding('utf8')
  input.on('data', (chunk: string) => {
    buffer += chunk
    let index: number
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (line === '') continue
      let message: Message
      try {
        message = JSON.parse(line) as Message
      } catch {
        options.log?.(`[mcp] 坏行：${line.slice(0, 120)}`)
        continue
      }
      void handle(message, send, options, tools)
    }
  })
}

async function handle(
  message: Message,
  send: (payload: Message) => void,
  options: McpServerOptions,
  tools: () => Promise<readonly BridgeTool[]>,
): Promise<void> {
  if (message.method === 'initialize') {
    send({
      id: message.id,
      result: {
        protocolVersion: (message.params?.['protocolVersion'] as string) ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'wh-spawn', version: '0.0.1' },
      },
    })
    return
  }
  if (message.method === 'notifications/initialized') return

  if (message.method === 'tools/list') {
    const extra = options.listTools === undefined ? [] : await tools().catch(() => [])
    send({
      id: message.id,
      result: {
        tools: [
          {
            name: SPAWN_TOOL,
            description:
              '扩一个子节点。默认等它终结并返回摘要（≤8 KB）；await:false 才并行。被拒与失败都走返回值，不抛错。',
            inputSchema: SPAWN_SCHEMA,
          },
          ...extra.map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          })),
        ],
      },
    })
    return
  }

  if (message.method !== 'tools/call') {
    if (message.id !== undefined) send({ id: message.id, result: {} })
    return
  }

  const name = message.params?.['name']
  const args = message.params?.['arguments']
  if (args === undefined || typeof args !== 'object' || args === null) {
    send({
      id: message.id,
      result: { isError: true, content: [{ type: 'text', text: '缺 arguments' }] },
    })
    return
  }

  if (name !== SPAWN_TOOL) {
    if (typeof name !== 'string' || options.callTool === undefined) {
      send({
        id: message.id,
        result: { isError: true, content: [{ type: 'text', text: `未知工具：${String(name)}` }] },
      })
      return
    }
    // MCP 名字是拍平的（`wh_a_b`），注册表要的是全名（`a.b`）。
    const matched = (await tools().catch(() => [])).find((tool) => tool.name === name)
    if (matched === undefined) {
      send({
        id: message.id,
        result: { isError: true, content: [{ type: 'text', text: `未知工具：${name}` }] },
      })
      return
    }
    try {
      const text = await options.callTool(matched.full, args as Record<string, unknown>)
      send({ id: message.id, result: { content: [{ type: 'text', text }] } })
    } catch (error) {
      send({
        id: message.id,
        result: {
          isError: true,
          content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
        },
      })
    }
    return
  }

  try {
    const result = await options.onSpawn(args as SpawnRequest)
    send({ id: message.id, result: { content: [{ type: 'text', text: JSON.stringify(result) }] } })
  } catch (error) {
    send({
      id: message.id,
      result: {
        isError: true,
        content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
      },
    })
  }
}

export interface McpHandle {
  readonly child: ReturnType<typeof spawn>
  close(): void
}

/**
 * ACP `session/new` 要的 mcpServers 条目形状；`url` 是父进程回调口的基址。
 *
 * 起的是 `.ts` 源码：Node 22 自带类型擦除（`--experimental-strip-types`），
 * 不依赖 `tsx`，也就不会因为 ACP 子进程的 cwd 是节点 `work/` 而解析不到。
 * 编译产物在旁边时优先用 `.js`，那时不用任何 flag。
 */
export function mcpServerEntry(entry: string, url: string): Record<string, unknown> {
  return {
    name: 'wh',
    command: process.execPath,
    args: [...(entry.endsWith('.ts') ? ['--experimental-strip-types'] : []), entry],
    env: [{ name: 'WH_BRIDGE_URL', value: url }],
  }
}
