import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'

import type { BridgeTool } from '../src/bridge.ts'
import { SPAWN_TOOL, serveMcp } from '../src/mcp.ts'

interface Reply {
  id?: number
  result?: { tools?: { name: string }[]; content?: { text: string }[]; isError?: boolean }
}

/** 起一个进程内服务端，喂一行请求、收回一行应答。 */
const rpc = async (tool: BridgeTool | undefined, request: unknown): Promise<Reply> => {
  const input = new PassThrough()
  const output = new PassThrough()
  const listed = tool === undefined ? [] : [tool]
  serveMcp(input, output, {
    onSpawn: async () => ({ state: 'spawned', nodeId: 'web/x' as never }),
    ...(tool === undefined
      ? {}
      : {
          listTools: async () => listed,
          callTool: async () => 'ok',
        }),
  })
  const reply = new Promise<Reply>((resolve) => {
    let buffer = ''
    output.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      const index = buffer.indexOf('\n')
      if (index >= 0) resolve(JSON.parse(buffer.slice(0, index)) as Reply)
    })
  })
  input.write(`${JSON.stringify(request)}\n`)
  return reply
}

const echoTool: BridgeTool = {
  name: 'wh_echo_a',
  full: 'echo.a',
  description: '回声',
  inputSchema: { type: 'object' },
}

describe('MCP 工具面', () => {
  it('没有工具面时只列 wh_spawn', async () => {
    const reply = await rpc(undefined, { id: 1, method: 'tools/list' })
    expect(reply.result?.tools?.map((item) => item.name)).toEqual([SPAWN_TOOL])
  })

  it('有工具面时把自己的入口排在 wh_spawn 后面', async () => {
    const reply = await rpc(echoTool, { id: 1, method: 'tools/list' })
    expect(reply.result?.tools?.map((item) => item.name)).toEqual([SPAWN_TOOL, 'wh_echo_a'])
  })

  it('调用按拍平的名字找回全名', async () => {
    const seen: { name: string; args: Record<string, unknown> }[] = []
    const input = new PassThrough()
    const output = new PassThrough()
    serveMcp(input, output, {
      onSpawn: async () => ({ state: 'spawned', nodeId: 'web/x' as never }),
      listTools: async () => [echoTool],
      callTool: async (full, args) => {
        seen.push({ name: full, args })
        return '回了'
      },
    })
    const reply = new Promise<Reply>((resolve) => {
      output.on('data', (chunk: Buffer) =>
        resolve(JSON.parse(chunk.toString('utf8').split('\n')[0] ?? '{}') as Reply),
      )
    })
    input.write(
      `${JSON.stringify({ id: 2, method: 'tools/call', params: { name: 'wh_echo_a', arguments: { inputs: ['x'] } } })}\n`,
    )
    const answer = await reply
    expect(seen).toEqual([{ name: 'echo.a', args: { inputs: ['x'] } }])
    expect(answer.result?.content?.[0]?.text).toBe('回了')
  })

  it('快照只取一次', async () => {
    let fetches = 0
    const input = new PassThrough()
    const output = new PassThrough()
    serveMcp(input, output, {
      onSpawn: async () => ({ state: 'spawned', nodeId: 'web/x' as never }),
      listTools: async () => {
        fetches += 1
        return [echoTool]
      },
      callTool: async () => 'ok',
    })
    const replies: Reply[] = []
    output.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split('\n')) {
        if (line.trim() !== '') replies.push(JSON.parse(line) as Reply)
      }
    })
    input.write(`${JSON.stringify({ id: 1, method: 'tools/list' })}\n`)
    input.write(
      `${JSON.stringify({ id: 2, method: 'tools/call', params: { name: 'wh_echo_a', arguments: {} } })}\n`,
    )
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(replies).toHaveLength(2)
    expect(fetches).toBe(1)
  })

  it('不认识的工具名报错，不落到 wh_spawn', async () => {
    const reply = await rpc(echoTool, {
      id: 3,
      method: 'tools/call',
      params: { name: 'wh_nope_x', arguments: {} },
    })
    expect(reply.result?.isError).toBe(true)
    expect(reply.result?.content?.[0]?.text).toContain('未知工具')
  })

  it('工具抛错变成 isError，文字透传', async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    serveMcp(input, output, {
      onSpawn: async () => ({ state: 'spawned', nodeId: 'web/x' as never }),
      listTools: async () => [echoTool],
      callTool: async () => {
        throw new Error('plugin-timeout：掐断')
      },
    })
    const reply = new Promise<Reply>((resolve) => {
      output.on('data', (chunk: Buffer) =>
        resolve(JSON.parse(chunk.toString('utf8').split('\n')[0] ?? '{}') as Reply),
      )
    })
    input.write(
      `${JSON.stringify({ id: 4, method: 'tools/call', params: { name: 'wh_echo_a', arguments: {} } })}\n`,
    )
    const answer = await reply
    expect(answer.result?.isError).toBe(true)
    expect(answer.result?.content?.[0]?.text).toContain('plugin-timeout')
  })

  it('缺 arguments 直接报错', async () => {
    const reply = await rpc(echoTool, {
      id: 5,
      method: 'tools/call',
      params: { name: 'wh_echo_a' },
    })
    expect(reply.result?.isError).toBe(true)
    expect(reply.result?.content?.[0]?.text).toContain('缺 arguments')
  })
})
