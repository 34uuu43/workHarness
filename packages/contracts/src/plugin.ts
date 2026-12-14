import { createHash } from 'node:crypto'

/**
 * 一次 run 的插件集合哈希：排序后的 `name@treeSha` 逐行喂 sha256，
 * 空集合就是空串哈希。和 `skillSetSha` 同形，写进 `run-start` 供事后复现。
 */
export function pluginSetSha(
  pins: readonly { readonly name: string; readonly treeSha: string }[],
): string {
  const lines = [...new Set(pins.map((pin) => `${pin.name}@${pin.treeSha}`))].sort()
  const hash = createHash('sha256')
  for (const line of lines) hash.update(`${line}\n`)
  return hash.digest('hex')
}
