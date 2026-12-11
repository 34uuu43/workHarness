import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { lint, compile } from './validate.ts'
import { loadGraph } from './load.ts'
import { formatReport } from './format.ts'
import { asRecord, asString, type Finding, type LintResult } from './types.ts'

export * from './diff.ts'
export * from './format.ts'
export * from './load.ts'
export * from './locate.ts'
export * from './merge.ts'
export * from './recur.ts'
export * from './schema/render.ts'
export * from './schema/v1.ts'
export * from './types.ts'
export * from './validate.ts'
export * from './version.ts'

const GRAPH_FILE = /^v(\d+)\.ya?ml$/

export async function lintFile(file: string, graphsRoot: string): Promise<LintResult> {
  return lint(await readFile(file, 'utf8'), file, { graphsRoot })
}

export async function compileFile(file: string, graphsRoot: string) {
  return compile(await readFile(file, 'utf8'), file, { graphsRoot })
}

/** 目录名必须与图 `id` 一致（允许 `_` 前缀给种子/参考图），否则寻址会错位。 */
function layoutFinding(file: string, dir: string, id: string | undefined): Finding {
  return {
    rule: 'version/layout',
    level: 'error',
    code: 'dir-id-mismatch',
    path: 'id',
    file,
    line: 1,
    column: 1,
    message:
      id === undefined
        ? `目录 \`${dir}\` 下的图没有 id`
        : `图 id \`${id}\` 与目录名 \`${dir}\` 不一致`,
    hint: '目录名就是图 id（可加一个 `_` 前缀表示种子）',
  }
}

/** 目录约定：`graphs/<id>/v<N>.yaml`。返回每个文件的报告与总判定。 */
export async function lintDir(root: string): Promise<{ ok: boolean; report: string }> {
  const dirs = await readdir(root, { withFileTypes: true }).catch(() => [])
  const reports: string[] = []
  let ok = true

  for (const dir of dirs) {
    if (!dir.isDirectory()) continue
    const files = await readdir(join(root, dir.name)).catch(() => [])
    const hits = files
      .map((name) => ({ name, hit: GRAPH_FILE.exec(name) }))
      .filter((entry): entry is { name: string; hit: RegExpExecArray } => entry.hit !== null)
      .sort((a, b) => Number(a.hit[1]) - Number(b.hit[1]))
    if (hits.length === 0) {
      reports.push(`${join(root, dir.name)}: 没有 v<N>.yaml`)
      ok = false
      continue
    }
    for (const { name } of hits) {
      const file = join(root, dir.name, name)
      const text = await readFile(file, 'utf8').catch(() => '')
      const result = await lint(text, file, { graphsRoot: root })
      const findings = [...result.findings]
      const id = asString(asRecord(loadGraph(text, file).raw)?.['id'])
      if (id !== dir.name && `_${id ?? ''}` !== dir.name)
        findings.push(layoutFinding(file, dir.name, id))
      reports.push(formatReport(file, findings))
      if (findings.some((f) => f.level === 'error')) ok = false
    }
  }

  return { ok, report: reports.join('\n\n') }
}
