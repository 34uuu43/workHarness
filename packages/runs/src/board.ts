import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { GraphRef, NodeId, RunId } from '@wh/contracts'
import { boardPath } from './layout.ts'
import type { CommittedOutput } from './commit.ts'

export type BoardEvent =
  | {
      readonly kind: 'run-start'
      readonly graph: GraphRef
      readonly title: string
      readonly graphSha?: string
      /** 本 run 用到的插件集合哈希（排序后的 `name@treeSha`）；空集也写。 */
      readonly pluginSetSha: string
      /** 本 run 用到的 skill 集合哈希（排序后的 `name@sha256`）；空集也写。 */
      readonly skillSetSha: string
    }
  | {
      readonly kind: 'node-requested'
      readonly spawner: NodeId
      readonly name: string
      readonly requestSha: string
      readonly detail: string
    }
  | { readonly kind: 'node-spawned'; readonly node: NodeId; readonly spawner: NodeId }
  | { readonly kind: 'node-ready'; readonly node: NodeId }
  | {
      readonly kind: 'node-running'
      readonly node: NodeId
      readonly executor: string
      /** 本节点手上的工具名（排序）；回放才看得出当时有什么。 */
      readonly tools: readonly string[]
    }
  | {
      readonly kind: 'pack-frozen'
      readonly node: NodeId
      readonly manifestSha: string
      readonly detail: string
    }
  | {
      readonly kind: 'node-done'
      readonly node: NodeId
      readonly outputs: readonly CommittedOutput[]
    }
  | {
      readonly kind: 'node-failed'
      readonly node: NodeId
      readonly code: string
      readonly message: string
    }
  | { readonly kind: 'node-awaiting'; readonly node: NodeId; readonly summary: string }
  | { readonly kind: 'run-end'; readonly status: string }

export interface BoardLine {
  readonly seq: number
  readonly at: number
  readonly event: BoardEvent
}

/**
 * board 只追加。状态是投影，回放与分叉都是派生。
 * 并发追加用单行 JSON，靠 O_APPEND 的原子性，不加锁。
 */
export async function appendBoard(
  dataRoot: string,
  runId: RunId,
  event: BoardEvent,
  now = Date.now(),
): Promise<void> {
  const file = boardPath(dataRoot, runId)
  await mkdir(dirname(file), { recursive: true })
  await appendFile(file, `${JSON.stringify({ at: now, event })}\n`, 'utf8')
}

export async function readBoard(dataRoot: string, runId: RunId): Promise<BoardLine[]> {
  const text = await readFile(boardPath(dataRoot, runId), 'utf8').catch(() => '')
  return text
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line, index) => {
      const parsed = JSON.parse(line) as { at: number; event: BoardEvent }
      return { seq: index + 1, at: parsed.at, event: parsed.event }
    })
}
