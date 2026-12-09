import { join } from 'node:path'
import type { NodeId, RunId } from '@wh/contracts'
import type { LevelId } from './types.ts'

export const RUNS_DIR = 'runs'
export const CAS_DIR = 'cas'

export function casRoot(dataRoot: string): string {
  return join(dataRoot, CAS_DIR)
}

export function runsRoot(dataRoot: string): string {
  return join(dataRoot, RUNS_DIR)
}

export function runDir(dataRoot: string, runId: RunId): string {
  return join(runsRoot(dataRoot), runId)
}

export const nodeDir = (dataRoot: string, runId: RunId, node: NodeId): string =>
  join(runDir(dataRoot, runId), 'nodes', node)

/** 一级容器：所有节点目录的父目录，run 进行中封住（见 sandbox `seal`）。 */
export function nodesRoot(dataRoot: string, runId: RunId): string {
  return join(runDir(dataRoot, runId), 'nodes')
}

/**
 * 运行期节点的 id 带 `/`（`web/verify-a-1`），所以它的目录落在 spawner 目录**里面**。
 * 于是 `nodes/web/` 同时是 `web` 自己的目录和它子节点的父目录 —— 判断"这是不是节点目录"看
 * `pack.json` 在不在，别看有没有子目录。
 */

export function inboxDir(dataRoot: string, runId: RunId, node: NodeId): string {
  return join(nodeDir(dataRoot, runId, node), 'inbox')
}

export function outDir(dataRoot: string, runId: RunId, node: NodeId): string {
  return join(nodeDir(dataRoot, runId, node), 'out')
}

export function workDir(dataRoot: string, runId: RunId, node: NodeId): string {
  return join(nodeDir(dataRoot, runId, node), 'work')
}

export function packPath(dataRoot: string, runId: RunId, node: NodeId): string {
  return join(nodeDir(dataRoot, runId, node), 'pack.json')
}

export function briefPath(dataRoot: string, runId: RunId, node: NodeId): string {
  return join(nodeDir(dataRoot, runId, node), 'brief.md')
}

export function boardPath(dataRoot: string, runId: RunId): string {
  return join(runDir(dataRoot, runId), 'board.jsonl')
}

/** 每层一份的共享只读索引：只记 hash，不放字节。 */
export function levelIndexPath(dataRoot: string, runId: RunId, level: LevelId): string {
  return join(runDir(dataRoot, runId), 'levels', level, 'inputs.jsonl')
}
