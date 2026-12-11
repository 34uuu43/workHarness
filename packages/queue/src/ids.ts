import { randomBytes } from 'node:crypto'

/**
 * 条目 id 是 ULID：48 位毫秒 + 80 位随机，Crockford base32。
 * 同毫秒内随机段自增，所以按目录名排序即入队顺序。
 */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
export const ENTRY_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/

export const isEntryId = (raw: string): boolean => ENTRY_ID.test(raw)

let lastMs = 0
let lastRand = 0n

function encode(value: bigint, width: number): string {
  let rest = value
  let out = ''
  for (let i = 0; i < width; i += 1) {
    out = ALPHABET[Number(rest % 32n)] + out
    rest /= 32n
  }
  return out
}

const random = (): bigint => BigInt(`0x${randomBytes(10).toString('hex')}`)

export function newEntryId(now = Date.now()): string {
  if (now > lastMs) {
    lastMs = now
    lastRand = random()
  } else {
    lastRand += 1n
  }
  return `${encode(BigInt(lastMs), 10)}${encode(lastRand, 16)}`
}
