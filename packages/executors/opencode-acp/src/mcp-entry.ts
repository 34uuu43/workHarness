// MCP 工具进程：说 `wh_spawn` 与（有的话）本节点的插件工具。
// 一律打回父进程的 HTTP 回调口，env 里带 `WH_BRIDGE_URL`（已含一次性 token）。
import type { SpawnRequest, SpawnResult } from '@wh/contracts'
import type { BridgeTool } from './bridge.ts'
import { serveMcp } from './mcp.ts'

const base = process.env['WH_BRIDGE_URL']
if (base === undefined) {
  process.stderr.write('WH_BRIDGE_URL 没给\n')
  process.exit(1)
}

const at = (route: string): string => `${base}/${route}`

async function read<T>(response: Response): Promise<T> {
  const body = (await response.json()) as T | { message?: string }
  if (!response.ok)
    throw new Error((body as { message?: string }).message ?? `回调口 ${response.status}`)
  return body as T
}

const onSpawn = async (request: SpawnRequest): Promise<SpawnResult> => {
  const response = await fetch(at('spawn'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(request),
  })
  return read<SpawnResult>(response)
}

const listTools = async (): Promise<readonly BridgeTool[]> => {
  const response = await fetch(at('tools'))
  const body = await read<{ tools: BridgeTool[] }>(response)
  return body.tools
}

const callTool = async (full: string, args: Record<string, unknown>): Promise<string> => {
  const response = await fetch(at('tools'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: full, args }),
  })
  const body = await read<{ text?: string; error?: string; code?: string }>(response)
  if (body.error !== undefined) {
    throw new Error(body.code === undefined ? body.error : `${body.code}：${body.error}`)
  }
  return body.text ?? ''
}

serveMcp(process.stdin, process.stdout, {
  onSpawn,
  listTools,
  callTool,
  log: (line) => process.stderr.write(`${line}\n`),
})
