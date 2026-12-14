import { Context } from '@deepseek-ai/cordis'
import { MAX_TOOL_TEXT, type NodeId, type ToolCtx } from '@wh/contracts'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { PluginHost, inspect, type PluginLogger } from '../src/host.ts'
import { install, list, setEnabled } from '../src/install.ts'
import { extensionRoot } from '../src/layout.ts'
import { parseState, applyFault, clearFaults, readState, noteFault } from '../src/state.ts'
import { ToolRegistry } from '../src/tools.ts'
import { createWh } from '../src/wh.ts'

let root: string
let data: string
let ctx: Context
let host: PluginHost | undefined

const logger: PluginLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
}

const toolCtx = (work: string): ToolCtx => ({
  signal: new AbortController().signal,
  node: 'a' as NodeId,
  paths: { work, inbox: work, out: work },
  log: () => undefined,
})

const source = async (
  parent: string,
  name: string,
  body: string,
  over: Record<string, unknown> = {},
) => {
  const dir = join(parent, name)
  await mkdir(dir, { recursive: true })
  await writeFile(
    join(dir, 'plugin.json'),
    JSON.stringify({
      api: 1,
      name,
      version: '1.0.0',
      description: '探针',
      main: 'index.mjs',
      ...over,
    }),
  )
  await writeFile(join(dir, 'index.mjs'), body)
  return dir
}

const installed = async (name: string, body: string, over: Record<string, unknown> = {}) => {
  const dir = await source(root, name, body, over)
  await install({ dataRoot: data, kind: 'plugin', name, path: dir })
}

const makeHost = async (over: { activationTimeoutMs?: number } = {}): Promise<PluginHost> => {
  await ctx.plugin(ToolRegistry)
  host = new PluginHost(ctx, { dataRoot: data, tools: ctx.tools, logger, ...over })
  return host
}

/** 文件写入是异步的，轮询到条件成立为止，别用裸 sleep 赌时间。 */
const until = async (ok: () => Promise<boolean>, ms = 2_000): Promise<void> => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await ok()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('等待超时')
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'wh-host-'))
  data = join(root, 'data')
  ctx = new Context()
})

afterEach(async () => {
  await host?.dispose()
  host = undefined
  await ctx.fiber.dispose()
  await rm(root, { recursive: true, force: true })
})

