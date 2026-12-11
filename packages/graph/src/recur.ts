/**
 * 触发表达式的**形状**判定，只做静态检查、不排下一次时间。
 *
 * daemon 之后要真的排程，所以 cron 解析放在这里共用；这里只回答"能不能解析"，
 * 具体时区换算与槽计算留给运行期。
 */

/** 每段 cron 字段的取值范围（周几允许 7 表示周日）。 */
const FIELDS: readonly (readonly [number, number])[] = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
]

const INTEGER = /^\d+$/

/** 单段：`*`、`a`、`a-b`，可带 `/n`；逗号并列。任何一处越界都整段作废。 */
function field(text: string, [min, max]: readonly [number, number]): boolean {
  if (text === '') return false
  for (const part of text.split(',')) {
    if (part === '') return false
    const pieces = part.split('/')
    if (pieces.length > 2) return false
    const body = pieces[0] as string
    const stepText = pieces[1]

    if (stepText !== undefined) {
      if (!INTEGER.test(stepText)) return false
      const step = Number(stepText)
      if (step < 1 || step > max) return false
    }

    let low: number
    let high: number
    if (body === '*') {
      low = min
      high = max
    } else if (body.includes('-')) {
      const pair = body.split('-')
      if (pair.length !== 2 || !INTEGER.test(pair[0] as string) || !INTEGER.test(pair[1] as string))
        return false
      low = Number(pair[0])
      high = Number(pair[1])
    } else {
      if (!INTEGER.test(body)) return false
      low = Number(body)
      // `5/10` 是"从 5 起每 10"，上界补满整段。
      high = stepText === undefined ? low : max
    }
    if (low < min || high > max || low > high) return false
  }
  return true
}

/** 5 段（分 时 日 月 周）的 cron。不认 `@daily`、秒段与 `?`。 */
export function parseCron(text: string): boolean {
  const parts = text.trim().split(/\s+/)
  if (parts.length !== 5) return false
  return parts.every((part, index) => field(part, FIELDS[index] as readonly [number, number]))
}

/** IANA 时区名；`Intl` 认就认。 */
export function validTimeZone(zone: string): boolean {
  if (zone === '') return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone })
    return true
  } catch {
    return false
  }
}

const AT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?(?:Z|[+-]\d{2}:\d{2})$/

/** 带偏移或 `Z` 的 ISO 时间点；日期要真实存在（不接受 2 月 31 日滚到 3 月）。 */
export function validAt(text: string): boolean {
  const match = AT.exec(text)
  if (match === null) return false
  const [, year, month, day, hour, minute, second] = match.map(Number) as number[]
  if (month! < 1 || month! > 12 || day! < 1 || day! > 31) return false
  if (hour! > 23 || minute! > 59 || second! > 59) return false
  const probe = new Date(Date.UTC(year!, month! - 1, day!))
  return probe.getUTCDate() === day && probe.getUTCMonth() === month! - 1
}

/** 相对 `data/queue/inbox/` 的 glob：不许绝对路径、不许 `..`。 */
export function validGlob(text: string): boolean {
  if (text === '' || /^([A-Za-z]:[\\/]|[\\/]|~)/.test(text)) return false
  return !text.split(/[\\/]+/).some((part) => part === '..')
}

/** webhook 路径：以 `/` 开头，无空白、查询串、`..` 与空段。 */
export function validPath(text: string): boolean {
  if (!/^\/[A-Za-z0-9._~/-]+$/.test(text)) return false
  if (text.length > 120 || text.includes('//')) return false
  return !text.split('/').some((part) => part === '..')
}

/** 展开后的 cron 字段：运行期只查集合，不再解析文本。 */
export interface CronFields {
  readonly minutes: ReadonlySet<number>
  readonly hours: ReadonlySet<number>
  readonly days: ReadonlySet<number>
  readonly months: ReadonlySet<number>
  readonly dows: ReadonlySet<number>
  /** 原始段是 `*` 以外的东西时算"受限"，日与周同时受限按经典 cron 取并集。 */
  readonly domRestricted: boolean
  readonly dowRestricted: boolean
}

function expand(text: string, [min, max]: readonly [number, number]): Set<number> | undefined {
  const out = new Set<number>()
  for (const part of text.split(',')) {
    const [body, stepText] = part.split('/') as [string, string | undefined]
    const step = stepText === undefined ? 1 : Number(stepText)
    let low: number
    let high: number
    if (body === '*') {
      low = min
      high = max
    } else if (body.includes('-')) {
      const [from, to] = body.split('-') as [string, string]
      low = Number(from)
      high = Number(to)
    } else {
      low = Number(body)
      high = stepText === undefined ? low : max
    }
    if (step < 1) return undefined
    for (let value = low; value <= high; value += step) out.add(value)
  }
  return out
}

