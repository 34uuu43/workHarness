import { readFile } from 'node:fs/promises'
import {
  CONNECTION_NAME,
  parseModel,
  type GraphDef,
  type NodeId,
  type ProviderBlock,
  type ProviderTable,
} from '@wh/contracts'

/** 连接表的问题都从这里出：文件坏、字段不认、名字撞、节点指了不存在的连接。 */
export class ConnectionsError extends Error {
  readonly code = 'connections'
  constructor(message: string) {
    super(message)
    this.name = 'ConnectionsError'
  }
}

const BLOCK_KEYS = new Set(['npm', 'baseURL', 'options', 'models'])

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined

/** 名字要能当 `provider/model` 的前缀，否则写进节点配置也对不上。 */
function checkName(name: string): void {
  if (!CONNECTION_NAME.test(name)) {
    throw new ConnectionsError(`连接名必须以字母数字开头，且只用 [a-z0-9._-]：${name}`)
  }
}

function parseBlock(name: string, raw: unknown): ProviderBlock {
  checkName(name)
  if (!isRecord(raw)) throw new ConnectionsError(`连接 ${name} 必须是对象`)
  for (const key of Object.keys(raw)) {
    if (!BLOCK_KEYS.has(key)) throw new ConnectionsError(`连接 ${name} 有不认的字段 ${key}`)
  }
  const models = raw['models']
  if (!Array.isArray(models) || models.length === 0) {
    throw new ConnectionsError(`连接 ${name} 必须列出 models`)
  }
  const names = models.map((item) => {
    const model = text(item)
    if (model === undefined || !CONNECTION_NAME.test(model)) {
      throw new ConnectionsError(`连接 ${name} 的 models 里有不合法的模型：${String(item)}`)
    }
    return model
  })
  const baseURL = text(raw['baseURL'])
  const options = raw['options']
  if (options !== undefined && !isRecord(options)) {
    throw new ConnectionsError(`连接 ${name} 的 options 必须是对象`)
  }
  if (baseURL === undefined && options === undefined) {
    throw new ConnectionsError(`连接 ${name} 至少给 baseURL 或 options`)
  }
  const npm = text(raw['npm'])
  return {
    models: names,
    ...(npm === undefined ? {} : { npm }),
    ...(baseURL === undefined ? {} : { baseURL }),
    ...(options === undefined ? {} : { options: options as Record<string, unknown> }),
  }
}

async function readJson(file: string, what: string): Promise<unknown> {
  let raw: string
  try {
    raw = (await readFile(file, 'utf8')).replace(/^\uFEFF/, '')
  } catch {
    throw new ConnectionsError(`读不到${what} ${file}`)
  }
  try {
    return JSON.parse(raw) as unknown
  } catch {
    throw new ConnectionsError(`${what}不是合法 JSON：${file}`)
  }
}

/**
 * 读连接表：`{ "<名字>": { baseURL, models, ... } }`。
 * 单条目也能写，但单文件糖在 `connectionTable` 里，这里只认表。
 */
export async function loadConnections(file: string): Promise<ProviderTable> {
  const raw = await readJson(file, '连接表')
  if (!isRecord(raw)) throw new ConnectionsError(`连接表必须是对象：${file}`)
  const table = new Map<string, ProviderBlock>()
  for (const [name, block] of Object.entries(raw)) {
    const parsed = parseBlock(name, block)
    if (table.has(name)) throw new ConnectionsError(`连接名重复：${name}`)
    table.set(name, parsed)
  }
  return table
}

/**
 * `--provider` 的糖：一个 provider JSON 文件当成只有一条的表，条目名取文件里的 `name`。
 * 老命令因此不用改，和连接表混用也行（重名算错）。
 */
export async function loadProviderAsConnection(file: string): Promise<[string, ProviderBlock]> {
  const raw = await readJson(file, 'provider 文件')
  if (!isRecord(raw)) throw new ConnectionsError(`provider 文件必须是对象：${file}`)
  const name = text(raw['name'])
  if (name === undefined) throw new ConnectionsError(`provider 文件里缺 name：${file}`)
  const rest: Record<string, unknown> = { ...raw }
  delete rest['name']
  return [name, parseBlock(name, rest)]
}

export interface ConnectionSources {
  /** `--connections` 或 `WH_CONNECTIONS`。 */
  readonly connections?: string | undefined
  /** `--provider`（单条目糖）。 */
  readonly provider?: string | undefined
}

/** 把所有来源并成一张表；同一名字出现两次就是错，不静默覆盖。 */
export async function connectionTable(sources: ConnectionSources): Promise<ProviderTable> {
  const table = new Map<string, ProviderBlock>()
  const add = (name: string, block: ProviderBlock, from: string): void => {
    if (table.has(name)) throw new ConnectionsError(`连接名 ${name} 被 ${from} 重复定义`)
    table.set(name, block)
  }
  if (sources.connections !== undefined && sources.connections !== '') {
    for (const [name, block] of await loadConnections(sources.connections))
      add(name, block, sources.connections)
  }
  if (sources.provider !== undefined && sources.provider !== '') {
    const [name, block] = await loadProviderAsConnection(sources.provider)
    add(name, block, sources.provider)
  }
  return table
}

/**
 * 每个 agent 节点的最终模型：`override`（`--model`/`WH_MODEL`） > `node.model` >
 * `graph.defaultModel`。解析不出来的一次列全，别让人挤牙膏式地改。
 */
export function resolveModels(
  graph: GraphDef,
  table: ProviderTable,
  override: string | undefined,
): ReadonlyMap<NodeId, string> {
  const top = override === undefined || override === '' ? undefined : override
  const models = new Map<NodeId, string>()
  const problems: string[] = []

  for (const node of graph.nodes) {
    if (node.kind !== 'agent') continue
    const target = top ?? node.model ?? graph.defaultModel
    if (target === undefined || target === '') {
      problems.push(
        `model/missing：${node.id} 没绑定模型，写 node.model、graph.defaultModel 或给 --model`,
      )
      continue
    }
    const ref = parseModel(target)
    if (ref === null) {
      problems.push(`model/shape：${node.id} 的模型必须是 provider/model：${target}`)
      continue
    }
    const block = table.get(ref.connection)
    if (block === undefined) {
      problems.push(`model/connection：${node.id} 的连接表里没有 ${ref.connection}`)
      continue
    }
    if (!block.models.includes(ref.model)) {
      problems.push(
        `model/not-offered：${node.id} 的连接 ${ref.connection} 没提供模型 ${ref.model}`,
      )
      continue
    }
    models.set(node.id, target)
  }

  if (problems.length > 0) throw new ConnectionsError(problems.join('\n'))
  return models
}
