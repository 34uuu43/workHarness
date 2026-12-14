import { withWritableDir } from '@wh/sandbox'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Budget, ContextPack, Node, PackOrigin, RunId, ToolDescriptor } from '@wh/contracts'
import { Cas, hashOf } from './cas.ts'
import { briefOf } from './brief.ts'
import {
  briefPath,
  casRoot,
  inboxDir,
  levelIndexPath,
  nodeDir,
  nodesRoot,
  outDir,
  workDir,
} from './layout.ts'
import { planPack, writePack, type Resolver } from './pack.ts'
import { levelOfNode } from './types.ts'

export interface MaterializeOptions {
  readonly dataRoot: string
  readonly runId: RunId
  readonly node: Node
  readonly depth: number
  readonly budget: Budget
  readonly resolve?: Resolver
  /** 给了就用冻结包，不再重新解析输入（重跑走这条路）。 */
  readonly frozen?: ContextPack
  /** 确实装上的声明工具，brief 里带说明用。 */
  readonly tools?: readonly ToolDescriptor[]
  readonly now?: number
}

export interface Materialized {
  readonly pack: ContextPack
  readonly dir: string
}

/** 写临时文件再改名，避免读者看到半个文件。并发写同一目标时靠唯一后缀区分。 */
let tempSeq = 0
async function place(target: string, bytes: Uint8Array): Promise<void> {
  await mkdir(dirname(target), { recursive: true })
  tempSeq += 1
  const temp = `${target}.${process.pid}-${tempSeq}.tmp`
  await writeFile(temp, bytes)
  await rename(temp, target)
}

/**
 * 把包落进节点目录：inbox 逐个复制、pack.json 冻结、brief.md 生成。
 * 没有链接，全是独立副本 —— 子节点怎么写都不会污染别人的字节。
 */
export async function materialize(options: MaterializeOptions): Promise<Materialized> {
  const { dataRoot, runId, node, depth, budget, frozen } = options
  const cas = new Cas(casRoot(dataRoot))
  const dir = nodeDir(dataRoot, runId, node.id)

  const pack =
    frozen ??
    (await planPack({
      node,
      depth,
      resolve: options.resolve ?? (() => Promise.resolve(null)),
      ...(options.now === undefined ? {} : { now: options.now }),
    }))

  // 建节点目录要往封住的 `nodes/` 里加条目，开个窗口；建完就封回去。
  // 目录已经在了（resume/重放）就不用开窗口。
  const build = async (): Promise<void> => {
    await mkdir(inboxDir(dataRoot, runId, node.id), { recursive: true })
    await mkdir(outDir(dataRoot, runId, node.id), { recursive: true })
    await mkdir(workDir(dataRoot, runId, node.id), { recursive: true })
  }
  const exists = await stat(dir).then(
    () => true,
    () => false,
  )
  if (exists) await build()
  else await withWritableDir(nodesRoot(dataRoot, runId), build)

  for (const entry of pack.entries) {
    const bytes = await cas.get({ sha256: entry.sha256, size: entry.bytes })
    await place(join(inboxDir(dataRoot, runId, node.id), entry.as), bytes)
  }

  await writePack(dir, pack)
  await place(
    briefPath(dataRoot, runId, node.id),
    Buffer.from(briefOf(node, pack, budget, options.tools ?? []), 'utf8'),
  )
  await indexLevel(dataRoot, runId, levelOfNode(node.parent), pack)

  return { pack, dir }
}

interface LevelRecord {
  readonly sha256: string
  readonly size: number
  readonly origin: PackOrigin
  readonly by: string[]
}

/**
 * 每层一份只读索引：同一份字节在同一层只登记一次，重复引用合并进 by。
 * 索引只记 hash，不放字节；子节点的 inbox 仍是各自独立的副本。
 * 同层的节点会并发物化，读-改-写必须串行，否则后写的会盖掉先写的。
 */
const levelWrites = new Map<string, Promise<void>>()

function indexLevel(
  dataRoot: string,
  runId: RunId,
  level: string,
  pack: ContextPack,
): Promise<void> {
  const file = levelIndexPath(dataRoot, runId, level)
  const previous = levelWrites.get(file) ?? Promise.resolve()
  const next = previous.then(() => writeLevel(file, pack))
  levelWrites.set(file, next)
  void next.finally(() => {
    if (levelWrites.get(file) === next) levelWrites.delete(file)
  })
  return next
}

async function writeLevel(file: string, pack: ContextPack): Promise<void> {
  if (pack.entries.length === 0) return
  const merged = new Map<string, LevelRecord>()

  const existing = await readFile(file, 'utf8').catch(() => '')
  for (const line of existing.split('\n')) {
    if (line.trim().length === 0) continue
    const record = JSON.parse(line) as LevelRecord
    merged.set(record.sha256, { ...record, by: [...record.by] })
  }

  for (const entry of pack.entries) {
    const record = merged.get(entry.sha256) ?? {
      sha256: entry.sha256,
      size: entry.bytes,
      origin: entry.origin,
      by: [],
    }
    if (!record.by.includes(pack.node)) record.by.push(pack.node)
    merged.set(entry.sha256, record)
  }

  await place(
    file,
    Buffer.from(`${[...merged.values()].map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8'),
  )
}

/** 收尾核对：inbox 必须与 pack 一致，被就地改过就报出来。 */
export async function verifyInbox(
  dataRoot: string,
  runId: RunId,
  pack: ContextPack,
): Promise<string[]> {
  const problems: string[] = []
  for (const entry of pack.entries) {
    const file = join(inboxDir(dataRoot, runId, pack.node), entry.as)
    const bytes = await readFile(file).catch(() => null)
    if (bytes === null) {
      problems.push(`${entry.as} 不见了`)
      continue
    }
    if (bytes.byteLength !== entry.bytes || hashOf(bytes) !== entry.sha256) {
      problems.push(`${entry.as} 被就地改动`)
    }
  }
  return problems
}
