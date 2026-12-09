import { createServer, type Server } from 'node:http'
import type { SpawnRequest, SpawnResult } from '@wh/contracts'

/**
 * 父进程侧的 spawn 回调口。MCP 工具子进程拿 HTTP 打回来 —— 它和调度器不在一个进程，
 * 而 MCP 的 stdout 已经归协议用了。
 *
 * 只绑 127.0.0.1，路径里带一次性 token，端口随机。
 */
export interface SpawnBridge {
  readonly url: string
  close(): Promise<void>
}

export async function openSpawnBridge(
  onSpawn: (request: SpawnRequest) => Promise<SpawnResult>,
): Promise<SpawnBridge> {
  const token = crypto.randomUUID()
  const server: Server = createServer((request, response) => {
    if (request.method !== 'POST' || request.url !== `/spawn/${token}`) {
      response.writeHead(404).end()
      return
    }

    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      void (async () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as SpawnRequest
          const result = await onSpawn(body)
          response
            .writeHead(200, { 'content-type': 'application/json' })
            .end(JSON.stringify(result))
        } catch (error) {
          response
            .writeHead(400, { 'content-type': 'application/json' })
            .end(
              JSON.stringify({ message: error instanceof Error ? error.message : String(error) }),
            )
        }
      })()
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') {
    server.close()
    throw new Error('回调口没有拿到端口')
  }

  return {
    url: `http://127.0.0.1:${address.port}/spawn/${token}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}
