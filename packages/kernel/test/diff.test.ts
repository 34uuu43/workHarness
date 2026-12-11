import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

let root = ''
let env: NodeJS.ProcessEnv

const GRAPH = (version: number, objective = '写'): string => `
id: demo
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
budget:
  tokens: 1000
  wallMs: 1000
  diskBytes: 10000
nodes:
  - id: root
    kind: agent
    executor: opencode-acp
    outputs:
      - path: summary.md
        mediaType: text/markdown
    contract:
      objective: ${objective}
      format: markdown
      boundaries: [别编]
`

function cli(...args: string[]) {
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'packages/kernel/src/cli.ts', 'graph', ...args],
    { cwd: process.cwd(), env, encoding: 'utf8' },
  )
  return { code: result.status, out: `${result.stdout}${result.stderr}` }
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'wh-diff-'))
  env = { ...process.env, WH_GRAPHS: root }
  await mkdir(join(root, 'demo'), { recursive: true })
  await writeFile(join(root, 'demo', 'v1.yaml'), GRAPH(1), 'utf8')
  await writeFile(join(root, 'demo', 'v2.yaml'), GRAPH(2, '改窄'), 'utf8')
  await writeFile(
    join(root, 'demo', 'v2.migration.yaml'),
    'from: 1\nto: 2\nchanges:\n  - path: nodes[0].contract.objective\n    kind: prompt\n    reason: 改窄\n',
    'utf8',
  )
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('graph diff', () => {
  it('同版无差异，退出码 0', () => {
    const run = cli('diff', 'demo@1', 'demo@1')
    expect(run.code, run.out).toBe(0)
    expect(run.out).toContain('无差异')
  })

  it('有差异分到节点内，退出码 1', () => {
    const run = cli('diff', 'demo@1', 'demo@2')
    expect(run.code).toBe(1)
    expect(run.out).toContain('[节点内]')
    expect(run.out).toContain('nodes[0].contract.objective  prompt')
    expect(run.out).toContain('写 → 改窄')
  })

  it('--json 给迁移对账用的条目', () => {
    const run = cli('diff', 'demo@1', 'demo@2', '--json')
    expect(run.code).toBe(1)
    const parsed = JSON.parse(
      run.out.slice(run.out.indexOf('{'), run.out.lastIndexOf('}') + 1),
    ) as { items: { path: string; kind: string; before?: unknown; after?: unknown }[] }
    expect(parsed.items).toContainEqual(
      expect.objectContaining({
        path: 'nodes[0].contract.objective',
        kind: 'prompt',
        before: '写',
        after: '改窄',
      }),
    )
  })

  it('给不存在的版本报错', () => {
    const run = cli('diff', 'demo@1', 'demo@9')
    expect(run.code).toBe(1)
    expect(run.out).toContain('没有 v9')
  })
})
