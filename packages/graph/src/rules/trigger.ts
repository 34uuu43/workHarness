import { RUN_FINISHED_MODES, TRIGGER_EVENTS } from '@wh/contracts'
import { asRecord, asString, type Ctx } from '../types.ts'
import { parseRef } from '../version.ts'
import { TRIGGER_KINDS } from '../schema/v1.ts'
import { parseCron, validAt, validGlob, validPath, validTimeZone } from '../recur.ts'

/** 各触发方式只带自己的键；`tz` 只对 cron 有意义。 */
const KEYS: Record<string, readonly string[]> = {
  manual: [],
  cron: ['cron', 'tz'],
  at: ['at'],
  watch: ['glob'],
  webhook: ['path'],
  event: ['event', 'graph', 'on'],
}

/**
 * 触发器的静态形状。
 *
 * 只管"写得对不对"：cron 段数与越界、`at` 是不是真实存在的 ISO 时间、
 * glob 能不能相对 `data/queue/inbox/`、webhook 路径像不像路径、时区认不认识。
 * 排下一次时间、路径是否存在于磁盘，lint 看不到，归 daemon。
 */
export function trigger(ctx: Ctx): void {
  const graph = asRecord(ctx.raw)
  const spec = asRecord(graph?.['trigger'])
  const kind = asString(spec?.['kind'])
  if (spec === undefined || kind === undefined || !TRIGGER_KINDS.includes(kind as never)) return

  const allowed = new Set(['kind', ...(KEYS[kind] ?? [])])
  for (const key of Object.keys(spec)) {
    if (allowed.has(key)) continue
    ctx.report(
      'trigger/extra',
      'error',
      'trigger-extra',
      ['trigger', key],
      `${kind} 触发不带 \`${key}\``,
      `只允许：${[...allowed].join('、')}`,
    )
  }

  /** 必填字段的取值；缺失报在 kind 那一行（字段还不存在），类型错留给 `schema`。 */
  const text = (name: string, rule: string, hint: string): string | undefined => {
    const value = spec[name]
    if (value === undefined) {
      ctx.report(
        rule,
        'error',
        'empty-trigger',
        ['trigger', kind],
        `触发 ${kind} 必须带 \`${name}\``,
        hint,
      )
      return undefined
    }
    return asString(value)
  }

  if (kind === 'cron') {
    const cron = text('cron', 'trigger/cron', '5 段：分 时 日 月 周；例 `0 9 * * 1-5`')
    if (cron !== undefined && !parseCron(cron)) {
      ctx.report(
        'trigger/cron',
        'error',
        'cron-bad',
        ['trigger', 'cron'],
        'cron 必须是 5 段、每段不越界的表达式',
        '支持 `*`、`a`、`a-b`、`*/n`、`a/n`，逗号并列；不认秒段、`@daily` 与 `?`',
      )
    }
    const tz = asString(spec['tz'])
    if (tz !== undefined && !validTimeZone(tz)) {
      ctx.report(
        'trigger/tz',
        'error',
        'tz-bad',
        ['trigger', 'tz'],
        `不认识这个时区：${tz}`,
        '写 IANA 名，例 `Asia/Shanghai`；偏移写法仍可用但别依赖',
      )
    }
  }

  if (kind === 'at') {
    const at = text('at', 'trigger/at', '带偏移或 `Z` 的 ISO，例 `2026-12-20T09:00:00+08:00`')
    if (at !== undefined && !validAt(at)) {
      ctx.report(
        'trigger/at',
        'error',
        'at-bad',
        ['trigger', 'at'],
        'at 不是带偏移的有效 ISO 时间点',
        '必须带 `Z` 或 `±HH:mm`，日期要真实存在',
      )
    } else if (at !== undefined && Date.parse(at) < Date.now()) {
      ctx.report(
        'trigger/at',
        'warn',
        'at-past',
        ['trigger', 'at'],
        'at 已经过去了，下一次可用要改时间',
      )
    }
  }

  if (kind === 'watch') {
    const glob = text('glob', 'trigger/glob', '相对 `data/queue/inbox/`，例 `*.md` 或 `in/**/*.md`')
    if (glob !== undefined && !validGlob(glob)) {
      ctx.report(
        'trigger/glob',
        'error',
        'glob-bad',
        ['trigger', 'glob'],
        'glob 必须相对 `data/queue/inbox/`，且不含 `..`',
        '别写盘符、别以 `/` 或 `~` 开头',
      )
    }
  }

  if (kind === 'webhook') {
    const path = text('path', 'trigger/path', '以 `/` 开头，例 `/hook/topic`')
    if (path !== undefined && !validPath(path)) {
      ctx.report(
        'trigger/path',
        'error',
        'path-bad',
        ['trigger', 'path'],
        'webhook 路径要以 `/` 开头，且不含空白、查询串与 `..`',
        '只允许字母、数字与 `._~/-`，不超过 120 字符',
      )
    }
  }

  if (kind === 'event') {
    const rawEvent = spec['event']
    if (rawEvent === undefined) {
      ctx.report(
        'trigger/event',
        'error',
        'empty-trigger',
        ['trigger', kind],
        '触发 event 必须带 `event`',
        `目前只有 ${TRIGGER_EVENTS.join('、')}`,
      )
    } else if (!(TRIGGER_EVENTS as readonly unknown[]).includes(rawEvent)) {
      ctx.report(
        'trigger/event',
        'error',
        'event-bad',
        ['trigger', 'event'],
        `不认识这个事件：${String(rawEvent)}`,
        `只认：${TRIGGER_EVENTS.join('、')}`,
      )
    }
    const on = spec['on']
    if (on !== undefined && !(RUN_FINISHED_MODES as readonly unknown[]).includes(on)) {
      ctx.report(
        'trigger/event',
        'error',
        'event-on-bad',
        ['trigger', 'on'],
        `on 只能是 ${RUN_FINISHED_MODES.join('/')}：${String(on)}`,
      )
    }
    const graph = asString(spec['graph'])
    if (graph !== undefined) {
      const ref = parseRef(graph)
      if (typeof ref === 'string' || ref.version === undefined) {
        ctx.report(
          'trigger/event',
          'error',
          'event-graph-bad',
          ['trigger', 'graph'],
          'event.graph 必须写成 `<id>@<N>`',
          '省略表示任何图都触发',
        )
      }
    }
  }
}
