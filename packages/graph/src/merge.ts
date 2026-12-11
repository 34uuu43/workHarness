import { readFileSync } from 'node:fs'
import { asArray, asRecord, asString, pathText } from './types.ts'
import { loadGraph, type Loaded } from './load.ts'
import { MAX_CHAIN, graphPath, parseExtends, pinOf } from './version.ts'

/** 报错回调，签名与 `Ctx.report` 对齐，合并期就能报。 */
export type ExtendsReporter = (
  code: string,
  path: readonly (string | number)[],
  message: string,
  hint?: string,
) => void

/** 合并结果里某一段来自哪里：哪个文件、那个文件里的哪条路径。 */
export interface Origin {
  readonly file: string
  readonly path: readonly (string | number)[]
}

export interface Resolved {
  readonly raw: Record<string, unknown>
  /** 合成路径 → 来源。findings 靠它指回原文件。 */
  readonly origins: ReadonlyMap<string, Origin>
  /** 参与合并的文件及其 AST，供逐文件定位。 */
  readonly docs: ReadonlyMap<string, Loaded>
}

interface Sourced {
  readonly value: unknown
  readonly origin: Origin
}

const GONE = Symbol('removed')
type Maybe = Sourced | typeof GONE | undefined

/** 字段占位 `{ removed: true }`；只认这一个键，带别的键就是形状错（version/removed 会报）。 */
const removedMarker = (value: unknown): boolean => {
  const record = asRecord(value)
  return record !== undefined && record['removed'] === true && Object.keys(record).length === 1
}

const sourced = (value: unknown, origin: Origin): Sourced => ({ value, origin })
const isSourced = (value: unknown): value is Sourced =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  'origin' in value &&
  'value' in value
const deeper = (origin: Origin, key: string | number): Origin => ({
  file: origin.file,
  path: [...origin.path, key],
})

function mergeValue(
  parent: Maybe,
  child: Maybe,
  report: ExtendsReporter,
  path: readonly (string | number)[],
): Maybe {
  if (child === GONE) return parent
  if (parent === GONE) return child
  if (child === undefined) return parent

  if (removedMarker(child.value)) {
    if (parent === undefined) {
      report('removed-unknown', path, `${pathText(path)} 在父版里不存在，没有可删的`)
    }
    return GONE
  }

  if (parent === undefined) return child

  const before = asRecord(parent.value)
  const after = asRecord(child.value)
  if (before === undefined || after === undefined) return child

  const out: Record<string, Maybe> = {}
  for (const [key, value] of Object.entries(before))
    out[key] = sourced(value, deeper(parent.origin, key))
  for (const [key, value] of Object.entries(after)) {
    out[key] = mergeValue(out[key], sourced(value, deeper(child.origin, key)), report, [
      ...path,
      key,
    ])
  }

  const value: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(out)) {
    if (item !== GONE && item !== undefined) value[key] = item.value
  }
  return { value, origin: child.origin }
}

/**
 * 节点按 id 合并：同 id 覆盖，新 id 追加，`removed: true` 删除；
 * 顺序 = 父版序 + 新序。删掉的节点在最后一次性滤掉，中途不动下标。
 */
function mergeNodes(
  parentNodes: readonly Sourced[],
  childNodes: readonly Sourced[],
  report: ExtendsReporter,
): Sourced[] {
  const out: Maybe[] = [...parentNodes]
  const at = new Map<string, number>()
  const seen = new Set<string>()

  parentNodes.forEach((item, index) => {
    const id = asString(asRecord(item.value)?.['id'])
    if (id !== undefined) at.set(id, index)
  })

  childNodes.forEach((item, childIndex) => {
    const node = asRecord(item.value)
    const id = asString(node?.['id'])

    if (id !== undefined) {
      if (seen.has(id)) report('dup-node', ['nodes'], `子版里节点 \`${id}\` 出现了不止一次`)
      seen.add(id)
    }

    if (id === undefined) {
      out.push(item)
      return
    }

    const index = at.get(id)
    if (node?.['removed'] === true) {
      if (index === undefined) {
        report(
          'removed-unknown',
          ['nodes', childIndex, 'removed'],
          `父版里没有节点 \`${id}\`，没有可删的`,
        )
        return
      }
      out[index] = GONE
      at.delete(id)
      return
    }

    if (index === undefined) {
      at.set(id, out.length)
      out.push(item)
      return
    }
    out[index] = mergeValue(out[index], item, report, ['nodes', childIndex])
  })

  const result: Sourced[] = []
  for (const item of out) {
    if (item === GONE || item === undefined) continue
    const node = asRecord(item.value)
    if (node !== undefined) delete node['removed']
    result.push(item)
  }
  return result
}

