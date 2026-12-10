import { LineCounter, parseDocument, stringify } from 'yaml'
import type { GraphDef } from '@wh/contracts'
import { loadGraph } from './load.ts'
import { resolveExtends } from './merge.ts'
import { pathText, asRecord, type Ctx, type Finding, type Level, type LintResult } from './types.ts'
import { makeLocator } from './locate.ts'
import { unknownFields } from './rules/shape.ts'
import { schema } from './rules/schema.ts'
import { version } from './rules/version.ts'
import { structure } from './rules/structure.ts'
import { contract } from './rules/contract.ts'
import { edges } from './rules/edges.ts'
import { pack } from './rules/pack.ts'
import { text } from './rules/text.ts'

/** 顺序即优先级：形状不对，后面全是噪音。 */
const RULES = [unknownFields, schema, version, structure, contract, edges, pack, text]

export class GraphInvalidError extends Error {
  readonly code = 'graph-invalid'
  constructor(readonly findings: readonly Finding[]) {
    super(`图不合法，${findings.filter((f) => f.level === 'error').length} 处错误`)
    this.name = 'GraphInvalidError'
  }
}

export interface LintOptions {
  /** `graphs/` 根；给了才会沿 `extends` 上溯并合并。 */
  readonly graphsRoot?: string
}

interface Analysis {
  readonly result: LintResult
  /** 已按 `extends` 合并的原始图（没有给根或没写 extends 时就是原样）。 */
  readonly raw: unknown
}

/** 纯静态检查。除 `extends` 外不读盘、不联网、不执行。 */
function analyze(source: string, file: string, options: LintOptions): Analysis {
  const loaded = loadGraph(source, file)
  const findings: Finding[] = []

  // 定位器是可变的：合并后要换到合成文档上，父版部分行号会退化到最近锚点。
  let locate = makeLocator(loaded.doc, loaded.lineCounter)
  const report = (
    rule: string,
    level: Level,
    code: string,
    path: readonly (string | number)[],
    message: string,
    hint?: string,
    detail?: Record<string, unknown>,
  ): void => {
    const pos = locate(path)
    findings.push({
      rule,
      level,
      code,
      path: pathText(path),
      file,
      line: pos.line,
      column: pos.column,
      message,
      ...(hint === undefined ? {} : { hint }),
      ...(detail === undefined ? {} : { detail }),
    })
  }

  const child = asRecord(loaded.raw)
  const root = options.graphsRoot
  let raw = loaded.raw
  if (root !== undefined && child !== undefined && child['extends'] !== undefined) {
    raw = resolveExtends(child, file, root, (code, path, message, hint) =>
      report('version/extends', 'error', code, path, message, hint),
    )
    const counter = new LineCounter()
    const merged = parseDocument(stringify(raw), { lineCounter: counter, prettyErrors: false })
    locate = makeLocator(merged, counter)
  }

  const ctx: Ctx = {
    file,
    doc: loaded.doc,
    raw,
    resolved: root !== undefined && child !== undefined && child['extends'] !== undefined,
    locate,
    report,
  }
  for (const rule of RULES) rule(ctx)

  findings.sort((a, b) => a.line - b.line || a.column - b.column || a.rule.localeCompare(b.rule))
  return {
    result: { ok: findings.every((f) => f.level === 'warn'), findings },
    raw,
  }
}

export function lint(source: string, file = '<inline>', options: LintOptions = {}): LintResult {
  return analyze(source, file, options).result
}

/**
 * lint 通过才产出可用图。图里仍留有未在 rules 里覆盖的字段，
 * 但形状已由 lint 逐项确认，这里只做一次类型收口。
 */
export function compile(source: string, file = '<inline>', options: LintOptions = {}): GraphDef {
  const { result, raw } = analyze(source, file, options)
  const errors = result.findings.filter((f) => f.level === 'error')
  if (errors.length > 0) throw new GraphInvalidError(errors)
  return raw as GraphDef
}
