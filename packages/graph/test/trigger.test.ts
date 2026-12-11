import { describe, expect, it } from 'vitest'
import { lint } from '../src/validate.ts'
import { GRAPH } from './helpers.ts'

const codes = (text: string): string[] => lint(text).findings.map((item) => item.code)

/** 换掉基准图的 trigger 块内容（`body` 自己带 `kind`）。 */
const withTrigger = (body: string): string =>
  GRAPH('g', 1).replace('trigger:\n  kind: manual', `trigger:\n${body}`)

const cron = (expr: string): string[] =>
  codes(withTrigger(`  kind: cron\n  cron: "${expr}"\n`)).filter((code) =>
    code.startsWith('cron-') || code.startsWith('tz-') || code.startsWith('trigger-')
      ? true
      : code === 'empty-trigger',
  )

describe('触发器形状', () => {
  it('六种触发都收', () => {
    expect(codes(withTrigger('  kind: manual\n'))).toEqual([])
    expect(
      codes(withTrigger('  kind: cron\n  cron: "*/5 * * * *"\n  tz: Asia/Shanghai\n')),
    ).toEqual([])
    expect(codes(withTrigger('  kind: at\n  at: "2099-01-01T09:00:00+08:00"\n'))).toEqual([])
    expect(codes(withTrigger('  kind: watch\n  glob: "in/**/*.md"\n'))).toEqual([])
    expect(codes(withTrigger('  kind: webhook\n  path: "/hook/topic"\n'))).toEqual([])
    expect(
      codes(withTrigger('  kind: event\n  event: run-finished\n  on: failure\n  graph: demo@1\n')),
    ).toEqual([])
  })

  it('event 只认 run-finished、on 与带版本的 graph', () => {
    expect(codes(withTrigger('  kind: event\n  event: run-started\n'))).toContain('event-bad')
    expect(codes(withTrigger('  kind: event\n  event: run-finished\n  on: sometimes\n'))).toContain(
      'event-on-bad',
    )
    expect(codes(withTrigger('  kind: event\n  event: run-finished\n  graph: demo\n'))).toContain(
      'event-graph-bad',
    )
  })

  it.each(['*/5 * * * *', '0 9 * * 1-5', '0 0 1 1 *', '5/10 * * * *', '0 9 * * 0,6', '0 9 * * 7'])(
    '合法 cron：%s',
    (expr) => {
      expect(cron(expr)).toEqual([])
    },
  )

  it.each([
    ['段数不足', '0 9 * *'],
    ['段数过多', '0 9 * * * *'],
    ['分钟越界', '60 9 * * *'],
    ['小时越界', '0 24 * * *'],
    ['日从 0 起', '0 9 0 * *'],
    ['月份越界', '0 9 * 13 *'],
    ['周几越界', '0 9 * * 8'],
    ['步长为 0', '*/0 * * * *'],
    ['区间反了', '5-1 * * * *'],
    ['空项', '1,,2 * * * *'],
    ['问号', '? 9 * * *'],
    ['宏', '@daily'],
  ])('坏 cron：%s', (_label, expr) => {
    expect(cron(expr)).toContain('cron-bad')
  })

  it('时区必须是 IANA 名', () => {
    expect(cron('0 9 * * *')).not.toContain('tz-bad')
    const bad = codes(withTrigger('  kind: cron\n  cron: "0 9 * * *"\n  tz: "UTC+8"\n'))
    expect(bad).toContain('tz-bad')
  })

  it('当前 kind 带别的键报 trigger-extra', () => {
    expect(codes(withTrigger('  kind: manual\n  cron: "0 9 * * *"\n'))).toContain('trigger-extra')
    expect(
      codes(withTrigger('  kind: cron\n  cron: "0 9 * * *"\n  at: "2099-01-01T00:00Z"\n')),
    ).toContain('trigger-extra')
    expect(codes(withTrigger('  kind: watch\n  glob: "*.md"\n  tz: UTC\n'))).toContain(
      'trigger-extra',
    )
  })

  it('at 要带偏移或 Z，日期要真实存在', () => {
    expect(codes(withTrigger('  kind: at\n  at: "2099-01-01T09:00"\n'))).toContain('at-bad')
    expect(codes(withTrigger('  kind: at\n  at: "2099-13-01T09:00:00Z"\n'))).toContain('at-bad')
    expect(codes(withTrigger('  kind: at\n  at: "2099-02-31T09:00:00Z"\n'))).toContain('at-bad')
    expect(codes(withTrigger('  kind: at\n  at: "2000-01-01T00:00:00Z"\n'))).toContain('at-past')
  })

  it.each([
    ['盘符开头', 'C:/in/*.md'],
    ['斜杠开头', '/in/*.md'],
    ['波浪号开头', '~/in/*.md'],
    ['含 ..', '../in/*.md'],
  ])('坏 glob：%s', (_label, glob) => {
    expect(codes(withTrigger(`  kind: watch\n  glob: "${glob}"\n`))).toContain('glob-bad')
  })

  it.each([
    ['不以斜杠开头', 'hook'],
    ['带查询串', '/hook?x=1'],
    ['双斜杠', '/a//b'],
    ['含 ..', '/../hook'],
  ])('坏 webhook 路径：%s', (_label, path) => {
    expect(codes(withTrigger(`  kind: webhook\n  path: "${path}"\n`))).toContain('path-bad')
  })

  it.each([
    ['cron', 'trigger/cron', 'cron'],
    ['at', 'trigger/at', 'at'],
    ['watch', 'trigger/glob', 'watch'],
    ['webhook', 'trigger/path', 'webhook'],
  ])('%s 缺字段报在 kind 行', (kind, rule, path) => {
    const findings = lint(withTrigger(`  kind: ${kind}\n`)).findings
    const hit = findings.filter((item) => item.code === 'empty-trigger' && item.rule === rule)
    expect(hit).toHaveLength(1)
    expect(hit[0]?.path).toBe(`trigger.${path}`)
  })
})
