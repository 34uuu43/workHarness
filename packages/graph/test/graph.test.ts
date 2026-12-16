import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { compile, lint } from '../src/validate.ts'
import { GraphParseError } from '../src/load.ts'
import { GraphInvalidError } from '../src/validate.ts'

const fixture = (name: string): { text: string; file: string } => {
  const file = fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))
  return { text: readFileSync(file, 'utf8'), file }
}

const lineOf = (text: string, needle: string): number => {
  const index = text.split('\n').findIndex((line) => line.includes(needle))
  if (index < 0) throw new Error(`fixture 里找不到 ${needle}`)
  return index + 1
}

const codes = (name: string): { findings: ReturnType<typeof lint>['findings']; text: string } => {
  const { text, file } = fixture(name)
  return { findings: lint(text, file).findings, text }
}

describe('合法图', () => {
  it('参考图 0 finding', () => {
    const { text, file } = fixture('valid.yaml')
    expect(lint(text, file).findings).toEqual([])
  })

  it('compile 返回带类型的图', () => {
    const { text, file } = fixture('valid.yaml')
    const graph = compile(text, file)
    expect(graph.id).toBe('reference')
    expect(graph.nodes.map((n) => n.id)).toEqual(['web', 'docs', 'digest', 'publish'])
  })

  it('非法图 compile 抛 GraphInvalidError', () => {
    const { text, file } = fixture('missing-contract.yaml')
    expect(() => compile(text, file)).toThrow(GraphInvalidError)
  })
})

describe('YAML 严格模式', () => {
  it('重复键直接失败', () => {
    expect(() => lint('id: a\nid: b\n')).toThrow(GraphParseError)
  })

  it('制表符缩进直接失败', () => {
    expect(() => lint('id: a\nnodes:\n\t- id: x\n')).toThrow(GraphParseError)
  })

  it('空文件直接失败', () => {
    expect(() => lint('   \n')).toThrow(GraphParseError)
  })
})

describe('并发只按会话算', () => {
  const withSessions = (value: string): string => {
    const { text } = fixture('valid.yaml')
    return text.replace('maxConcurrentSessions: 2', `maxConcurrentSessions: ${value}`)
  }
  const { file } = fixture('valid.yaml')

  it('缺 maxConcurrentSessions 报 bad-concurrency', () => {
    const text = withSessions('2').replace(/ *maxConcurrentSessions: 2\r?\n/, '')
    const hit = lint(text, file).findings.find((f) => f.code === 'bad-concurrency')
    expect(hit?.path).toBe('concurrency.maxConcurrentSessions')
  })

  it('超过本机默认给 warn，超过硬顶给 error', () => {
    expect(lint(withSessions('8'), file).findings.map((f) => f.code)).toContain(
      'session-budget-high',
    )
    const hard = lint(withSessions('99'), file).findings.filter((f) => f.code === 'bad-concurrency')
    expect(hard).toHaveLength(1)
    expect(hard[0]!.level).toBe('error')
  })
})

