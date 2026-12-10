import type { GraphDef } from '@wh/contracts'
import { loadGraph } from './load.ts'
import { pathText, type Ctx, type Finding, type Level, type LintResult } from './types.ts'
import { makeLocator } from './locate.ts'
import { unknownFields } from './rules/shape.ts'
import { schema } from './rules/schema.ts'
import { structure } from './rules/structure.ts'
import { contract } from './rules/contract.ts'
import { edges } from './rules/edges.ts'
import { pack } from './rules/pack.ts'
import { text } from './rules/text.ts'

/** 顺序即优先级：形状不对，后面全是噪音。 */
const RULES = [unknownFields, schema, structure, contract, edges, pack, text]

export class GraphInvalidError extends Error {
  readonly code = 'graph-invalid'
  constructor(readonly findings: readonly Finding[]) {
    super(`图不合法，${findings.filter((f) => f.level === 'error').length} 处错误`)
    this.name = 'GraphInvalidError'
  }
}

/** 纯静态检查。不读盘、不联网、不执行。 */
export function lint(source: string, file = '<inline>'): LintResult {
  const { doc, lineCounter, raw } = loadGraph(source, file)
  const locate = makeLocator(doc, lineCounter)
  const findings: Finding[] = []

  const ctx: Ctx = {
    file,
    doc,
    raw,
    locate,
    report(rule, level: Level, code, path, message, hint, detail) {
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
    },
  }

  for (const rule of RULES) rule(ctx)

  findings.sort((a, b) => a.line - b.line || a.column - b.column || a.rule.localeCompare(b.rule))
  return { ok: findings.every((f) => f.level === 'warn'), findings }
}

/**
 * lint 通过才产出可用图。图里仍留有未在 rules 里覆盖的字段，
 * 但形状已由 lint 逐项确认，这里只做一次类型收口。
 */
export function compile(source: string, file = '<inline>'): GraphDef {
  const result = lint(source, file)
  const errors = result.findings.filter((f) => f.level === 'error')
  if (errors.length > 0) throw new GraphInvalidError(errors)
  const { raw } = loadGraph(source, file)
  return raw as GraphDef
}
