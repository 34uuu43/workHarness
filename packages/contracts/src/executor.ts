import type { Capability } from './capability.ts'
import type { NodeContract } from './graph.ts'
import type { GraphId, NodeId, RunId, SkillName } from './ids.ts'
import type { ContextPack } from './packet.ts'
import type { CodedError } from './result.ts'
import type { SpawnRequest, SpawnResult } from './spawn.ts'
import type { ToolHost } from './tool.ts'

/** 硬预算。触顶即 kill，不询问。 */
export interface Budget {
  readonly tokens: number
  readonly wallMs: number
  readonly diskBytes: number
}

export interface SkillRef {
  readonly name: SkillName
  /** 内容哈希，保证同一 run 用的 skill 可复现。 */
  readonly sha256: string
  /** skill 目录的绝对路径；执行器把它挂进节点自己的配置。 */
  readonly root: string
}

export interface GraphRef {
  readonly id: GraphId
  readonly version: number
}

/**
 * 执行器能碰到的路径。只有 `work`（cwd，可写）与 `inbox`（只读）是现行的；
 * `out` 在 `work` 的兄弟位置、由宿主收产物。
 * `share` 是预留：图里允许 `share: level`，但调度器还没把共享目录挂上来。
 */
export interface NodePaths {
  readonly work: string
  readonly inbox: string
  readonly out: string
  readonly share?: string
}

export interface RunRequest {
  readonly runId: RunId
  readonly nodeId: NodeId
  /** 直接父节点（静态节点的 `parent` 也填这里）；根节点为空。 */
  readonly spawnedBy?: NodeId
  readonly graph: GraphRef
  readonly depth: number
  readonly paths: NodePaths
  /** 已物化的输入包清单，同时写进 board。 */
  readonly pack: ContextPack
  /** 契约简报正文，由 runs 层生成后写进 brief.md。 */
  readonly contract: NodeContract
  readonly model?: string
  readonly skills: readonly SkillRef[]
  readonly budget: Budget
  readonly env: Readonly<Record<string, string>>
  /** 执行器自有的续跑令牌（仅当声明 `resume` 能力时使用）。 */
  readonly resumeToken?: string
}

export type StopReason =
  'completed' | 'cancelled' | 'budget-exceeded' | 'failed' | 'awaiting-approval'

export interface Usage {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly wallMs: number
}

export interface ProducedArtifact {
  /** 相对 `out/` 的路径，由 runs 层转存 CAS。 */
  readonly path: string
  readonly mediaType: string
}

/**
 * 执行器方言必须压平到这里。上游结构（ACP JSON、CLI stdout）不得越界。
 */
export type RunEvent =
  | { readonly kind: 'text'; readonly delta: string }
  | {
      readonly kind: 'tool-call'
      readonly callId: string
      readonly tool: string
      readonly input: unknown
    }
  | {
      readonly kind: 'tool-result'
      readonly callId: string
      readonly ok: boolean
      readonly output: string
    }
  | { readonly kind: 'artifact'; readonly artifact: ProducedArtifact }
  | { readonly kind: 'usage'; readonly usage: Usage }
  | { readonly kind: 'needs-approval'; readonly summary: string }
  | {
      readonly kind: 'done'
      readonly stopReason: StopReason
      readonly error?: CodedError
      readonly resumeToken?: string
    }

export function isTerminal(event: RunEvent): boolean {
  return event.kind === 'done'
}

export interface ExecHandle {
  readonly runId: RunId
  readonly nodeId: NodeId
  readonly executor: string
}

export interface RunCtx {
  readonly signal: AbortSignal
  /** 执行器进程/会话的日志出口，落到 `nodes/<id>/acp.log`（board 只记状态事件）。 */
  readonly log: (line: string) => void
  /** 父节点调 `wh_spawn` 时的回调；由调度器实现，执行器只负责转发。 */
  readonly spawn: (request: SpawnRequest) => Promise<SpawnResult>
  /**
   * 本节点的插件工具面（已按 `contract.tools` 收窄）。没装插件时没有这一项，
   * 执行器就只挂自己的 `wh_spawn`。
   */
  readonly tools?: ToolHost
}

export interface Executor {
  /** 稳定标识，同时是锁版本与审计字段。 */
  readonly kind: string
  capabilities(): readonly Capability[]
  /** 每次调用都是一个新会话，禁止跨节点复用会话。 */
  run(req: RunRequest, ctx: RunCtx): AsyncIterable<RunEvent>
  cancel(handle: ExecHandle): Promise<void>
}

/** 便于适配器实现：把异步生成器套上取消语义。 */
export abstract class BaseExecutor implements Executor {
  abstract readonly kind: string
  abstract capabilities(): readonly Capability[]
  abstract run(req: RunRequest, ctx: RunCtx): AsyncIterable<RunEvent>
  async cancel(_handle: ExecHandle): Promise<void> {
    /* 默认由 ctx.signal 生效 */
  }
}