/** 深合并：映射逐键、数组整体、`nodes` 按 id；同时记下每一段的来源。 */
function mergeGraph(parent: Sourced, child: Sourced, report: ExtendsReporter): Sourced {
  const before = asRecord(parent.value)
  const after = asRecord(child.value)
  if (before === undefined || after === undefined) return child

  const merged: Record<string, Maybe> = {}
  for (const [key, value] of Object.entries(before))
    merged[key] = sourced(value, deeper(parent.origin, key))
  for (const [key, value] of Object.entries(after)) {
    if (key === 'nodes') {
      const parents = asArray(before['nodes']).map((node, index) =>
        sourced(node, deeper(deeper(parent.origin, key), index)),
      )
      const children = asArray(value).map((node, index) =>
        sourced(node, deeper(deeper(child.origin, key), index)),
      )
      merged[key] = sourced(mergeNodes(parents, children, report), deeper(child.origin, key))
      continue
    }
    merged[key] = mergeValue(merged[key], sourced(value, deeper(child.origin, key)), report, [key])
  }

  const value: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(merged)) {
    if (item !== GONE && item !== undefined) value[key] = item.value
  }
  return { value, origin: child.origin }
}

/** 把来源树摊平成 `nodes[2].contract.objective → 文件:路径`。 */
function flatten(
  item: Sourced,
  base: readonly (string | number)[],
  out: Map<string, Origin>,
): void {
  out.set(pathText(base), item.origin)

  if (Array.isArray(item.value)) {
    item.value.forEach((value, index) => {
      flatten(
        isSourced(value) ? value : sourced(value, deeper(item.origin, index)),
        [...base, index],
        out,
      )
    })
    return
  }

  const record = asRecord(item.value)
  if (record === undefined) return
  for (const [key, value] of Object.entries(record)) {
    flatten(sourced(value, deeper(item.origin, key)), [...base, key], out)
  }
}

/** 去掉 `{ value, origin }` 包装（`nodes` 元素是包装过的，别把包装写进结果）。 */
function unwrap(value: unknown): unknown {
  if (isSourced(value)) {
    if (Array.isArray(value.value)) return value.value.map(unwrap)
    const record = asRecord(value.value)
    if (record === undefined) return value.value
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(record)) out[key] = unwrap(item)
    return out
  }
  return Array.isArray(value) ? value.map(unwrap) : value
}

interface MergeState {
  readonly docs: Map<string, Loaded>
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
  state: MergeState = { docs: new Map() },
): Resolved {
  // 合并会删 `removed` 键，克隆一份，别动调用方的 raw。
  const self = sourced(structuredClone(raw), { file, path: [] })
  const text = asString(raw['extends'])
  if (text === undefined) return finish(self, state.docs)

  const parsed = parseExtends(text)
  if (typeof parsed === 'string') {
    report('bad-extends', ['extends'], parsed)
    return finish(self, state.docs)
  }

  const key = `${parsed.id}@${parsed.version}`
  if (seen.has(key)) {
    report('extends-cycle', ['extends'], `继承成环：${[...seen, key].join(' → ')}`)
    return finish(self, state.docs)
  }
  if (depth >= MAX_CHAIN) {
    report('extends-too-long', ['extends'], `继承链超过 ${MAX_CHAIN} 层`, '把中间版本合进来')
    return finish(self, state.docs)
  }

  if (raw['version'] !== parsed.version + 1) {
    report(
      'extends-version',
      ['extends'],
      `带 extends 时 version 必须是父版 +1（父版 v${parsed.version}，这里是 ${String(raw['version'])}）`,
    )
  }

  const parentFile = graphPath(root, parsed.id, parsed.version)
  let parent: Record<string, unknown> | undefined
  try {
    const loaded = loadGraph(readFileSync(parentFile, 'utf8'), parentFile)
    state.docs.set(parentFile, loaded)
    parent = asRecord(loaded.raw)
  } catch {
    report(
      'extends-missing',
      ['extends'],
      `找不到父版 ${parsed.id}@${parsed.version}（${parentFile}），或它解析不通`,
    )
    return finish(self, state.docs)
  }
  if (parent === undefined) {
    report('extends-missing', ['extends'], `父版 ${parsed.id}@${parsed.version} 不是映射`)
    return finish(self, state.docs)
  }
  if (parent['id'] !== parsed.id) {
    report(
      'extends-id-mismatch',
      ['extends'],
      `父版文件里的 id 是 \`${String(parent['id'])}\`，与 extends 的 \`${parsed.id}\` 不一致`,
    )
  }

  const up = resolveExtends(
    parent,
    parentFile,
    root,
    report,
    depth + 1,
    new Set([...seen, key]),
    state,
  )
  const pin = pinOf(up.raw)
  if (pin !== parsed.sha) {
    report(
      'extends-pin-drift',
      ['extends'],
      `父版 ${parsed.id}@${parsed.version} 已被改动（现 pin ${pin}，写的是 ${parsed.sha}）`,
      'harness graph next <id> --repin 重算 pin，或再升一版',
    )
  }

  const merged = mergeGraph(sourced(up.raw, { file: parentFile, path: [] }), self, report)
  return finish(merged, state.docs)
}

function finish(item: Sourced, docs: Map<string, Loaded>): Resolved {
  const origins = new Map<string, Origin>()
  flatten(item, [], origins)
  return { raw: asRecord(unwrap(item)) ?? {}, origins, docs }
}
