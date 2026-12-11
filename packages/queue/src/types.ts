import type { GraphRef, RunId } from '@wh/contracts'

/** 顶层目录即状态；前三个在途，后两个终态。 */
export const QUEUE_STATES = ['pending', 'claimed', 'running', 'done', 'dead'] as const
export type QueueState = (typeof QUEUE_STATES)[number]

export const RESIDENT_STATES = ['pending', 'claimed', 'running'] as const
export const TERMINAL_STATES = ['done', 'dead'] as const

export const isResident = (state: QueueState): boolean =>
  (RESIDENT_STATES as readonly string[]).includes(state)

/** 触发来源；`manual` 是 `queue add`，其余由 daemon 的触发源投递。 */
export const TRIGGER_SOURCES = ['manual', 'cron', 'at', 'watch', 'webhook', 'event'] as const
export type TriggerSource = (typeof TRIGGER_SOURCES)[number]

/**
 * `entry.json` 不可变，重试次数由 `retried` 事件推算，不写回这里。
 * 输入此刻只是文本；路径与内容寻址的快照在触发源那一步补。
 */
export interface QueueEntry {
  readonly id: string
  readonly graph: GraphRef
  readonly source: TriggerSource
  /** 触发源给的槽，仅记录：cron 槽、监听到的文件、请求路径等。 */
  readonly slot?: string
  readonly inputs: Readonly<Record<string, string>>
  /** 去重键由触发源给，不含随机数。 */
  readonly dedupeKey: string
  readonly enqueuedAt: number
}

export const EVENT_KINDS = [
  'enqueued',
  'claimed',
  'started',
  'retried',
  'finished',
  'dead',
  'interrupted',
] as const
export type EventKind = (typeof EVENT_KINDS)[number]

export interface QueueEvent {
  readonly at: number
  readonly kind: EventKind
  readonly reason?: string
  readonly runId?: RunId
}

export interface QueueFile {
  readonly entry: QueueEntry
  readonly state: QueueState
  readonly events: readonly QueueEvent[]
}

export type EnqueueInput = {
  readonly graph: GraphRef
  readonly source: TriggerSource
  readonly dedupeKey: string
  readonly slot?: string
  readonly inputs?: Readonly<Record<string, string>>
  readonly now?: number
}

export interface Enqueued {
  readonly id: string
  /** 命中条目的状态；索引指向的条目已经不在了就是 `undefined`。 */
  readonly state?: QueueState | undefined
  /** 同去重键命中在途或 TTL 内的终态条目时，直接返回原 id 与原状态。 */
  readonly duplicate: boolean
}
