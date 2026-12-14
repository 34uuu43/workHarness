import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { SpawnRequest, SpawnResult } from '@wh/contracts'

/**
 * 父进程侧的回调口。MCP 工具子进程拿 HTTP 打回来 —— 它和调度器不在一个进程，
 * 而 MCP 的 stdout 已经归协议用了。
 *
 * 三条路：`POST /spawn/<token>` 扩节点、`GET /tools/<token>` 要目录、
 * `POST /tools/<token>` 调工具。只绑 127.0.0.1，路径里带一次性 token，端口随机。
 */
export interface BridgeTool {
  /** 已经是 MCP 面对外的名字（`wh_<plugin>_<tool>`）。 */
  readonly name: string
  /** 注册表里的全名，调用时原样发回来。 */
  readonly full: string
  readonly description: string
  readonly inputSchema: unknown
}

export interface BridgeToolGate {
  /** 会话建立时拍下的快照；之后注册表怎么变都不改本次列表。 */
  readonly list: () => readonly BridgeTool[]
  /** `fullName` 是全名 `<plugin>.<tool>`，由子进程从快照里换回来。 */
  readonly call: (fullName: string, args: Record<string, unknown>) => Promise<string>
}

export interface BridgeHandlers {
  readonly spawn: (request: SpawnRequest) => Promise<SpawnResult>
  /** 没装插件就没有这一段，目录只剩执行器自己的入口。 */
  readonly tools?: BridgeToolGate
}

export interface Bridge {
  /** 带一次性 token 的基址：子进程自己拼 `/spawn`、`/tools`。 */
  readonly url: string
  close(): Promise<void>
}

/** 工具参数不该有兆级，超了直接拒。 */
const MAX_BODY = 1 << 20

export async function openBridge(handlers: BridgeHandlers): Promise<Bridge> {
  const token = crypto.randomUUID()
  const server: Server = createServer((request, response) => {
    const json = (status: number, payload: unknown): void => {
      response
        .writeHead(status, { 'content-type': 'application/json' })
        .end(JSON.stringify(payload))
    }
    const path = (request.url ?? '/').split('?')[0] ?? '/'
    const [head, route] = path.split('/').filter((part) => part !== '')
    if (head !== token) {
      response.writeHead(404).end()
      return
    }

    if (route === 'spawn' && request.method === 'POST') {
      readBody(request)
        .then(async (text) => {
          const body = JSON.parse(text) as SpawnRequest
          json(200, await handlers.spawn(body))
        })
        .catch((error: unknown) => json(400, { message: messageOf(error) }))
      return
    }

    if (route === 'tools' && request.method === 'GET') {
      json(200, { tools: handlers.tools?.list() ?? [] })
      return
    }

    if (route === 'tools' && request.method === 'POST') {
      const gate = handlers.tools
      if (gate === undefined) {
        json(404, { message: '这个节点没有工具面' })
        return
      }
      readBody(request)
        .then(async (text) => {
          const body = JSON.parse(text) as { name?: unknown; args?: unknown }
          if (typeof body.name !== 'string') throw new Error('缺 name')
          const args =
            body.args === null || typeof body.args !== 'object'
              ? {}
              : (body.args as Record<string, unknown>)
          try {
            json(200, { text: await gate.call(body.name as string, args) })
          } catch (error) {
            const code = (error as { code?: unknown }).code
            json(200, {
              error: messageOf(error),
              code: typeof code === 'string' ? code : 'tool-failed',
            })
          }
        })
        .catch((error: unknown) => json(400, { message: messageOf(error) }))
      return
    }

    response.writeHead(404).end()
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') {
    server.close()
    throw new Error('回调口没有拿到端口')
  }

  return {
    url: `http://127.0.0.1:${address.port}/${token}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    request.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new Error(`请求体超过 ${MAX_BODY} 字节`))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    request.on('error', reject)
  })
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)