/** 解析成集合；不合法返回 `undefined`。与 `parseCron` 同一套边界。 */
export function cronFields(text: string): CronFields | undefined {
  if (!parseCron(text)) return undefined
  const parts = text.trim().split(/\s+/)
  const sets = parts.map((part, index) => expand(part, FIELDS[index] as readonly [number, number]))
  const [minutes, hours, days, months, dows] = sets as [
    Set<number>,
    Set<number>,
    Set<number>,
    Set<number>,
    Set<number>,
  ]
  const normalized = new Set([...dows].map((value) => (value === 7 ? 0 : value)))
  return {
    minutes,
    hours,
    days,
    months,
    dows: normalized,
    domRestricted: (parts[2] as string) !== '*',
    dowRestricted: (parts[4] as string) !== '*',
  }
}

/** 某一刻（按时区拆成字段）是否命中 cron。 */
export function matchCron(
  fields: CronFields,
  minute: number,
  hour: number,
  day: number,
  month: number,
  dow: number,
): boolean {
  if (!fields.minutes.has(minute) || !fields.hours.has(hour) || !fields.months.has(month)) {
    return false
  }
  const dom = fields.days.has(day)
  const dowHit = fields.dows.has(dow)
  if (fields.domRestricted && fields.dowRestricted) return dom || dowHit
  return dom && dowHit
}

/** 时区里的墙钟字段；`hour` 用 0–23。 */
export interface WallClock {
  readonly year: number
  readonly month: number
  readonly day: number
  readonly hour: number
  readonly minute: number
  readonly dow: number
}

export function wallClock(at: number, zone: string): WallClock {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(new Date(at))
  const pick = (kind: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((part) => part.type === kind)?.value ?? '0')
  const year = pick('year')
  const month = pick('month')
  const day = pick('day')
  return {
    year,
    month,
    day,
    hour: pick('hour'),
    minute: pick('minute'),
    dow: new Date(Date.UTC(year, month - 1, day)).getUTCDay(),
  }
}

/** 槽文本：时区里的墙钟分钟，作为去重键的一部分。 */
export const slotText = (clock: WallClock): string =>
  `${clock.year}-${String(clock.month).padStart(2, '0')}-${String(clock.day).padStart(2, '0')}T${String(clock.hour).padStart(2, '0')}:${String(clock.minute).padStart(2, '0')}`

/**
 * 从 `start` 往前找最近一个命中槽（含当分钟），最多回看 `lookbackMs`。
 * 返回命中的毫秒时间戳与槽文本；找不到返回 `undefined`。
 */
export function latestCronSlot(
  fields: CronFields,
  zone: string,
  start: number,
  lookbackMs: number,
): { readonly at: number; readonly slot: string } | undefined {
  const floor = start - (start % 60_000)
  for (let cursor = floor; start - cursor <= lookbackMs; cursor -= 60_000) {
    const clock = wallClock(cursor, zone)
    if (matchCron(fields, clock.minute, clock.hour, clock.day, clock.month, clock.dow)) {
      return { at: cursor, slot: slotText(clock) }
    }
  }
  return undefined
}

const GLOB_CACHE = new Map<string, RegExp>()

/** `**` 跨目录、`*` 不跨、`?` 单个；大小写不敏感（Windows 语义）。 */
export function matchGlob(pattern: string, relPath: string): boolean {
  let regex = GLOB_CACHE.get(pattern)
  if (regex === undefined) {
    let source = ''
    for (let index = 0; index < pattern.length; index += 1) {
      const char = pattern[index] as string
      if (char === '*') {
        if (pattern[index + 1] === '*') {
          index += 1
          if (pattern[index + 1] === '/') {
            source += '(?:.*\\/)?'
            index += 1
          } else {
            source += '.*'
          }
        } else {
          source += '[^/]*'
        }
      } else if (char === '?') {
        source += '[^/]'
      } else if ('\\^$.|+()[]{}'.includes(char)) {
        source += `\\${char}`
      } else if (char === '/') {
        source += '\\/'
      } else {
        source += char
      }
    }
    regex = new RegExp(`^${source}$`, 'i')
    GLOB_CACHE.set(pattern, regex)
  }
  return regex.test(relPath.replace(/\\/g, '/'))
}
