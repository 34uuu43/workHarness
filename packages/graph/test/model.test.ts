import { describe, expect, it } from 'vitest'
import { lint } from '../src/validate.ts'
import { GRAPH } from './helpers.ts'

const codes = (text: string): string[] => lint(text).findings.map((item) => item.code)

const bound = (id = 'root', model = 'deep/m'): string =>
  GRAPH(id, 1).replace('executor: opencode-acp', `executor: opencode-acp\n    model: ${model}`)

describe('模型绑定', () => {
  it('图级默认能覆盖所有 agent 节点', () => {
    expect(codes(GRAPH('g', 1)).filter((code) => code.startsWith('model-'))).toEqual([])
  })

  it('节点绑定也能过，优先于默认', () => {
    expect(codes(bound())).toEqual([])
  })

  it('agent 节点既没 node.model 也没 defaultModel 就报', () => {
    const findings = lint(GRAPH('g', 1).replace('defaultModel: deep/m\n', '')).findings
    expect(findings.filter((item) => item.code === 'model-missing')).toHaveLength(1)
    expect(findings[0]?.path).toBe('nodes[0]')
  })

  it('两处形状不对都报，不是只报第一处', () => {
    const text = bound()
      .replace('defaultModel: deep/m', 'defaultModel: nope')
      .replace('model: deep/m', 'model: deep')
    expect(codes(text).filter((code) => code === 'bad-model')).toHaveLength(2)
  })

  it('host 节点写 model 报 model-not-agent', () => {
    expect(codes(bound().replace('kind: agent', 'kind: join'))).toContain('model-not-agent')
  })

  it('内联 lint 带 extends 又没默认时不报缺失，等合并再说', () => {
    const text = `extends: g@1#0123456789ab\n${GRAPH('g', 2).replace('defaultModel: deep/m\n', '')}`
    expect(codes(text).filter((code) => code === 'model-missing')).toEqual([])
  })

  it('占位 `{ removed: true }` 有默认时不报，节点回落默认', () => {
    const text = bound().replace('model: deep/m', 'model: { removed: true }')
    expect(codes(text).filter((code) => code.startsWith('model-'))).toEqual([])
  })

  it('占位了又没有默认，照报缺绑定', () => {
    const text = bound()
      .replace('model: deep/m', 'model: { removed: true }')
      .replace('defaultModel: deep/m\n', '')
    expect(codes(text)).toContain('model-missing')
  })
})
