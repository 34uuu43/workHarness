import { join } from 'node:path'
import type { QueueState } from './types.ts'

/**
 * 队列根与 `runs/`、`cas/` 平级，同样归 `data/`。
 *
 * 状态就是条目所在的**顶层目录**：同盘 `rename` 原子，崩溃后按目录重建，
 * 不靠内存。`entry.json` 在同目录里跟着一起搬。
 */
export const QUEUE_DIR = 'queue'
export const ENTRY_FILE = 'entry.json'
export const EVENTS_FILE = 'events.jsonl'
/** 退避到点才会被认领；跟着条目目录一起搬，认领时删掉。 */
export const RETRY_FILE = 'retry-at'
export const DAEMON_LOCK = 'daemon.lock'

export const queueRoot = (dataRoot: string): string => join(dataRoot, QUEUE_DIR)
export const stateRoot = (dataRoot: string, state: QueueState): string =>
  join(queueRoot(dataRoot), state)
export const entryDir = (dataRoot: string, state: QueueState, id: string): string =>
  join(stateRoot(dataRoot, state), id)
export const tmpRoot = (dataRoot: string): string => join(queueRoot(dataRoot), 'tmp')
export const seenRoot = (dataRoot: string): string => join(queueRoot(dataRoot), 'seen')
/** `watch` 的落点，不监 `graphs/`。 */
export const inboxRoot = (dataRoot: string): string => join(queueRoot(dataRoot), 'inbox')
export const daemonLock = (dataRoot: string): string => join(queueRoot(dataRoot), DAEMON_LOCK)
/** webhook 的 HMAC 密钥；首次启用时生成。 */
export const queueToken = (dataRoot: string): string => join(queueRoot(dataRoot), 'token')
