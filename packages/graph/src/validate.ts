import { LineCounter, parseDocument, stringify } from 'yaml'
import type { GraphDef } from '@wh/contracts'
import { loadGraph } from './load.ts'
import { resolveExtends, type Origin } from './merge.ts'
import { pathText, asRecord, type Ctx, type Finding, type Level, type LintResult } from './types.ts'
import { makeLocator } from './locate.ts'
import { unknownFields } from './rules/shape.ts'
import { schema } from './rules/schema.ts'
import { version } from './rules/version.ts'
import { migration } from './rules/migration.ts'
import { structure } from './rules/structure.ts'
import { trigger } from './rules/trigger.ts'
import { model } from './rules/model.ts'
import { skill } from './rules/skill.ts'
import { contract } from './rules/contract.ts'
import { edges } from './rules/edges.ts'
import { pack } from './rules/pack.ts'
import { text } from './rules/text.ts'

/** 顺序即优先级：形状不对，后面全是噪音。 */
const RULES = [
  unknownFields,
  schema,
  version,
  migration,
  structure,
  trigger,
  model,
  skill,
  contract,
  edges,
  pack,
  text,
]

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

type Locator = (path: readonly (string | number)[]) => { line: number; column: number }

/** 纯静态检查。除 `extends` 外不读盘、不联网、不执行。 */
function analyze(source: string, file: string, options: LintOptions): Analysis {
  const loaded = loadGraph(source, file)
  const findings: Finding[] = []

  const own = loaded.raw
  const child = asRecord(own)
  const root = options.graphsRoot
  const resolving = root !== undefined && child !== undefined && child['extends'] !== undefined

  // 每个参与文件各自的定位器；合成文档兜底（容器路径没有来源时用）。
  const locators = new Map<string, Locator>([[file, makeLocator(loaded.doc, loaded.lineCounter)]])
  let fallback = locators.get(file)!
  let origins: ReadonlyMap<string, Origin> = new Map()
  let raw = own

  /** 精确来源，或逐段退到最近锚点（缺失字段用），返回锚点路径 + 剩余段。 */
  const anchor = (
    path: readonly (string | number)[],
  ):
    | { file: string; path: readonly (string | number)[]; rest: readonly (string | number)[] }
    | undefined => {
    for (let end = path.length; end >= 0; end -= 1) {
      const origin = origins.get(pathText(path.slice(0, end)))
      if (origin !== undefined) return { ...origin, rest: path.slice(end) }
    }
    return undefined
  }

  const report = (
    rule: string,
    level: Level,
    code: string,
    path: readonly (string | number)[],
    message: string,
    hint?: string,
    detail?: Record<string, unknown>,
  ): void => {
    // 这一段来自父版就指回父版原文件；字段本身可能不存在（缺失类问题），
    // 就退回最近的已知锚点再接上剩下的段。指不回去才用本文件/合成文档。
    const where = anchor(path) ?? { file, path, rest: [] }
    const pos = (locators.get(where.file) ?? fallback)([...where.path, ...where.rest])
    findings.push({
      rule,
      level,
      code,
      path: pathText(path),
      file: where.file,
      line: pos.line,
      column: pos.column,
      message,
      ...(hint === undefined ? {} : { hint }),
      ...(detail === undefined ? {} : { detail }),
    })
  }

  if (resolving && child !== undefined && root !== undefined) {
    const resolved = resolveExtends(child, file, root, (code, path, message, hint) =>
      report('version/extends', 'error', code, path, message, hint),
    )
    raw = resolved.raw
    origins = resolved.origins
    for (const [path, loadedParent] of resolved.docs) {
      locators.set(path, makeLocator(loadedParent.doc, loadedParent.lineCounter))
    }
    const counter = new LineCounter()
    const merged = parseDocument(stringify(raw), { lineCounter: counter, prettyErrors: false })
    fallback = makeLocator(merged, counter)
  }

  const ctx: Ctx = {
    file,
    doc: loaded.doc,
    raw,
    own,
    resolved: resolving,
    ...(root === undefined ? {} : { root }),
    locate: fallback,
    report,
    reportIn: (otherFile, otherDoc, counter) => {
      const locate = makeLocator(otherDoc, counter)
      return (rule, level, code, path, message, hint, detail) => {
        const pos = locate(path)
        findings.push({
          rule,
          level,
          code,
          path: pathText(path),
          file: otherFile,
          line: pos.line,
          column: pos.column,
          message,
          ...(hint === undefined ? {} : { hint }),
          ...(detail === undefined ? {} : { detail }),
        })
      }
    },
  }
  for (const rule of RULES) rule(ctx)

  findings.sort(
    (a, b) =>
      a.file.localeCompare(b.file) ||
      a.line - b.line ||
      a.column - b.column ||
      a.rule.localeCompare(b.rule),
  )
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