describe('结构与契约规则各自拦得住', () => {
  it('未知字段：顶层与节点内都报，且行号指向字段本身', () => {
    const { findings, text } = codes('unknown-field.yaml')
    const top = findings.filter((f) => f.path === 'nods')
    expect(top).toHaveLength(1)
    expect(top[0]!.line).toBe(lineOf(text, 'nods:'))
    const inner = findings.filter((f) => f.path === 'nodes[0].contrat')
    expect(inner).toHaveLength(1)
    expect(inner[0]!.line).toBe(lineOf(text, 'contrat:'))
  })

  it('缺契约：报 missing-contract 且指向节点起始行', () => {
    const { findings, text } = codes('missing-contract.yaml')
    const hit = findings.find((f) => f.code === 'missing-contract')
    expect(hit?.path).toBe('nodes[0].contract')
    expect(hit?.line).toBe(lineOf(text, '- id: lonely'))
  })

  it('没有 summary.md：报 no-summary', () => {
    const { findings } = codes('no-summary.yaml')
    expect(findings.map((f) => f.code)).toContain('no-summary')
  })

  it('引用不存在的上游：报 unknown-node 并指到 from.node', () => {
    const { findings, text } = codes('unknown-upstream.yaml')
    const hit = findings.find((f) => f.code === 'unknown-node')
    expect(hit?.line).toBe(lineOf(text, 'node: ghost'))
  })

  it('父子成环：报 cycle', () => {
    const { findings } = codes('cycle.yaml')
    expect(findings.map((f) => f.code)).toContain('cycle')
  })

  it('needs 成环：报 needs-cycle，指出环上的节点（调度器不会再挂死）', () => {
    const text = `id: cyc
version: 1
schemaVersion: 1
defaultModel: deep/m
title: needs 环
trigger: { kind: manual }
concurrency: { maxConcurrentSessions: 1, sharedLevel: serial }
onFailure: abort
budget: { tokens: 1000, wallMs: 1000, diskBytes: 100000 }
nodes:
  - id: a
    kind: agent
    executor: opencode-acp
    needs: [b]
    outputs: [{ path: summary.md, mediaType: text/markdown }]
    contract: { objective: 写, format: markdown, boundaries: [别编] }
  - id: b
    kind: agent
    executor: opencode-acp
    needs: [a]
    outputs: [{ path: summary.md, mediaType: text/markdown }]
    contract: { objective: 写, format: markdown, boundaries: [别编] }
`
    const findings = lint(text, '/tmp/needs-cycle.yaml').findings
    const hit = findings.find((f) => f.code === 'needs-cycle')
    expect(hit?.level).toBe('error')
    expect(hit?.rule).toBe('structure/needs')
    expect(hit?.message).toMatch(/needs 成环：a → b → a/)
    // 无环图不该出现这个 code
    expect(codes('valid.yaml').findings.some((f) => f.code === 'needs-cycle')).toBe(false)
  })

  it('空转的 budget 闸门已删：gate.kind: budget 报 bad-enum，gate.tokens 报 unknown-field', () => {
    const text = `id: gb
version: 1
schemaVersion: 1
defaultModel: deep/m
title: 空转闸门
trigger: { kind: manual }
concurrency: { maxConcurrentSessions: 1, sharedLevel: serial }
onFailure: abort
budget: { tokens: 1000, wallMs: 1000, diskBytes: 100000 }
nodes:
  - id: a
    kind: agent
    executor: opencode-acp
    gate: { kind: budget, tokens: 10 }
    outputs: [{ path: summary.md, mediaType: text/markdown }]
    contract: { objective: 写, format: markdown, boundaries: [别编] }
`
    const findings = lint(text, '/tmp/budget-gate.yaml').findings
    expect(findings.some((f) => f.code === 'bad-enum' && f.path === 'nodes[0].gate.kind')).toBe(
      true,
    )
    expect(
      findings.some((f) => f.code === 'unknown-field' && f.path === 'nodes[0].gate.tokens'),
    ).toBe(true)
  })

  it('没接的字段写了给 warn（retry / share / requires），不让它装作生效', () => {
    const text = `id: dead
version: 1
schemaVersion: 1
defaultModel: deep/m
title: 空转字段
trigger: { kind: manual }
concurrency: { maxConcurrentSessions: 1, sharedLevel: serial }
onFailure: abort
budget: { tokens: 1000, wallMs: 1000, diskBytes: 100000 }
nodes:
  - id: a
    kind: agent
    executor: opencode-acp
    retry: { max: 1, backoff: fixed }
    share: level
    requires: [win32]
    outputs: [{ path: summary.md, mediaType: text/markdown }]
    contract: { objective: 写, format: markdown, boundaries: [别编] }
`
    const warnings = lint(text, '/tmp/unwired.yaml').findings.filter((f) => f.level === 'warn')
    const codesHit = warnings.map((f) => f.code)
    expect(codesHit).toEqual(
      expect.arrayContaining(['retry-unwired', 'share-unwired', 'requires-unwired']),
    )
    // 形状校验照旧：retry 的错值还是 error
    const bad = lint(
      text.replace('retry: { max: 1, backoff: fixed }', 'retry: { max: -1, backoff: fixed }'),
      '/tmp/unwired-bad.yaml',
    ).findings
    expect(bad.some((f) => f.code === 'bad-retry' && f.level === 'error')).toBe(true)
  })

  it('包超限：报 too-many-bytes 并带估算 detail', () => {
    const { findings } = codes('over-pack.yaml')
    const hit = findings.find((f) => f.code === 'too-many-bytes')
    expect(hit?.detail?.['estimated']).toBe(true)
    expect(hit?.path).toBe('nodes[1].inputs')
  })

  it('两条输入推导出同名落点：报 alias-collision 并指到第二条', () => {
    const { findings, text } = codes('alias-derive.yaml')
    const hit = findings.find((f) => f.code === 'alias-collision')
    expect(hit?.path).toBe('nodes[2].inputs[1].as')
    expect(hit?.line).toBe(lineOf(text, 'node: b, path: summary.md'))
    expect(findings.find((f) => f.code === 'alias-derived')?.level).toBe('warn')
  })

  it('有父节点却不写进 needs：报 need-parent', () => {
    const { findings, text } = codes('need-parent.yaml')
    const hit = findings.find((f) => f.code === 'need-parent')
    expect(hit?.line).toBe(lineOf(text, 'parent: root'))
  })

  it('tool 名没有点：只给一条 warn，编译照过', () => {
    const { findings } = codes('tool-shape.yaml')
    const hit = findings.find((f) => f.code === 'tool-shape')
    expect(hit?.level).toBe('warn')
    expect(hit?.path).toBe('nodes[0].tool')
    expect(() =>
      compile(fixture('tool-shape.yaml').text, fixture('tool-shape.yaml').file),
    ).not.toThrow()
  })
})