describe('装载与工具面', () => {
  it('声明过的工具能注册、能调用，卸载后工具面为空', async () => {
    await installed(
      'echo',
      `export default (ctx) => {
        ctx.tools.register({
          name: 'echo',
          description: '原样返回',
          parameters: { type: 'object' },
          run: async (args) => String(args['text'] ?? ''),
        })
      }
`,
      { tools: [{ name: 'echo', description: '原样返回', parameters: { type: 'object' } }] },
    )
    const h = await makeHost()
    await h.loadAll()
    expect(h.status('echo')?.status).toBe('active')
    expect(ctx.tools.list()).toEqual(['echo.echo'])
    await expect(ctx.tools.call('echo.echo', { text: 'hi' }, toolCtx(root))).resolves.toBe('hi')

    await h.dispose()
    expect(ctx.tools.list()).toEqual([])
  })

  it('注册了没声明的工具算激活失败', async () => {
    await installed(
      'extra',
      `export default (ctx) => {
        ctx.tools.register({ name: 'hidden', description: 'x', parameters: { type: 'object' }, run: async () => 'x' })
      }
`,
    )
    const h = await makeHost()
    await h.load()
    expect(h.status('extra')).toBeUndefined()
    expect(ctx.tools.list()).toEqual([])
    const state = await readState(data)
    expect(state['extra']?.faults).toHaveLength(1)
  })

  it('声明了工具却没注册也算失败', async () => {
    await installed('quiet', 'export default () => {}\n', {
      tools: [{ name: 'a', description: 'x', parameters: { type: 'object' } }],
    })
    const h = await makeHost()
    await h.load()
    expect(h.status('quiet')).toBeUndefined()
  })

  it('超过 64 KB 的返回被截断并注明', async () => {
    await installed(
      'big',
      `export default (ctx) => {
        ctx.tools.register({ name: 'big', description: 'x', parameters: { type: 'object' }, run: async () => 'x'.repeat(${MAX_TOOL_TEXT + 10}) })
      }
`,
      { tools: [{ name: 'big', description: 'x', parameters: { type: 'object' } }] },
    )
    const h = await makeHost()
    await h.loadAll()
    const text = await ctx.tools.call('big.big', {}, toolCtx(root))
    expect(text.length).toBeLessThanOrEqual(MAX_TOOL_TEXT + 40)
    expect(text).toContain('截断')
  })

  it('工具超时抛 plugin-timeout 并记一次故障', async () => {
    await installed(
      'slow',
      `export default (ctx) => {
        ctx.tools.register({ name: 'slow', description: 'x', parameters: { type: 'object' }, run: () => new Promise(() => {}) })
      }
`,
      {
        timeoutMs: 40,
        tools: [{ name: 'slow', description: 'x', parameters: { type: 'object' } }],
      },
    )
    const h = await makeHost()
    await h.loadAll()
    await expect(ctx.tools.call('slow.slow', {}, toolCtx(root))).rejects.toMatchObject({
      code: 'plugin-timeout',
    })
    await until(async () => ((await readState(data))['slow']?.faults.length ?? 0) === 1)
    expect((await readState(data))['slow']?.faults).toHaveLength(1)
  })

  it('跑被外部取消时工具抛错不算故障', async () => {
    await installed(
      'away',
      `export default (ctx) => {
        ctx.tools.register({ name: 'away', description: 'x', parameters: { type: 'object' }, run: async (_, tc) => { throw new Error('cancelled ' + tc.signal.aborted) } })
      }
`,
      { tools: [{ name: 'away', description: 'x', parameters: { type: 'object' } }] },
    )
    const h = await makeHost()
    await h.loadAll()
    const controller = new AbortController()
    controller.abort()
    await expect(
      ctx.tools.call('away.away', {}, { ...toolCtx(root), signal: controller.signal }),
    ).rejects.toThrow(/cancelled true/)
    // 不记故障：state 里没有条目或计数仍为 0。
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect((await readState(data))['away']?.faults.length ?? 0).toBe(0)
  })

  it('找不到工具抛 tool-not-found，不记故障', async () => {
    await makeHost()
    await expect(ctx.tools.call('nope.nope', {}, toolCtx(root))).rejects.toMatchObject({
      code: 'tool-not-found',
    })
    expect(ctx.tools.list()).toEqual([])
  })

  it('工具抛出算一次故障，调用方拿到原错误', async () => {
    await installed(
      'angry',
      `export default (ctx) => {
        ctx.tools.register({ name: 'yell', description: 'x', parameters: { type: 'object' }, run: async () => { throw new Error('嗷') } })
      }
`,
      { tools: [{ name: 'yell', description: 'x', parameters: { type: 'object' } }] },
    )
    const h = await makeHost()
    await h.loadAll()
    await expect(ctx.tools.call('angry.yell', {}, toolCtx(root))).rejects.toThrow(/嗷/)
    await until(async () => ((await readState(data))['angry']?.faults.length ?? 0) === 1)
  })

  it('重名工具第二次注册抛 tool-conflict', async () => {
    await makeHost()
    const tool = {
      name: 'dup',
      description: 'x',
      parameters: { type: 'object' },
      run: async () => '',
    }
    ctx.tools.register('p.dup', 'p', tool, { timeoutMs: 100 })
    expect(() => ctx.tools.register('p.dup', 'p', tool, { timeoutMs: 100 })).toThrow(/已注册/)
    expect(() => ctx.tools.register('9bad', 'p', tool, { timeoutMs: 100 })).toThrow(/不合法/)
  })
})

