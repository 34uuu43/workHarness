import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { detect } from '@wh/platform'
import { boot } from '../src/app.ts'
import { runGraph } from '../src/execute.ts'

let root = ''

afterEach(async () => {
  if (root !== '') await rm(root, { recursive: true, force: true })
  root = ''
})

const GRAPH = `id: pub
version: 1
schemaVersion: 1
title: 发布
trigger: { kind: manual }
concurrency: { maxConcurrentSessions: 1, sharedLevel: serial }
onFailure: abort
budget: { tokens: 1000, wallMs: 60000, diskBytes: 1048576 }
inputs:
  - name: topic
    required: true
nodes:
  - id: publish
    kind: tool
    tool: publish.report
    contract:
      objective: 把 inbox/topic.md 拼成一份报告
      format: markdown
      boundaries: [只编排版不改内容]
    inputs:
      - from: { kind: graph, name: topic }
        as: topic.md
    outputs:
      - path: summary.md
        mediaType: text/markdown
`

describe('内置工具', () => {
  it('不装插件也能跑 tool: publish.report —— 参考图的快速开始不再停在 publish', async () => {
    root = await mkdtemp(join(tmpdir(), 'wh-builtin-'))
    const data = join(root, 'data')
    const topic = join(root, 'topic.md')
    await writeFile(topic, '主题正文\n', 'utf8')
    const file = join(root, 'run.yaml')
    await writeFile(file, GRAPH, 'utf8')

    const kernel = await boot({ info: detect('win32', 'x64'), dataRoot: data })
    try {
      const outcome = await runGraph(file, {
        data,
        yes: true,
        tools: kernel.ctx.tools,
        input: [`topic=${topic}`],
      })
      expect(outcome.ok).toBe(true)
      const summary = await readFile(
        join(data, 'runs', outcome.runId, 'nodes', 'publish', 'out', 'summary.md'),
        'utf8',
      )
      expect(summary).toContain('# publish.report 产出')
      expect(summary).toContain('## topic.md')
      expect(summary).toContain('主题正文')
    } finally {
      await kernel.dispose()
    }
  })
})