describe('文本层只告警', () => {
  const base = (contract: string, inputs: string): string => `id: warn
version: 1
schemaVersion: 1
defaultModel: deep/m
title: 文本层
trigger: { kind: manual }
concurrency: { maxConcurrentSessions: 1, sharedLevel: serial }
onFailure: abort
budget: { tokens: 1000, wallMs: 1000, diskBytes: 1000 }
nodes:
  - id: a
    kind: agent
    executor: opencode
    contract:
      objective: ${contract}
      format: markdown
      boundaries: [无]
    inputs: ${inputs}
    outputs:
      - path: summary.md
        mediaType: text/markdown
`

  it('契约提到没递进来的 inbox 路径 → warn', () => {
    const result = lint(base('读 inbox/ghost.md', '[]'))
    const hit = result.findings.find((f) => f.code === 'mention-not-packed')
    expect(hit?.level).toBe('warn')
    expect(result.ok).toBe(true)
  })

  it('递进来了但正文没提 → warn', () => {
    const result = lint(
      base('干活', '[{ from: { kind: graph, name: t }, as: a.md }]').replace(
        'nodes:',
        'inputs:\n  - { name: t }\nnodes:',
      ),
    )
    const hit = result.findings.find((f) => f.code === 'packed-not-mentioned')
    expect(hit?.level).toBe('warn')
    expect(result.ok).toBe(true)
  })
})

describe('行号不编造', () => {
  it('每个 finding 都落在文件真实行范围内', () => {
    for (const name of [
      'unknown-field.yaml',
      'unknown-upstream.yaml',
      'over-pack.yaml',
      'cycle.yaml',
    ]) {
      const { findings, text } = codes(name)
      const total = text.split('\n').length
      for (const f of findings) {
        expect(f.line).toBeGreaterThanOrEqual(1)
        expect(f.line).toBeLessThanOrEqual(total)
        expect(f.column).toBeGreaterThanOrEqual(1)
      }
    }
  })
})
