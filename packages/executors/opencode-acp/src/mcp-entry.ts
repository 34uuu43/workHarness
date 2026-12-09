// MCP 工具进程：只说 `wh_spawn`，调用转发给父进程的 HTTP 回调口。
// 由 ACP 以 `node --import tsx mcp-entry.ts` 起，env 里带 `WH_SPAWN_URL`。
import type { SpawnRequest, SpawnResult } from '@wh/contracts'
import { serveMcp } from './mcp.ts'

const url = process.env['WH_SPAWN_URL']
if (url === undefined) {
  process.stderr.write('WH_SPAWN_URL 没给\n')
  process.exit(1)
}

const onSpawn = async (request: SpawnRequest): Promise<SpawnResult> => {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(request),
  })
  const body = (await response.json()) as SpawnResult | { message?: string }
  if (!response.ok)
    throw new Error((body as { message?: string }).message ?? `回调口 ${response.status}`)
  return body as SpawnResult
}

serveMcp(process.stdin, process.stdout, {
  onSpawn,
  log: (line) => process.stderr.write(`${line}\n`),
})
