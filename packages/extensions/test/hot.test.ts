import { Context } from '@deepseek-ai/cordis'
import type { NodeId, ToolCtx } from '@wh/contracts'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { PluginHost, type PluginLogger } from '../src/host.ts'
import { install, list, remove, setEnabled } from '../src/install.ts'
import { extensionRoot } from '../src/layout.ts'
import { readLock } from '../src/lock.ts'
import { noteFault } from '../src/state.ts'
import { ToolRegistry } from '../src/tools.ts'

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

const echo = (name: string): string => `
export default (ctx) => {
  ctx.tools.register({
    name: '${name}',
    description: 'x',
    parameters: { type: 'object' },
    run: async () => '${name}',
  })
}
`

const source = async (
  parent: string,
  name: string,
  body: string,
  over: Record<string, unknown> = {},
): Promise<string> => {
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

/** `declared=false` 给不注册工具的插件（否则 `#settle` 会判工具面不一致）。 */
const installed = async (name: string, body = echo(name), declared = true): Promise<void> => {
  const tools = declared ? [{ name, description: 'x', parameters: { type: 'object' } }] : []
  const dir = await source(root, name, body, { tools })
  await install({ dataRoot: data, kind: 'plugin', name, path: dir })
}

/** 建宿主并开热加载；去抖调到 20 ms，别让测试等 300 ms。 */
const makeHost = async (over: { disposeTimeoutMs?: number } = {}): Promise<PluginHost> => {
  await ctx.plugin(ToolRegistry)
  host = new PluginHost(ctx, {
    dataRoot: data,
    tools: ctx.tools,
    logger,
    watch: true,
    debounceMs: 20,
    ...over,
  })
  return host
}

const until = async (ok: () => Promise<boolean> | boolean, ms = 3_000): Promise<void> => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await ok()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('等待超时')
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'wh-hot-'))
  data = join(root, 'data')
  ctx = new Context()
  await mkdir(data, { recursive: true })
})

afterEach(async () => {
  await host?.dispose()
  host = undefined
  // 卡住的插件 effect 会让根 fiber 一直等，测试里不等它。
  await Promise.race([ctx.fiber.dispose(), new Promise((resolve) => setTimeout(resolve, 1_000))])
  await rm(root, { recursive: true, force: true })
})

describe('热加载', () => {
  it('新装一个就自己起来，工具随即可用', async () => {
    const h = await makeHost()
    await h.loadAll()
    await installed('later')
    await until(() => h.status('later')?.status === 'active')
    expect(ctx.tools.list()).toEqual(['later.later'])
    expect(await ctx.tools.call('later.later', {}, toolCtx(root))).toBe('later')
  })

  it('安装目录里的文件变了就重钉再装，注册表不重名', async () => {
    await installed('live')
    const h = await makeHost()
    await h.loadAll()
    expect(h.status('live')?.status).toBe('active')
    const before = (await readLock(data, 'plugin'))['live']?.treeSha
    const file = join(extensionRoot(data, 'plugin', 'live'), 'index.mjs')
    await writeFile(file, `${echo('live')}\n// 改了一版\n`)
    await until(async () => (await readLock(data, 'plugin'))['live']?.treeSha !== before)
    await until(() => h.status('live')?.status === 'active')
    expect(ctx.tools.list()).toEqual(['live.live'])
    expect(h.list()).toHaveLength(1)
  })

  it('停用就卸下，工具一起收走', async () => {
    await installed('gone')
    const h = await makeHost()
    await h.loadAll()
    expect(h.status('gone')?.status).toBe('active')
    await setEnabled(data, 'plugin', 'gone', false)
    await until(() => h.status('gone') === undefined)
    expect(ctx.tools.list()).toEqual([])
  })

  it('隔离的插件不会被热加载装回来', async () => {
    await installed('jail')
    const h = await makeHost()
    await h.loadAll()
    for (let i = 0; i < 3; i += 1) await noteFault(data, 'jail')
    await until(() => h.status('jail') === undefined)
    await h.settled()
    expect(h.status('jail')).toBeUndefined()
    expect(ctx.tools.list()).toEqual([])
  })

  it('关掉宿主后重新装不再自动起', async () => {
    const h = await makeHost()
    await h.loadAll()
    await h.dispose()
    await installed('after')
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(h.status('after')).toBeUndefined()
  })
})

describe('卸载残留', () => {
  it('干净卸载：断言为空，lock 条目删掉', async () => {
    await installed('clean')
    const h = await makeHost()
    await h.loadAll()
    expect(await h.detach('clean')).toEqual([])
    const result = await remove(data, 'plugin', 'clean', { detach: (name) => h.detach(name) })
    expect(result.residue).toBe(false)
    expect(result.notes).toEqual([])
    expect((await readLock(data, 'plugin'))['clean']).toBeUndefined()
    expect((await list(data, 'plugin')).map((entry) => entry.name)).toEqual([])
  })

  it('卸载卡住：卸后断言有残留，条目改标 residue 留着', async () => {
    await installed(
      'stuck',
      'export default (ctx) => { ctx.effect(() => () => new Promise(() => {})) }\n',
      false,
    )
    const h = await makeHost({ disposeTimeoutMs: 20 })
    await h.loadAll()
    const result = await remove(data, 'plugin', 'stuck', { detach: (name) => h.detach(name) })
    expect(result.residue).toBe(true)
    expect(result.notes.join('\n')).toMatch(/没卸完/)
    const entry = (await readLock(data, 'plugin'))['stuck']
    expect(entry?.state).toBe('residue')
    // 目录已经删了；条目只是留档。
    expect((await list(data, 'plugin')).map((item) => item.state)).toEqual(['residue'])
    await expect(
      readFile(join(extensionRoot(data, 'plugin', 'stuck'), 'plugin.json')),
    ).rejects.toThrow()
  })

  it('没有宿主可断言时按文件层如实报，不假装干净', async () => {
    await installed('plain')
    const result = await remove(data, 'plugin', 'plain')
    expect(result.residue).toBe(false)
    expect((await readLock(data, 'plugin'))['plain']).toBeUndefined()
  })
})
