import { Context } from '@deepseek-ai/cordis'
import {
  HOST_PLUGIN_TOOL,
  HOST_SKILL_TOOL,
  isToolName,
  mcpToolName,
  type ToolCtx,
} from '@wh/contracts'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { WH_TOOL_TIMEOUT_MS, registerWhTools } from '../src/manage.ts'
import { PluginHost, type PluginLogger } from '../src/host.ts'
import { list } from '../src/install.ts'
import { ToolRegistry } from '../src/tools.ts'

let root: string
let data: string
let ctx: Context
let host: PluginHost | undefined
let off: (() => void) | undefined

const logger: PluginLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
}

const toolCtx = (work: string): ToolCtx => ({
  signal: new AbortController().signal,
  node: 'a' as never,
  paths: { work, inbox: work, out: work },
  log: () => undefined,
})

const source = async (name: string): Promise<string> => {
  const dir = join(root, name)
  await mkdir(dir, { recursive: true })
  await writeFile(
    join(dir, 'plugin.json'),
    JSON.stringify({
      api: 1,
      name,
      version: '1.0.0',
      description: '探针',
      main: 'index.mjs',
      tools: [{ name, description: 'x', parameters: { type: 'object' } }],
    }),
  )
  await writeFile(
    join(dir, 'index.mjs'),
    `export default (ctx) => {
  ctx.tools.register({ name: '${name}', description: 'x', parameters: { type: 'object' }, run: async () => '${name}' })
}
`,
  )
  return dir
}

/** 起一个不带热加载的宿主，并把两个自装工具注册上。 */
const setup = async (withHost = true): Promise<void> => {
  await ctx.plugin(ToolRegistry)
  if (!withHost) {
    off = registerWhTools(ctx.tools, { dataRoot: data })
    return
  }
  host = new PluginHost(ctx, { dataRoot: data, tools: ctx.tools, logger })
  await host.loadAll()
  off = registerWhTools(ctx.tools, { dataRoot: data, host })
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'wh-manage-'))
  data = join(root, 'data')
  ctx = new Context()
  await mkdir(data, { recursive: true })
})

afterEach(async () => {
  off?.()
  await host?.dispose()
  host = undefined
  await ctx.fiber.dispose()
  await rm(root, { recursive: true, force: true })
})

describe('常开名字', () => {
  it('两个名字都算工具名，MCP 面原样保留', () => {
    expect(isToolName(HOST_PLUGIN_TOOL)).toBe(true)
    expect(isToolName(HOST_SKILL_TOOL)).toBe(true)
    expect(mcpToolName(HOST_PLUGIN_TOOL)).toBe('wh_plugin')
    expect(mcpToolName('echo.a')).toBe('wh_echo_a')
    expect(isToolName('wh_')).toBe(false)
    expect(isToolName('wh_Bad')).toBe(false)
  })

  it('注册进注册表，超时是 300 秒', async () => {
    await setup(false)
    expect(ctx.tools.list()).toEqual(['wh_plugin', 'wh_skill'])
    expect(WH_TOOL_TIMEOUT_MS).toBe(300_000)
  })
})

describe('参数校验', () => {
  it('缺 action、乱写 action、名字不合法都报 manage-args', async () => {
    await setup(false)
    const call = (args: Record<string, unknown>) => ctx.tools.call('wh_plugin', args, toolCtx(root))
    await expect(call({})).rejects.toMatchObject({ code: 'manage-args' })
    await expect(call({ action: 'burn' })).rejects.toMatchObject({ code: 'manage-args' })
    await expect(call({ action: 'remove', name: '-bad' })).rejects.toMatchObject({
      code: 'manage-args',
    })
  })

  it('install 要 path 或 spec，且只能给一个', async () => {
    await setup(false)
    const call = (args: Record<string, unknown>) => ctx.tools.call('wh_plugin', args, toolCtx(root))
    await expect(call({ action: 'install', name: 'x' })).rejects.toMatchObject({
      code: 'manage-args',
    })
    await expect(
      call({ action: 'install', name: 'x', path: root, spec: 'x@1.0.0' }),
    ).rejects.toMatchObject({ code: 'manage-args' })
  })
})

describe('没有宿主时', () => {
  it('装完只说下次生效，不假装已经能用', async () => {
    await setup(false)
    const dir = await source('late')
    const text = await ctx.tools.call(
      'wh_plugin',
      { action: 'install', name: 'late', path: dir },
      toolCtx(root),
    )
    expect(text).toContain('下次起会话生效')
    expect((await list(data, 'plugin')).map((entry) => entry.name)).toEqual(['late'])
  })
})

describe('有宿主时', () => {
  it('装完即时可调，卸完连工具一起收走', async () => {
    await setup()
    const dir = await source('live')
    const text = await ctx.tools.call(
      'wh_plugin',
      { action: 'install', name: 'live', path: dir },
      toolCtx(root),
    )
    expect(text).toContain('已装载')
    expect(await ctx.tools.call('live.live', {}, toolCtx(root))).toBe('live')

    const listed = await ctx.tools.call('wh_plugin', { action: 'list' }, toolCtx(root))
    expect(listed).toContain('live')
    expect(listed).toContain('active')

    const removed = await ctx.tools.call(
      'wh_plugin',
      { action: 'remove', name: 'live' },
      toolCtx(root),
    )
    expect(removed).toContain('已移除')
    expect(ctx.tools.list()).toEqual(['wh_plugin', 'wh_skill'])
    expect(await list(data, 'plugin')).toEqual([])
  })

  it('skill 工具走同一个核，但不会去碰宿主', async () => {
    await setup()
    const dir = join(root, 'notes')
    await mkdir(dir, { recursive: true })
    await writeFile(
      join(dir, 'skill.json'),
      JSON.stringify({
        api: 1,
        name: 'notes',
        version: '1.0.0',
        description: 'x',
        entry: 'SKILL.md',
      }),
    )
    await writeFile(join(dir, 'SKILL.md'), '---\nname: notes\ndescription: x\n---\n正文\n')
    const text = await ctx.tools.call(
      'wh_skill',
      { action: 'install', name: 'notes', path: dir },
      toolCtx(root),
    )
    expect(text).toContain('下次起会话生效')
    expect((await list(data, 'skill')).map((entry) => entry.name)).toEqual(['notes'])
  })
})
