import { describe, expect, it } from 'vitest'
import {
  cronFields,
  latestCronSlot,
  matchCron,
  matchGlob,
  slotText,
  wallClock,
} from '../src/recur.ts'

const fields = (text: string) => {
  const parsed = cronFields(text)
  if (parsed === undefined) throw new Error(`坏 cron：${text}`)
  return parsed
}

describe('cron 运行期匹配', () => {
  it('展开步长与并列，越界与坏步长仍拒', () => {
    expect(fields('*/15 * * * *').minutes).toEqual(new Set([0, 15, 30, 45]))
    expect(fields('5/10 * * * *').minutes).toEqual(new Set([5, 15, 25, 35, 45, 55]))
    expect(fields('0 9 * * 7').dows).toEqual(new Set([0]))
    expect(cronFields('*/0 * * * *')).toBeUndefined()
    expect(cronFields('0 9 * * 8')).toBeUndefined()
  })

  it('日与周同时受限取并集，只限一个时取交集', () => {
    const both = fields('0 0 1 * 1')
    expect(matchCron(both, 0, 0, 1, 6, 3)).toBe(true) // 1 号但不是周一
    expect(matchCron(both, 0, 0, 2, 6, 1)).toBe(true) // 周一但不是 1 号
    expect(matchCron(both, 0, 0, 2, 6, 2)).toBe(false)

    const dom = fields('0 0 1 * *')
    expect(matchCron(dom, 0, 0, 1, 6, 3)).toBe(true)
    expect(matchCron(dom, 0, 0, 2, 6, 3)).toBe(false)
  })

  it('按时区拆墙钟并找回最近槽', () => {
    const clock = wallClock(Date.parse('2026-12-11T01:02:00Z'), 'Asia/Shanghai')
    expect(clock).toMatchObject({ hour: 9, minute: 2 })
    expect(slotText(clock)).toBe('2026-12-11T09:02')

    const found = latestCronSlot(
      fields('0 9 * * *'),
      'Asia/Shanghai',
      Date.parse('2026-12-11T03:00:00Z'),
      3 * 86_400_000,
    )
    expect(found?.slot).toBe('2026-12-11T09:00')
    expect(
      latestCronSlot(fields('0 9 * * *'), 'UTC', Date.parse('2026-12-11T03:00:00Z'), 60_000),
    ).toBeUndefined()
  })
})

describe('glob 匹配', () => {
  it('`*` 不跨目录，`**` 跨', () => {
    expect(matchGlob('*.md', 'a.md')).toBe(true)
    expect(matchGlob('*.md', 'in/a.md')).toBe(false)
    expect(matchGlob('in/**/*.md', 'in/a/b/c.md')).toBe(true)
    expect(matchGlob('in/**/*.md', 'in/c.md')).toBe(true)
    expect(matchGlob('in/*.md', 'in/a/b.md')).toBe(false)
  })

  it('`?` 单个、大小写不敏感、正则字符转义', () => {
    expect(matchGlob('a?.md', 'ab.md')).toBe(true)
    expect(matchGlob('a?.md', 'abc.md')).toBe(false)
    expect(matchGlob('A.MD', 'a.md')).toBe(true)
    expect(matchGlob('a+b.md', 'a+b.md')).toBe(true)
    expect(matchGlob('a+b.md', 'aab.md')).toBe(false)
  })
})
