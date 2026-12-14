import { Context } from '@deepseek-ai/cordis'
import type { Node, NodeId, NodePaths, Tool } from '@wh/contracts'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { ToolRegistry, dropTools, toolHostFor } from '../src/tools.ts'

const node = (over: Partial<Node> = {}): Node =>
  ({
    id: 'web' as NodeId,
    kind: 'agent',
    contract: { objective: 'x', format: 'md', boundaries: ['y'] },
    outputs: [{ path: 'summary.md', mediaType: 'text/markdown' }],
    ...over,
  }) as Node

const paths = { work: 'C:/n/work', inbox: 'C:/n/inbox', out: 'C:/n/out' } as NodePaths

const tool = (name: string): Tool => ({
  name,
  description: `${name} 的说明`,
  parameters: { type: 'object' },
  run: async (args) => `${name}:${String(args['inputs'] ?? '')}`,
})

let ctx: Context
let registry: ToolRegistry

beforeEach(async () => {
  ctx = new Context()
  await ctx.plugin(ToolRegistry)
  registry = ctx.tools
  const echo = registry.bind('echo', ['a', 'b'], 5_000)
  echo.register(tool('a'))
  echo.register(tool('b'))
})

afterEach(async () => {
  await ctx.fiber.dispose()
})

describe('注册表目录', () => {
  it('describe 只给名字、说明与参数表，没有 run', () => {
    expect(registry.describe('echo.a')).toEqual({
      name: 'echo.a',
      description: 'a 的说明',
      parameters: { type: 'object' },
    })
    expect(registry.describe('nope.x')).toBeUndefined()
  })

  it('dropTools 只摘该插件的', () => {
    const other = registry.bind('other', ['c'], 1_000)
    other.register(tool('c'))
    expect(dropTools(registry, 'echo')).toBe(2)
    expect(registry.list()).toEqual(['other.c'])
  })
})

describe('工具面工厂', () => {
  it('一个插件都没装时没有面', async () => {
    const empty = new Context()
    await empty.plugin(ToolRegistry)
    try {
      expect(toolHostFor(empty.tools)(node(), paths, () => undefined)).toBeUndefined()
    } finally {
      await empty.fiber.dispose()
    }
  })

  it('agent 节点没写 contract.tools 就没有面', () => {
    expect(toolHostFor(registry)(node(), paths, () => undefined)).toBeUndefined()
  })

  it('agent 节点按白名单收窄，未装的名字不出现', async () => {
    const host = toolHostFor(registry)(
      node({
        contract: { objective: 'x', format: 'md', boundaries: [], tools: ['echo.b', 'ghost.z'] },
      }),
      paths,
      () => undefined,
    )
    expect(host?.list().map((item) => item.name)).toEqual(['echo.b'])
    await expect(host?.call('echo.b', { inputs: 'i' }, new AbortController().signal)).resolves.toBe(
      'b:i',
    )
  })

  it('tool 节点拿到整张面', () => {
    const host = toolHostFor(registry)(
      node({ kind: 'tool', tool: 'echo.a' }),
      paths,
      () => undefined,
    )
    expect(host?.list().map((item) => item.name)).toEqual(['echo.a', 'echo.b'])
  })

  it('调用把三个目录与日志传给工具', async () => {
    const lines: string[] = []
    const host = toolHostFor(registry)(node({ kind: 'tool' }), paths, (line) => lines.push(line))
    const seen: unknown[] = []
    const probe = registry.bind('probe', ['p'], 5_000)
    probe.register({
      name: 'p',
      description: '探',
      parameters: { type: 'object' },
      run: async (_args, toolCtx) => {
        seen.push(toolCtx.paths, toolCtx.node)
        toolCtx.log('打点')
        return 'ok'
      },
    })
    await host?.call('probe.p', {}, new AbortController().signal)
    expect(seen).toEqual([paths, 'web'])
    expect(lines).toEqual(['打点'])
  })

  it('常开名字在 agent 上永远出现，不进白名单也照给', () => {
    registry.register('wh_plugin', 'wh', tool('plugin'), { timeoutMs: 5_000 })
    registry.register('wh_skill', 'wh', tool('skill'), { timeoutMs: 5_000 })
    expect(registry.list()).toEqual(['echo.a', 'echo.b', 'wh_plugin', 'wh_skill'])
    // 常开名是真正的全名，不走 `<plugin>.<tool>` 拼装。
    const host = toolHostFor(registry, ['wh_plugin', 'wh_skill'])(node(), paths, () => undefined)
    expect(host?.list().map((item) => item.name)).toEqual(['wh_plugin', 'wh_skill'])
  })

  it('agent 写了白名单也照样带上常开名', () => {
    registry.register('wh_plugin', 'wh', tool('plugin'), { timeoutMs: 5_000 })
    const host = toolHostFor(registry, ['wh_plugin'])(
      node({ contract: { objective: 'x', format: 'md', boundaries: [], tools: ['echo.b'] } }),
      paths,
      () => undefined,
    )
    expect(host?.list().map((item) => item.name)).toEqual(['echo.b', 'wh_plugin'])
  })
})
