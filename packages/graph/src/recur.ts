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
