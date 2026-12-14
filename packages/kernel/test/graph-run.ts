import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { RunId } from '@wh/contracts'
import { pluginSetSha, skillSetSha } from '@wh/contracts'
import { compileFile, graphPath } from '@wh/graph'
import { Cas, appendBoard, casRoot, nodeDir, outDir, planPack, writePack } from '@wh/runs'

/** 一张最小可跑图；`extra` 接在文件末尾，`nodeExtra` 接在节点末尾。 */
export const GRAPH = (id: string, version: number, extra = '', nodeExtra = ''): string => `
id: ${id}
version: ${version}
schemaVersion: 1
defaultModel: deep/m
title: 演示
trigger:
  kind: manual
concurrency:
  maxConcurrentSessions: 1
  sharedLevel: serial
onFailure: abort
inputs:
  - name: note
    required: false
budget:
  tokens: 1000
  wallMs: 5000
  diskBytes: 100000
nodes:
  - id: root
    kind: agent
    executor: opencode-acp
    inputs:
      - from:
          kind: graph
          name: note
        as: note.md
    outputs:
      - path: summary.md
        mediaType: text/markdown
${nodeExtra}    contract:
      objective: 写
      format: markdown
      boundaries: [别编]
${extra}`

/**
 * 造一场跑完的 run：CAS 里放输入与 summary，节点目录放 pack.json，board 放事件。
 * 不打模型，只为了让 fixture 有东西可录。
 */
export async function fakeRun(
  graphs: string,
  data: string,
  runId: RunId,
  id: string,
  text: string,
  summary = '结论：完成',
  model?: string,
): Promise<void> {
  const file = graphPath(graphs, id, 1)
  await writeFile(file, text, 'utf8')
  const graph = await compileFile(file, graphs)
  const node = graph.nodes[0]!
  const cas = new Cas(casRoot(data))
  const note = await cas.put(Buffer.from('输入正文', 'utf8'))
  const pack = await planPack({ node, depth: 0, resolve: async () => note, now: 1 })
  const dir = nodeDir(data, runId, node.id)
  await mkdir(outDir(data, runId, node.id), { recursive: true })
  if (model !== undefined) {
    await mkdir(join(dir, 'agent'), { recursive: true })
    await writeFile(join(dir, 'agent', 'opencode.json'), JSON.stringify({ model }), 'utf8')
  }
  await writePack(dir, pack)
  const bytes = Buffer.from(summary, 'utf8')
  await writeFile(join(outDir(data, runId, node.id), 'summary.md'), bytes)
  const committed = await cas.put(bytes)

  await appendBoard(data, runId, {
    kind: 'run-start',
    graph: { id: id as never, version: 1 },
    title: '演示',
    pluginSetSha: pluginSetSha([]),
    skillSetSha: skillSetSha([]),
  })
  await appendBoard(data, runId, {
    kind: 'pack-frozen',
    node: node.id,
    manifestSha: pack.manifestSha,
    detail: '',
  })
  await appendBoard(data, runId, {
    kind: 'node-done',
    node: node.id,
    outputs: [
      {
        path: 'summary.md',
        mediaType: 'text/markdown',
        sha256: committed.sha256,
        size: bytes.length,
      },
    ],
  })
}
