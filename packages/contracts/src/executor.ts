import type { Capability } from './capability.ts'
import type { GraphId, NodeId, RunId, ScopeId, SkillName } from './ids.ts'
import type { CodedError } from './result.ts'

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
}

export interface GraphRef {
  readonly id: GraphId
  readonly version: number
}

/** 执行器拿到的只读视图，由 runs 层预先挂好 junction/软链。 */
export interface NodeMounts {
  /** 自身作用域当前内容 → `in/self`。 */
  readonly self?: string
  /** 直接父作用域 → `in/parent`（仅 scope:new 时存在）。 */
  readonly parent?: string
  /** 点名的兄弟节点产物 → `in/<nodeId>`。 */
  readonly nodes?: Readonly<Record<string, string>>
}

export interface RunRequest {
  readonly runId: RunId
  readonly nodeId: NodeId
  readonly graph: GraphRef
  /** 节点暂存区，也是唯一可写目录。 */
  readonly cwd: string
  readonly writeScope: ScopeId
  readonly mounts: NodeMounts
  readonly prompt: string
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
  /** 相对 cwd 的路径；由 runs 层计算 sha256 并转存 CAS。 */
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
  /** 执行器进程/会话的日志出口，落到该节点的 board 段。 */
  readonly log: (line: string) => void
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
