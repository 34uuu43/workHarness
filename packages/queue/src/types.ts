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
 * 入参快照：入队时字节已经进了 CAS，这里只记哈希、字节数与来路。
 * `entry.json` 不记路径 —— 认领时文件可能已经被改过。
 */
export const INPUT_FROM = ['text', 'path', 'watch', 'webhook'] as const
export type InputFrom = (typeof INPUT_FROM)[number]

export interface InputRef {
  readonly sha256: string
  readonly bytes: number
  readonly from: InputFrom
}

/**
 * `entry.json` 不可变，重试次数由 `retried` 事件推算，不写回这里。
 */
export interface QueueEntry {
  readonly id: string
  readonly graph: GraphRef
  readonly source: TriggerSource
  /** 触发源给的槽，仅记录：cron 槽、监听到的文件、请求路径等。 */
  readonly slot?: string
  /** cron 追赶时跳过的槽数，其余来源不填。 */
  readonly skippedSlots?: number
  readonly inputs: Readonly<Record<string, InputRef>>
  /** 去重键由触发源给，不含随机数。 */
  readonly dedupeKey: string
  readonly enqueuedAt: number
}

export const EVENT_KINDS = [
  'enqueued',
  'claimed',
  'started',
  'retried',
  'reset',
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
  /** `retried` 专用：到这个时刻才允许再认领。 */
  readonly retryAt?: number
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
  readonly skippedSlots?: number
  readonly inputs?: Readonly<Record<string, InputRef>>
  readonly now?: number
}

export interface Enqueued {
  readonly id: string
  /** 命中条目的状态；索引指向的条目已经不在了就是 `undefined`。 */
  readonly state?: QueueState | undefined
  /** 同去重键命中在途或 TTL 内的终态条目时，直接返回原 id 与原状态。 */
  readonly duplicate: boolean
}
