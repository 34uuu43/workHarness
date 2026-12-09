import { isMap, isScalar, isSeq, type Document, type LineCounter } from 'yaml'

export interface Pos {
  readonly line: number
  readonly column: number
}

const FALLBACK: Pos = { line: 1, column: 1 }

/**
 * 用 YAML AST 把字段路径映射回源码位置。
 * 走不到时退回最近已知位置 —— 行号可以偏，但绝不编造。
 */
export function makeLocator(
  doc: Document.Parsed,
  lineCounter: LineCounter,
): (path: readonly (string | number)[]) => Pos {
  const lineOf = (offset: number | undefined): Pos => {
    if (offset === undefined) return FALLBACK
    const pos = lineCounter.linePos(offset)
    return { line: pos.line, column: pos.col }
  }

  return (path) => {
    let node: unknown = doc.contents
    let last = lineOf(isScalar(doc.contents) ? doc.contents.range?.[0] : undefined)

    for (const seg of path) {
      if (isMap(node)) {
        const pair = node.items.find((p) => isScalar(p.key) && String(p.key.value) === String(seg))
        if (pair === undefined) return last
        const key = pair.key
        if (isScalar(key)) last = lineOf(key.range?.[0])
        node = pair.value
      } else if (isSeq(node)) {
        const item = typeof seg === 'number' ? node.items[seg] : undefined
        if (item === undefined) return last
        last = lineOf((item as { range?: [number, number] }).range?.[0])
        node = item
      } else {
        return last
      }
    }

    return last
  }
}
