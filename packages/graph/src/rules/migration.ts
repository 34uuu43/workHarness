import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DIFF_KINDS, diffGraphs } from '../diff.ts'
import { loadGraph } from '../load.ts'
import { resolveExtends } from '../merge.ts'
import { asArray, asRecord, asString } from '../types.ts'
import type { Ctx, Report } from '../types.ts'
import { graphPath } from '../version.ts'

/** `nodes[2].contract.objective` → `['nodes', 2, 'contract', 'objective']`。 */
function segments(path: string): (string | number)[] {
  return path
    .replace(/\[(\d+)\]/g, '.$1')
    .split('.')
    .filter((part) => part !== '')
    .map((part) => (/^\d+$/.test(part) ? Number(part) : part))
}

/** 上一版编译后的样子（沿它的 extends 合并），拿不到就交给 version 规则报。 */
function parentOf(ctx: Ctx, id: string, version: number): Record<string, unknown> | undefined {
  const root = ctx.root
  if (root === undefined) return undefined
  const file = graphPath(root, id, version - 1)
  try {
    const raw = asRecord(loadGraph(readFileSync(file, 'utf8'), file).raw)
    if (raw === undefined) return undefined
    return resolveExtends(raw, file, root, () => undefined).raw
  } catch {
    return undefined
  }
}

/**
 * 第二版起必须有迁移文件，且与 `graph diff` 逐条对齐：不漏、不多、不重、
 * kind 一致、理由非空。diff 引擎与 16 是同一份，两边不会各说各话。
 */
export function migration(ctx: Ctx): void {
  const own = asRecord(ctx.own)
  const version = own?.['version']
  if (own === undefined || ctx.root === undefined) return
  if (typeof version !== 'number' || version <= 1) return

  const id = asString(own['id']) ?? ''
  const migrationFile = join(dirname(ctx.file), `v${version}.migration.yaml`)

  let doc: ReturnType<typeof loadGraph>
  try {
    doc = loadGraph(readFileSync(migrationFile, 'utf8'), migrationFile)
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === 'ENOENT'
    ctx.report(
      'migration/file',
      'error',
      missing ? 'migration-missing' : 'migration-bad',
      ['version'],
      missing ? `v${version} 缺迁移文件 ${migrationFile}` : (error as Error).message,
      missing ? '把这一版相对父版的每条改动逐条写进 v<N>.migration.yaml' : undefined,
    )
    return
  }

  const where: Report = ctx.reportIn(migrationFile, doc.doc, doc.lineCounter)
  const raw = asRecord(doc.raw)
  if (raw === undefined) {
    where('migration/file', 'error', 'migration-bad', [], '迁移文件顶层必须是映射')
    return
  }

  if (raw['from'] !== version - 1 || raw['to'] !== version) {
    where(
      'migration/file',
      'error',
      'migration-from-to',
      ['from'],
      `from/to 必须是 ${version - 1}/${version}（写的是 ${String(raw['from'])}/${String(raw['to'])}）`,
    )
  }

  const changes = asArray(raw['changes'])
  const before = parentOf(ctx, id, version)
  // `version`、`extends` 每版都跟着变，不要求单独写条目。
  const items =
    before === undefined
      ? []
      : diffGraphs(before as never, ctx.raw as never).filter(
          (item) => item.path !== 'version' && item.path !== 'extends',
        )

  if (changes.length === 0 && items.length > 0) {
    where('migration/file', 'error', 'migration-empty', ['changes'], 'changes 不能为空')
  }

  const seen = new Map<string, number>()
  const byPath = new Map<string, { kind?: string; index: number }>()
  changes.forEach((item, index) => {
    const entry = asRecord(item)
    const path = asString(entry?.['path'])
    const kind = asString(entry?.['kind'])
    const at = ['changes', index] as const

    if (path === undefined) {
      where('migration/entry', 'error', 'migration-bad-path', [...at, 'path'], '缺 path')
      return
    }
    if (seen.has(path)) {
      where(
        'migration/entry',
        'error',
        'migration-duplicate',
        [...at, 'path'],
        `${path} 重复出现（第 ${seen.get(path)! + 1} 条已写过）`,
      )
      return
    }
    seen.set(path, index)

    if (kind === undefined || !DIFF_KINDS.has(kind as never)) {
      where(
        'migration/entry',
        'error',
        'migration-bad-kind',
        [...at, 'kind'],
        `kind 必须是 diff 的分类之一（写的是 ${String(kind)}）`,
      )
    }
    if ((asString(entry?.['reason']) ?? '').trim() === '') {
      where('migration/entry', 'error', 'migration-no-reason', [...at, 'reason'], '理由不能为空')
    }
    byPath.set(path, { index, ...(kind === undefined ? {} : { kind }) })
  })

  if (before === undefined) return
  const actual = new Set(items.map((item) => item.path))

  for (const item of items) {
    const entry = byPath.get(item.path)
    if (entry === undefined) {
      ctx.report(
        'migration/coverage',
        'error',
        'migration-uncovered',
        segments(item.path),
        `${item.path}（${item.kind}）没写进迁移文件`,
        '`graph diff --json` 会给出完整列表',
      )
      continue
    }
    if (entry.kind !== undefined && entry.kind !== item.kind) {
      where(
        'migration/entry',
        'error',
        'migration-kind-mismatch',
        ['changes', entry.index, 'kind'],
        `${item.path} 的分类是 ${item.kind}，这里写的是 ${entry.kind}`,
      )
    }
  }

  for (const [path, entry] of byPath) {
    if (actual.has(path)) continue
    where(
      'migration/entry',
      'error',
      'migration-extra',
      ['changes', entry.index, 'path'],
      `${path} 两版之间并没有变化`,
    )
  }
}