describe('激活失败与熔断', () => {
  it('激活抛错三次后隔离，第四次不再装载', async () => {
    await installed('boom', `export default () => { throw new Error('炸') }\n`)
    const h = await makeHost()
    for (let i = 0; i < 3; i += 1) await h.load('boom')
    expect((await readState(data))['boom']?.quarantinedAt).toBeTypeOf('number')
    await expect(h.load('boom')).rejects.toMatchObject({ code: 'plugin-quarantined' })
    const views = await inspect(data)
    expect(views.map((view) => view.status)).toEqual(['quarantined'])
  })

  it('激活卡住超过时限算故障', async () => {
    await installed('hang', 'export default async () => { await new Promise(() => {}) }\n')
    const h = await makeHost({ activationTimeoutMs: 40 })
    await h.load('hang')
    expect(h.status('hang')).toBeUndefined()
    expect((await readState(data))['hang']?.faults).toHaveLength(1)
  })

  it('缺 inject 的服务算 pending，不算故障；服务出现后转 active', async () => {
    await installed(
      'later',
      `const plugin = (ctx) => {
        ctx.tools.register({ name: 'later', description: 'x', parameters: { type: 'object' }, run: async () => 'ok' })
      }
      plugin.inject = ['widget']
      export default plugin
`,
      { tools: [{ name: 'later', description: 'x', parameters: { type: 'object' } }] },
    )
    const h = await makeHost({ activationTimeoutMs: 60 })
    await h.load('later')
    expect(h.status('later')?.status).toBe('pending')
    expect(h.status('later')?.pending).toEqual(['widget'])
    expect((await readState(data))['later']?.faults ?? []).toHaveLength(0)

    const drop = ctx.provide('widget', {})
    for (let i = 0; i < 100 && h.status('later')?.status !== 'active'; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(h.status('later')?.status).toBe('active')
    expect(ctx.tools.list()).toEqual(['later.later'])
    drop()
  })
})

describe('上下文边界', () => {
  it('插件看不到执行器与调度器，拿得到 tools/wh/事件', async () => {
    await installed(
      'probe',
      `export default async (ctx) => {
        await ctx.wh.fs.write('seen.json', JSON.stringify({
          executors: ctx.executors === undefined,
          executorsIn: 'executors' in ctx,
          tools: typeof ctx.tools.register,
          emit: typeof ctx.emit,
        }))
      }
`,
      { permissions: ['fs:write'] },
    )
    const h = await makeHost()
    await h.loadAll()
    const seen = JSON.parse(
      await readFile(join(extensionRoot(data, 'plugin', 'probe'), 'seen.json'), 'utf8'),
    )
    expect(seen).toEqual({
      executors: true,
      executorsIn: false,
      tools: 'function',
      emit: 'function',
    })
  })

  it('inject 过的服务可以读到', async () => {
    ctx.provide('widget', { level: 7 })
    await installed(
      'peek',
      `const plugin = async (ctx) => {
        await ctx.wh.fs.write('level.txt', String(ctx.widget.level))
      }
      plugin.inject = ['widget']
      export default plugin
`,
      { permissions: ['fs:write'] },
    )
    const h = await makeHost()
    await h.loadAll()
    expect(await readFile(join(extensionRoot(data, 'plugin', 'peek'), 'level.txt'), 'utf8')).toBe(
      '7',
    )
  })

  it('没声明的权限抛 permission-denied', async () => {
    const dir = await source(root, 'gated', 'export default () => {}\n')
    const wh = createWh({ dataRoot: data, dir, permissions: new Set() })
    await expect(wh.fs.read('plugin.json')).rejects.toMatchObject({ code: 'permission-denied' })
    await expect(wh.fetch('http://127.0.0.1:1/')).rejects.toMatchObject({
      code: 'permission-denied',
    })
    expect(() => wh.env('PATH')).toThrow(/EACCES/)
  })

  it('fs 写出不去插件目录', async () => {
    const dir = await source(root, 'jail', 'export default () => {}\n')
    const wh = createWh({ dataRoot: data, dir, permissions: new Set(['fs:read', 'fs:write']) })
    await expect(wh.fs.read('../../../etc/passwd')).rejects.toMatchObject({
      code: 'permission-denied',
    })
    await expect(wh.fs.write('sub/a.txt', 'hi')).resolves.toBeUndefined()
    expect(await readFile(join(dir, 'sub/a.txt'), 'utf8')).toBe('hi')
  })
})

describe('状态判定', () => {
  it('文件改了算 drift，不装载也不记故障', async () => {
    await installed('drift', 'export default () => {}\n')
    await writeFile(
      join(extensionRoot(data, 'plugin', 'drift'), 'index.mjs'),
      'export default () => 1\n',
    )
    const h = await makeHost()
    await expect(h.load('drift')).rejects.toMatchObject({ code: 'extension-drift' })
    expect((await readState(data))['drift']).toBeUndefined()
    expect((await inspect(data)).map((view) => view.status)).toEqual(['drift'])
  })

  it('停用后不装载，启用后恢复', async () => {
    await installed('off', 'export default () => {}\n')
    await setEnabled(data, 'plugin', 'off', false)
    const h = await makeHost()
    await expect(h.load('off')).rejects.toMatchObject({ code: 'plugin-disabled' })
    expect((await list(data, 'plugin')).map((entry) => entry.state)).toEqual(['disabled'])
    await setEnabled(data, 'plugin', 'off', true)
    await h.loadAll()
    expect(h.status('off')?.status).toBe('active')
  })

  it('隔离中 enable 要 --reset 才放行', async () => {
    await installed('reset', 'export default () => {}\n')
    for (let i = 0; i < 3; i += 1) await noteFault(data, 'reset')
    await expect(setEnabled(data, 'plugin', 'reset', true)).rejects.toMatchObject({
      code: 'plugin-quarantined',
    })
    const result = await setEnabled(data, 'plugin', 'reset', true, { reset: true })
    expect(result.reset).toBe(true)
    expect((await readState(data))['reset']?.quarantinedAt).toBeUndefined()
  })
})

describe('熔断计数', () => {
  it('窗口内三次隔离，窗口外的旧计数被丢掉', () => {
    const now = 1_000_000
    let log = applyFault({ faults: [] }, now - 20 * 60_000).log
    log = applyFault(log, now).log
    expect(log.quarantinedAt).toBeUndefined()
    log = applyFault(log, now + 1).log
    expect(log.quarantinedAt).toBeUndefined()
    log = applyFault(log, now + 2).log
    expect(log.quarantinedAt).toBe(now + 2)
  })

  it('隔离后计数不再增长', () => {
    let log: { faults: number[]; quarantinedAt?: number } = { faults: [] }
    for (let i = 0; i < 3; i += 1) log = applyFault(log, 5_000 + i).log
    const after = applyFault(log, 9_000)
    expect(after.log.quarantinedAt).toBe(5_002)
    expect(after.log.faults).toHaveLength(3)
  })

  it('坏 JSON 按空算，reset 清空', async () => {
    expect(parseState('{oops')).toEqual({})
    await noteFault(data, 'x', 10)
    await clearFaults(data, 'x')
    expect((await readState(data))['x']).toEqual({ faults: [] })
  })
})
