import { describe, expect, it } from 'vitest'
import { lint } from '../src/validate.ts'
import { GRAPH } from './helpers.ts'

const codes = (text: string): string[] => lint(text).findings.map((item) => item.code)

/** 在 root 节点上挂 `skills`，并把执行器换成给定值。 */
const withSkills = (skills: string, executor = 'opencode-acp'): string =>
  GRAPH('g', 1).replace('executor: opencode-acp', `executor: ${executor}\n    skills: ${skills}`)

describe('skill 挂载', () => {
  it('正常名字过', () => {
    expect(codes(withSkills('[release-notes, review]'))).toEqual([])
  })

  it('join 节点挂 skills 报 skill-not-agent', () => {
    const text = withSkills('[release-notes]').replace('kind: agent', 'kind: join')
    const found = lint(text).findings.find((item) => item.code === 'skill-not-agent')
    expect(found?.path).toBe('nodes[0].skills')
    expect(found?.level).toBe('error')
  })

  it.each([
    ['大写', 'Release'],
    ['点号', 'a.b'],
    ['下划线', 'a_b'],
    ['超长', 'a'.repeat(41)],
    ['wh 前缀', 'wh-x'],
    ['wh 本身', 'wh'],
  ])('%s 名字报 bad-skill', (_label, name) => {
    const found = lint(withSkills(`[${name}]`)).findings.find((item) => item.code === 'bad-skill')
    expect(found?.path).toBe('nodes[0].skills[0]')
  })

  it('同节点重复报一次 duplicate-skill', () => {
    const findings = lint(withSkills('[a, b, a]')).findings
    const dup = findings.filter((item) => item.code === 'duplicate-skill')
    expect(dup).toHaveLength(1)
    expect(dup[0]?.path).toBe('nodes[0].skills[2]')
  })

  it('非法名字逐条报，不去重', () => {
    expect(codes(withSkills('[A, A]')).filter((code) => code === 'bad-skill')).toHaveLength(2)
  })

  it('已知执行器没有 skills 能力就报 skill-capability', () => {
    const found = lint(withSkills('[a]', 'stub')).findings.find(
      (item) => item.code === 'skill-capability',
    )
    expect(found?.path).toBe('nodes[0].skills')
  })

  it('不认识的执行器透传，不报能力', () => {
    expect(codes(withSkills('[a]', 'someone-else'))).toEqual([])
  })

  it('空的 skills 不核能力也不报', () => {
    expect(codes(withSkills('[]', 'stub'))).toEqual([])
  })

  it('没写 executor 时只验形状', () => {
    const text = GRAPH('g', 1)
      .replace('    executor: opencode-acp\n', '')
      .replace('kind: agent', 'kind: agent\n    skills: [a]')
    const found = codes(text)
    expect(found).toContain('no-executor')
    expect(found.filter((code) => code.startsWith('skill-'))).toEqual([])
  })
})
