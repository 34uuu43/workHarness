import { LineCounter, parseDocument, type Document } from 'yaml'

export class GraphParseError extends Error {
  readonly code = 'graph-parse'

  constructor(
    readonly file: string,
    readonly line: number,
    readonly column: number,
    detail: string,
  ) {
    super(`${file}:${line}:${column} YAML 解析失败：${detail}`)
    this.name = 'GraphParseError'
  }
}

export interface Loaded {
  readonly doc: Document.Parsed
  readonly lineCounter: LineCounter
  readonly raw: unknown
}

/**
 * 严格模式解析：重复键、制表符缩进、悬空锚点一律直接失败。
 * 严格是我们的默认值，不是可选项。
 */
export function loadGraph(text: string, file: string): Loaded {
  const lineCounter = new LineCounter()
  const doc = parseDocument(text, {
    version: '1.2',
    uniqueKeys: true,
    strict: true,
    prettyErrors: false,
    lineCounter,
  })

  const first = doc.errors[0]
  if (first !== undefined) {
    const pos = first.linePos?.[0] ?? { line: 1, col: 1 }
    throw new GraphParseError(file, pos.line, pos.col, first.message)
  }
  if (doc.contents === null) {
    throw new GraphParseError(file, 1, 1, '文件为空')
  }

  return { doc, lineCounter, raw: doc.toJS({ maxAliasCount: 100 }) }
}
