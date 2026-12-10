import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { lint, compile } from './validate.ts'
import { formatReport } from './format.ts'
import type { LintResult } from './types.ts'

export * from './format.ts'
export * from './load.ts'
export * from './locate.ts'
export * from './schema/render.ts'
export * from './schema/v1.ts'
export * from './types.ts'
export * from './validate.ts'

const GRAPH_FILE = /^v\d+\.ya?ml$/

export async function lintFile(file: string): Promise<LintResult> {
  return lint(await readFile(file, 'utf8'), file)
}

export async function compileFile(file: string) {
  return compile(await readFile(file, 'utf8'), file)
}

/** 目录约定：`graphs/<id>/v<N>.yaml`。返回每个文件的报告与总判定。 */
export async function lintDir(root: string): Promise<{ ok: boolean; report: string }> {
  const dirs = await readdir(root, { withFileTypes: true }).catch(() => [])
  const reports: string[] = []
  let ok = true

  for (const dir of dirs) {
    if (!dir.isDirectory()) continue
    const files = await readdir(join(root, dir.name)).catch(() => [])
    const hits = files.filter((f) => GRAPH_FILE.test(f)).sort()
    if (hits.length === 0) {
      reports.push(`${join(root, dir.name)}: 没有 v<N>.yaml`)
      ok = false
      continue
    }
    for (const name of hits) {
      const file = join(root, dir.name, name)
      const result = await lintFile(file)
      reports.push(formatReport(file, result.findings))
      if (!result.ok) ok = false
    }
  }

  return { ok, report: reports.join('\n\n') }
}
