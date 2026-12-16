import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pluginSetSha } from '@wh/contracts'
import { install } from '@wh/extensions'
import { detect } from '@wh/platform'
import { readBoard } from '@wh/runs'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { boot } from '../src/app.ts'
import { runGraph } from '../src/execute.ts'

let root: string
let data: string

const plugin = async (
  name: string,
  body: string,
  tools: readonly string[] = [name],
): Promise<void> => {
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
      tools: tools.map((tool) => ({
        name: tool,
        description: 'x',
        parameters: { type: 'object' },
      })),
    }),
  )
  await writeFile(join(dir, 'index.mjs'), body)
  await install({ dataRoot: data, kind: 'plugin', name, path: dir })
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'wh-boot-'))
  data = join(root, 'data')
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('开机装载插件', () => {
  it('装上并激活，工具进注册表；dispose 后工具面清空', async () => {
    await plugin(
      'echo',
      `export default (ctx) => {
        ctx.tools.register({ name: 'echo', description: 'x', parameters: { type: 'object' }, run: async () => 'hi' })
      }
`,
    )
    const kernel = await boot({ info: detect('win32', 'x64'), dataRoot: data })
    expect(kernel.host.status('echo')?.status).toBe('active')
    const tools = kernel.ctx.tools
    expect(tools.list()).toEqual(['echo.echo', 'publish.report', 'wh_plugin', 'wh_skill'])
    await kernel.dispose()
    expect(tools.list()).toEqual([])
  })

  it('坏插件不挡开机，只记故障', async () => {
    await plugin('boom', 'export default () => { throw new Error("炸") }\n')
    const kernel = await boot({ info: detect('win32', 'x64'), dataRoot: data })
    expect(kernel.host.status('boom')).toBeUndefined()
    const state = await readFile(join(data, 'plugins', 'state.json'), 'utf8')
    expect(JSON.parse(state)['boom'].faults).toHaveLength(1)
    await kernel.dispose()
  })

  it('profile.plugins 非空时只装点名的', async () => {
    await plugin('one', 'export default () => {}\n', [])
    await plugin('two', 'export default () => {}\n', [])
    const kernel = await boot({
      info: detect('win32', 'x64'),
      dataRoot: data,
      profile: { name: 'narrow', plugins: ['two'] },
    })
    expect(kernel.ctx.tools.list()).toEqual(['publish.report', 'wh_plugin', 'wh_skill'])
    expect(kernel.host.list().map((view) => [view.name, view.status])).toEqual([['two', 'active']])
    await kernel.dispose()
  })

  it('runGraph 把注册表接到 tool 节点上', async () => {
    await plugin(
      'echo',
      `export default (ctx) => {
        ctx.tools.register({
          name: 'echo',
          description: '回声',
          parameters: { type: 'object' },
          run: async (args) => \`回声 \${(args['inputs'] ?? []).length} 份\`,
        })
      }
`,
    )
    const kernel = await boot({ info: detect('win32', 'x64'), dataRoot: data })
    const file = join(root, 'run.yaml')
    await writeFile(
      file,
      `id: one-shot
version: 1
schemaVersion: 1
title: 一个工具节点
trigger: { kind: manual }
concurrency: { maxConcurrentSessions: 1, sharedLevel: serial }
onFailure: abort
budget: { tokens: 1000, wallMs: 5000, diskBytes: 100000 }
nodes:
  - id: publish
    kind: tool
    tool: echo.echo
    contract:
      objective: 回声
      format: markdown
      boundaries: [别编]
    outputs:
      - path: summary.md
        mediaType: text/markdown
`,
      'utf8',
    )

    try {
      const outcome = await runGraph(file, { data, yes: true, tools: kernel.ctx.tools })
      expect(outcome.ok).toBe(true)
      const summary = await readFile(
        join(data, 'runs', outcome.runId, 'nodes', 'publish', 'out', 'summary.md'),
        'utf8',
      )
      expect(summary).toContain('回声 0 份')
    } finally {
      await kernel.dispose()
    }
  })

  it('自装工具常开：开机就有，dispose 一起收走', async () => {
    const kernel = await boot({ info: detect('win32', 'x64'), dataRoot: data })
    const tools = kernel.ctx.tools
    expect(tools.list()).toEqual(['publish.report', 'wh_plugin', 'wh_skill'])
    await kernel.dispose()
    expect(tools.list()).toEqual([])
  })

  it('node-running 的工具面带常开工具，回放看得出当时手上有自装口子', async () => {
    await plugin(
      'echo',
      `export default (ctx) => {
        ctx.tools.register({ name: 'echo', description: 'x', parameters: { type: 'object' }, run: async () => 'ok' })
      }
`,
    )
    const kernel = await boot({ info: detect('win32', 'x64'), dataRoot: data })
    const file = join(root, 'one-shot.yaml')
    await writeFile(
      file,
      `id: one-shot
version: 1
schemaVersion: 1
title: 一个工具节点
trigger: { kind: manual }
concurrency: { maxConcurrentSessions: 1, sharedLevel: serial }
onFailure: abort
budget: { tokens: 1000, wallMs: 5000, diskBytes: 100000 }
nodes:
  - id: publish
    kind: tool
    tool: echo.echo
    contract:
      objective: 回声
      format: markdown
      boundaries: [别编]
    outputs:
      - path: summary.md
        mediaType: text/markdown
`,
      'utf8',
    )

    try {
      const outcome = await runGraph(file, { data, yes: true, tools: kernel.ctx.tools })
      const lines = await readBoard(data, outcome.runId)
      const running = lines.find((item) => item.event.kind === 'node-running')
      expect(running?.event).toMatchObject({
        tools: ['echo.echo', 'publish.report', 'wh_plugin', 'wh_skill'],
      })
    } finally {
      await kernel.dispose()
    }
  })

  it('run-start 记下本 run 的插件集合哈希', async () => {
    await plugin(
      'echo',
      `export default (ctx) => {
        ctx.tools.register({ name: 'echo', description: 'x', parameters: { type: 'object' }, run: async () => 'ok' })
      }
`,
    )
    const kernel = await boot({ info: detect('win32', 'x64'), dataRoot: data })
    const pins = kernel.host.pins()
    expect(pins.map((pin) => pin.name)).toEqual(['echo'])
    const file = join(root, 'one-shot.yaml')
    await writeFile(
      file,
      `id: one-shot
version: 1
schemaVersion: 1
title: 一个工具节点
trigger: { kind: manual }
concurrency: { maxConcurrentSessions: 1, sharedLevel: serial }
onFailure: abort
budget: { tokens: 1000, wallMs: 5000, diskBytes: 100000 }
nodes:
  - id: publish
    kind: tool
    tool: echo.echo
    contract:
      objective: 回声
      format: markdown
      boundaries: [别编]
    outputs:
      - path: summary.md
        mediaType: text/markdown
`,
      'utf8',
    )

    try {
      const outcome = await runGraph(file, {
        data,
        yes: true,
        tools: kernel.ctx.tools,
        pluginSetSha: pluginSetSha(pins),
      })
      const lines = await readBoard(data, outcome.runId)
      const start = lines.find((item) => item.event.kind === 'run-start')
      expect(start?.event).toMatchObject({ pluginSetSha: pluginSetSha(pins) })
      expect(pluginSetSha(pins)).not.toBe(pluginSetSha([]))
    } finally {
      await kernel.dispose()
    }
  })
})
