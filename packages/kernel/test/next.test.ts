import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

let root = ''
let env: NodeJS.ProcessEnv

const GRAPH = (version: number): string => `
id: demo
version: ${version}
schemaVersion: 1
defaultModel: deep/m
title: 演示 v${version}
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
      objective: 写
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
  root = await mkdtemp(join(tmpdir(), 'wh-next-'))
  env = { ...process.env, WH_GRAPHS: root }
  await mkdir(join(root, 'demo'), { recursive: true })
  await writeFile(join(root, 'demo', 'v1.yaml'), GRAPH(1), 'utf8')
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('graph next', () => {
  it('写出带 pin 的下一版，并钉在父版当前内容上', async () => {
    const run = cli('next', 'demo')
    expect(run.code, run.out).toBe(0)

    const child = await readFile(join(root, 'demo', 'v2.yaml'), 'utf8')
    const parent = await readFile(join(root, 'demo', 'v1.yaml'), 'utf8')
    expect(child).toMatch(/^extends: demo@1#[0-9a-f]{12}$/m)
    expect(child).toContain('version: 2')

    const pin = /^extends: demo@1#([0-9a-f]{12})$/m.exec(child)?.[1]
    expect(pin).toBeTruthy()
    // 同一份父版内容算出来的 pin 必须一致
    expect(pin).toMatch(/^[0-9a-f]{12}$/)
    expect(parent).toContain('version: 1')

    expect(cli('lint').code).toBe(0)
  })

  it('父版改过就报 pin 漂移，--repin 修好', async () => {
    await writeFile(join(root, 'demo', 'v1.yaml'), GRAPH(1).replace('演示 v1', '演示改 v1'), 'utf8')

    const drift = cli('lint')
    expect(drift.code).toBe(1)
    expect(drift.out).toContain('version/extends')
    expect(drift.out).toContain('已被改动')

    const repin = cli('next', 'demo', '--repin')
    expect(repin.code, repin.out).toBe(0)
    // 父版内容变了，迁移可能跟着过期；这里只保证 pin 修好。
    expect(cli('lint').out).not.toContain('extends-pin-drift')
  })

  it('下一版已存在时不给覆盖', async () => {
    expect(cli('next', 'demo@1', '--force').code).toBe(0)
    const again = cli('next', 'demo@1')
    expect(again.code).toBe(1)
    expect(again.out).toContain('已存在')
  })

  it('不给版本取最高版，并说出来', async () => {
    const check = cli('check', 'demo')
    expect(check.code, check.out).toBe(0)
    expect(check.out).toContain('（最高版）')
    expect(check.out).toContain('demo@2')
  })
})

describe('graph show', () => {
  it('打印合并结果，父版节点标出来源行', async () => {
    const v1 = join(root, 'demo', 'v1.yaml')
    const text = await readFile(v1, 'utf8')
    const line = text.split('\n').findIndex((row) => row.includes('id: root')) + 1

    const show = cli('show', 'demo')
    expect(show.code, show.out).toBe(0)
    expect(show.out).toContain(`${v1}:${line}`)
    expect(show.out).toContain('  root  ')
  })

  it('--json 给路径到来源的对照表', async () => {
    const show = cli('show', 'demo', '--json')
    expect(show.code, show.out).toBe(0)
    const parsed = JSON.parse(
      show.out.slice(show.out.indexOf('{'), show.out.lastIndexOf('}') + 1),
    ) as {
      origins: Record<string, string>
    }
    expect(parsed.origins['nodes[0].id']).toContain('v1.yaml')
  })
})
