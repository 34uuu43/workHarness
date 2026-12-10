import { readFileSync } from 'node:fs'
import { asArray, asRecord, asString } from './types.ts'
import { loadGraph } from './load.ts'
import { MAX_CHAIN, graphPath, parseExtends, pinOf } from './version.ts'

/** 报错回调，签名与 `Ctx.report` 对齐，合并期就能报。 */
export type ExtendsReporter = (
  code: string,
  path: readonly (string | number)[],
  message: string,
  hint?: string,
) => void

function mergeValue(parent: unknown, child: unknown): unknown {
  const before = asRecord(parent)
  const after = asRecord(child)
  if (before !== undefined && after !== undefined) {
    const out: Record<string, unknown> = { ...before }
    for (const [key, value] of Object.entries(after)) out[key] = mergeValue(before[key], value)
    return out
  }
  // 数组整体替换，不按下标拼。
  return child
}

/** 节点按 id 合并：同 id 覆盖，新 id 追加；顺序 = 父版序 + 新序。 */
function mergeNodes(parent: unknown, child: unknown, report: ExtendsReporter): unknown[] {
  const base = asArray(parent)
  const added = asArray(child)
  const out: unknown[] = []
  const at = new Map<string, number>()

  for (const node of base) {
    const id = asString(asRecord(node)?.['id'])
    if (id === undefined) {
      out.push(node)
      continue
    }
    at.set(id, out.length)
    out.push(node)
  }

  for (const node of added) {
    const id = asString(asRecord(node)?.['id'])
    if (id === undefined) {
      out.push(node)
      continue
    }
    const index = at.get(id)
    if (index === undefined) {
      at.set(id, out.length)
      out.push(node)
    } else {
      out[index] = mergeValue(out[index], node)
    }
  }

  const seen = new Set<string>()
  for (const node of added) {
    const id = asString(asRecord(node)?.['id'])
    if (id === undefined) continue
    if (seen.has(id)) report('dup-node', ['nodes'], `子版里节点 \`${id}\` 出现了不止一次`)
    seen.add(id)
  }

  return out
}

/** 深合并：映射逐键、数组整体、`nodes` 按 id。 */
export function mergeGraph(
  parent: Record<string, unknown>,
  child: Record<string, unknown>,
  report: ExtendsReporter,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...parent }
  for (const [key, value] of Object.entries(child)) {
    out[key] =
      key === 'nodes' ? mergeNodes(parent['nodes'], value, report) : mergeValue(parent[key], value)
  }
  return out
}

/**
 * 顺着 `extends` 一路上溯并逐层合并。出错就停在该层，把已经拿到的部分交回去，
 * 让后面的规则继续报自己的问题 —— 一次只解决一个错更省事。
 */
export function resolveExtends(
  raw: Record<string, unknown>,
  file: string,
  root: string,
  report: ExtendsReporter,
  depth = 0,
  seen: ReadonlySet<string> = new Set(),
): Record<string, unknown> {
  const text = asString(raw['extends'])
  if (text === undefined) return raw

  const parsed = parseExtends(text)
  if (typeof parsed === 'string') {
    report('bad-extends', ['extends'], parsed)
    return raw
  }

  const key = `${parsed.id}@${parsed.version}`
  if (seen.has(key)) {
    report('extends-cycle', ['extends'], `继承成环：${[...seen, key].join(' → ')}`)
    return raw
  }
  if (depth >= MAX_CHAIN) {
    report('extends-too-long', ['extends'], `继承链超过 ${MAX_CHAIN} 层`, '把中间版本合进来')
    return raw
  }

  const declared = raw['version']
  if (declared !== parsed.version + 1) {
    report(
      'extends-version',
      ['extends'],
      `带 extends 时 version 必须是父版 +1（父版 v${parsed.version}，这里是 ${String(declared)}）`,
    )
  }

  const parentFile = graphPath(root, parsed.id, parsed.version)
  let parentRaw: unknown
  try {
    parentRaw = loadGraph(loadGraphText(parentFile), parentFile).raw
  } catch {
    report(
      'extends-missing',
      ['extends'],
      `找不到父版 ${parsed.id}@${parsed.version}（${parentFile}），或它解析不通`,
    )
    return raw
  }
  const parent = asRecord(parentRaw)
  if (parent === undefined) {
    report('extends-missing', ['extends'], `父版 ${parsed.id}@${parsed.version} 不是映射`)
    return raw
  }
  if (parent['id'] !== parsed.id) {
    report(
      'extends-id-mismatch',
      ['extends'],
      `父版文件里的 id 是 \`${String(parent['id'])}\`，与 extends 的 \`${parsed.id}\` 不一致`,
    )
  }

  const merged = resolveExtends(
    parent,
    parentFile,
    root,
    report,
    depth + 1,
    new Set([...seen, key]),
  )
  const pin = pinOf(merged)
  if (pin !== parsed.sha) {
    report(
      'extends-pin-drift',
      ['extends'],
      `父版 ${parsed.id}@${parsed.version} 已被改动（现 pin ${pin}，写的是 ${parsed.sha}）`,
      'harness graph next <id> --repin 重算 pin，或再升一版',
    )
  }

  return mergeGraph(merged, raw, report)
}

/** 每次都读盘：父版刚被改就要立刻看见漂移，缓存反而要记得失效。 */
const loadGraphText = (file: string): string => readFileSync(file, 'utf8')
