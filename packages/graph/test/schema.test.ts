import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { readFileSync } from 'node:fs'
import { lint } from '../src/validate.ts'
import { flatten, renderMarkdown } from '../src/schema/render.ts'
import { GRAPH_FIELDS, NODE_FIELD_NAMES } from '../src/schema/v1.ts'

/**
 * 覆盖率基准：一份把所有字段都填上的合法图。
 * 每个用例只破坏一处，断言**表里记的那条规则**真的报错 —— 表与规则脱节就红。
 */
const BASE = `
id: schema-bench
version: 1
schemaVersion: 1
defaultModel: deep/m
title: schema 覆盖率基准
description: 只给测试用
trigger:
  kind: manual
  cron: "0 9 * * *"
  at: "2026-01-01T00:00"
  glob: "src/**"
  path: "/hook"
  tz: UTC
concurrency:
  maxConcurrentSessions: 1
  sharedLevel: serial
inputs:
  - name: topic
    description: 话题
    required: true
onFailure: abort
budget:
  tokens: 1000
  wallMs: 1000
  diskBytes: 1000000
nodes:
  - id: root
    kind: agent
    executor: opencode-acp
    requires: [win32]
    share: level
    outputs:
      - path: summary.md
        mediaType: text/markdown
        maxBytes: 4096
        required: true
    contract:
      objective: 写摘要
      format: markdown
      boundaries: [别编]
      tools: [read]
    retry:
      max: 1
      backoff: fixed
    budget:
      tokens: 100
      wallMs: 100
      diskBytes: 1000
  - id: child
    kind: agent
    parent: root
    needs: [root]
    executor: opencode-acp
    gate:
      kind: human
      summary: 看一眼
      timeoutMs: 1000
      tokens: 10
      wallMs: 10
    outputs:
      - path: summary.md
        mediaType: text/markdown
    contract:
      objective: 接着写
      format: markdown
      boundaries: [别编]
    inputs:
      - from:
          kind: node
          node: root
          path: summary.md
        as: root.md
        required: true
  - id: gate
    kind: agent
    parent: root
    needs: [root]
    executor: opencode-acp
    gate:
      kind: assert
      command: "true"
    outputs:
      - path: summary.md
        mediaType: text/markdown
    contract:
      objective: 断言
      format: markdown
      boundaries: [别编]
  - id: join1
    kind: join
    parent: root
    needs: [root, child, gate]
    outputs:
      - path: summary.md
        mediaType: text/markdown
    contract:
      objective: 归并
      format: markdown
      boundaries: [别编]
    inputs:
      - from: { kind: node, node: child, path: summary.md }
        as: child.md
      - from: { kind: node, node: gate, path: summary.md }
        as: gate.md
      - from: { kind: graph, name: topic }
        as: topic.md
  - id: tool1
    kind: tool
    parent: root
    needs: [root]
    tool: shell
    outputs:
      - path: summary.md
        mediaType: text/markdown
    contract:
      objective: 跑命令
      format: text
      boundaries: [只读]
`

interface Slot {
  readonly holder: Record<string, unknown> | unknown[]
  readonly key: string | number
  /** 解析到的那一格的**具体**路径，如 `nodes[1].gate.summary`。 */
  readonly path: string
}

/**
 * `nodes[3].contract.objective` → 可写的那一格。
 * `[]` 表示"数组里任意一条"，按顺序找第一条能走通的路 —— 基准图里各字段分布在不同节点上。
 */
function find(node: unknown, segs: string[], base = ''): Slot | undefined {
  if (node === undefined || node === null) return undefined
  const [seg, ...rest] = segs
  const isList = seg!.endsWith('[]')
  const name = isList ? seg!.slice(0, -2) : seg!
  const path = base === '' ? name : `${base}.${name}`

  if (rest.length === 0) {
    if (!isList) return { holder: node as Record<string, unknown>, key: name, path }
    const list = (node as Record<string, unknown>)[name]
    if (!Array.isArray(list) || list.length === 0) return undefined
    return { holder: list, key: 0, path: `${path}[0]` }
  }

  if (isList) {
    const list = (node as Record<string, unknown>)[name]
    if (!Array.isArray(list)) return undefined
    for (let i = 0; i < list.length; i += 1) {
      const hit = find(list[i], rest, `${path}[${i}]`)
      if (hit !== undefined) return hit
    }
    return undefined
  }

  return find((node as Record<string, unknown>)[name], rest, path)
}

function slotOf(root: Record<string, unknown>, path: string): Slot {
  const hit = find(root, path.split('.'))
  expect(hit, `基准图里找不到 ${path}`).toBeDefined()
  return hit!
}

const doc = (): Record<string, unknown> => parse(BASE) as Record<string, unknown>

/** `trigger` 的 when 字段报在 `trigger.<kind>` 上，不是字段名。 */
const expectPath = (path: string, when?: { field: string; equals: string }): string =>
  path.startsWith('trigger.') && when?.field === 'kind' ? `trigger.${when.equals}` : path

const fields = flatten()

