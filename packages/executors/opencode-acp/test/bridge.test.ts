import { afterEach, describe, expect, it } from 'vitest'

import { openBridge, type Bridge, type BridgeTool } from '../src/bridge.ts'

let bridge: Bridge | undefined

afterEach(async () => {
  await bridge?.close()
  bridge = undefined
})

const tool: BridgeTool = {
  name: 'wh_echo_a',
  full: 'echo.a',
  description: '回声',
  inputSchema: { type: 'object' },
}

const post = async (url: string, body: unknown): Promise<{ status: number; body: unknown }> => {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: response.status, body: await response.json().catch(() => null) }
}

describe('回调口', () => {
  it('路径里的 token 不对就是 404', async () => {
    bridge = await openBridge({ spawn: async () => ({ state: 'spawned', nodeId: 'a' as never }) })
    const base = bridge.url.slice(0, bridge.url.lastIndexOf('/'))
    const response = await fetch(`${base}/wrong/spawn`)
    expect(response.status).toBe(404)
  })

  it('没装插件时目录是空的，调用 404', async () => {
    bridge = await openBridge({ spawn: async () => ({ state: 'spawned', nodeId: 'a' as never }) })
    const listed = (await (await fetch(`${bridge.url}/tools`)).json()) as { tools: unknown[] }
    expect(listed.tools).toEqual([])
    const called = await post(`${bridge.url}/tools`, { name: 'echo.a', args: {} })
    expect(called.status).toBe(404)
  })

  it('spawn 原样转给宿主', async () => {
    const seen: unknown[] = []
    bridge = await openBridge({
      spawn: async (request) => {
        seen.push(request)
        return { state: 'spawned', nodeId: 'web/x' as never }
      },
    })
    const result = await post(`${bridge.url}/spawn`, {
      name: 'x',
      kind: 'agent',
      contract: { objective: 'o', format: 'md', boundaries: ['b'] },
    })
    expect(result.status).toBe(200)
    expect(seen).toHaveLength(1)
    expect(result.body).toMatchObject({ state: 'spawned', nodeId: 'web/x' })
  })

  it('目录按快照吐，调用给全名与参数', async () => {
    const seen: { name: string; args: Record<string, unknown> }[] = []
    bridge = await openBridge({
      spawn: async () => ({ state: 'spawned', nodeId: 'a' as never }),
      tools: {
        list: () => [tool],
        call: async (name, args) => {
          seen.push({ name, args })
          return '回了'
        },
      },
    })
    const listed = (await (await fetch(`${bridge.url}/tools`)).json()) as { tools: BridgeTool[] }
    expect(listed.tools.map((item) => item.name)).toEqual(['wh_echo_a'])
    const called = await post(`${bridge.url}/tools`, { name: 'echo.a', args: { inputs: ['i'] } })
    expect(called.body).toEqual({ text: '回了' })
    expect(seen).toEqual([{ name: 'echo.a', args: { inputs: ['i'] } }])
  })

  it('工具抛错带码回来，仍算 200', async () => {
    bridge = await openBridge({
      spawn: async () => ({ state: 'spawned', nodeId: 'a' as never }),
      tools: {
        list: () => [tool],
        call: async () => {
          throw Object.assign(new Error('超时'), { code: 'plugin-timeout' })
        },
      },
    })
    const called = await post(`${bridge.url}/tools`, { name: 'echo.a', args: {} })
    expect(called.status).toBe(200)
    expect(called.body).toEqual({ error: '超时', code: 'plugin-timeout' })
  })

  it('缺 name 是 400', async () => {
    bridge = await openBridge({
      spawn: async () => ({ state: 'spawned', nodeId: 'a' as never }),
      tools: { list: () => [], call: async () => '' },
    })
    const called = await post(`${bridge.url}/tools`, { args: {} })
    expect(called.status).toBe(400)
  })

  it('args 不是对象时当空对象', async () => {
    const seen: unknown[] = []
    bridge = await openBridge({
      spawn: async () => ({ state: 'spawned', nodeId: 'a' as never }),
      tools: {
        list: () => [],
        call: async (_name, args) => {
          seen.push(args)
          return ''
        },
      },
    })
    await post(`${bridge.url}/tools`, { name: 'echo.a', args: 7 })
    expect(seen).toEqual([{}])
  })
})