/** 有 `when` 的字段，先把条件摆上，否则它本来就不生效。 */
function withWhen(
  root: Record<string, unknown>,
  path: string,
  when?: { field: string; equals: string },
): Slot {
  const slot = slotOf(root, path)
  if (when === undefined) return slot
  const parent = slot.holder as Record<string, unknown>
  parent[when.field] = when.equals
  return slot
}

const put = (slot: Slot, value: unknown): void => {
  ;(slot.holder as Record<string | number, unknown>)[slot.key] = value
}

const drop = (slot: Slot): void => {
  if (Array.isArray(slot.holder)) slot.holder.splice(slot.key as number, 1)
  else delete (slot.holder as Record<string, unknown>)[slot.key as string]
}

describe('schema 表', () => {
  it('节点字段集就是表里的节点字段', () => {
    const fromTable = GRAPH_FIELDS.find((x) => x.name === 'nodes')?.items?.fields ?? []
    expect([...NODE_FIELD_NAMES].sort()).toEqual(fromTable.map((x) => x.name).sort())
  })

  it('透传字段都写了理由', () => {
    const missing = fields.filter((x) => x.owner === 'passthrough' && (x.why ?? '').trim() === '')
    expect(missing.map((x) => x.path)).toEqual([])
  })

  it('基准图本身没有 error', () => {
    const errors = lint(BASE).findings.filter((f) => f.level === 'error')
    expect(errors.map((f) => `${f.rule}: ${f.message}`)).toEqual([])
  })

  it('嵌套层写错字段同样报错，不静默丢', () => {
    const root = doc()
    const nodes = root['nodes'] as Record<string, Record<string, unknown>>[]
    nodes[0]!['contract']!['objectiv'] = '拼错'
    ;(root['trigger'] as Record<string, unknown>)['kron'] = '拼错'

    const hits = lint(JSON.stringify(root)).findings.filter((f) => f.code === 'unknown-field')
    expect(hits.map((f) => f.path)).toEqual(
      expect.arrayContaining(['nodes[0].contract.objectiv', 'trigger.kron']),
    )
  })

  it('schemaVersion 高于本程序时报错', () => {
    const root = doc()
    root['schemaVersion'] = 2
    const hit = lint(JSON.stringify(root)).findings.filter((f) => f.code === 'bad-schema')
    expect(hit.map((f) => f.rule)).toContain('schema/version')
  })

  it('渲染出来的文档与仓库里的文件一致', () => {
    const onDisk = readFileSync('docs/graph-schema.md', 'utf8')
    expect(onDisk).toBe(renderMarkdown())
  })
})

describe('必填字段由表里记的规则兜住', () => {
  const required = fields.filter((x) => x.required)

  it.each(required.map((x) => ({ path: x.path, owner: x.owner, when: x.when })))(
    '删掉 $path 会被 $owner 抓住',
    ({ path, owner, when }) => {
      const root = doc()
      const slot = withWhen(root, path, when)
      drop(slot)

      const findings = lint(JSON.stringify(root)).findings
      const hit = findings.filter(
        (f) => f.level === 'error' && f.path === expectPath(slot.path, when),
      )
      expect(
        hit.map((f) => f.rule),
        `删掉 ${path} 后没有 error 落在该路径。实际：${findings.map((f) => `${f.rule}@${f.path}`).join(' | ')}`,
      ).toContain(owner)
    },
  )
})

describe('枚举字段由表里记的规则兜住', () => {
  const enums = fields.filter((x) => x.values !== undefined)

  it.each(enums.map((x) => ({ path: x.path, owner: x.owner, when: x.when })))(
    '$path 塞非法值会被 $owner 抓住',
    ({ path, owner, when }) => {
      const root = doc()
      put(withWhen(root, path, when), 999)

      const slot = slotOf(root, path)
      const findings = lint(JSON.stringify(root)).findings
      const hit = findings.filter(
        (f) => f.level === 'error' && f.path === expectPath(slot.path, when),
      )
      expect(
        hit.map((f) => f.rule),
        `给 ${path} 塞 999 后没有 error 落在该路径。实际：${findings.map((f) => `${f.rule}@${f.path}`).join(' | ')}`,
      ).toContain(owner)
    },
  )
})

describe('类型由 schema/type 兜住', () => {
  const WRONG: Readonly<Record<string, unknown>> = {
    slug: 42,
    text: 42,
    string: 42,
    model: 42,
    'positive-int': 'x',
    'non-negative-int': 'x',
    boolean: 'x',
    'out-path': 42,
    capability: 42,
    object: 'x',
    array: 'x',
  }
  const typed = fields.filter((x) => WRONG[x.kind] !== undefined)

  it.each(typed.map((x) => ({ path: x.path, kind: x.kind, when: x.when })))(
    '$path 给错类型会被 schema/type 抓住',
    ({ path, kind, when }) => {
      const root = doc()
      const slot = withWhen(root, path, when)
      put(slot, WRONG[kind])

      const findings = lint(JSON.stringify(root)).findings
      const hit = findings.filter((f) => f.code === 'bad-type' && f.path === slot.path)
      expect(
        hit.length,
        `给 ${path} 塞错类型后没有 bad-type 落在该路径。实际：${findings.map((f) => `${f.code}@${f.path}`).join(' | ')}`,
      ).toBeGreaterThan(0)
    },
  )
})
