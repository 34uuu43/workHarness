import { appendBoard, readBoard, type BoardEvent, type BoardLine } from './board.ts'
import { blobOf } from './cas.ts'
import type { CommittedOutput } from './commit.ts'
import { SessionPool } from './lease.ts'
import type { Resolver } from './pack.ts'
import {
  DEFAULT_SPAWN_LIMITS,
  SpawnController,
  type ArtifactRef,
  type SpawnHost,
  type SpawnLimits,
  type SpawnNode,
  type SpawnOutcome,
} from './spawn.ts'
import { depthOf, type Node, type NodeId, type NodeState, type RunId } from '@wh/contracts'

/**
 * host 的落地：把 `SpawnController` 的抽象口子接到真 board 与真产物账上。
 *
 * 这里不做执行 —— `launch` 由调度器给。这一层只保证两件事：
 * 1. board 的事件真落盘（不是内存数组）。
 * 2. `nodeArtifact` / `graphInput` 只返回**确实收进 CAS 的**引用，父节点拿到的
 *    产物字节和子节点 inbox 里的一模一样。
 */
export interface SpawnReplayRecord {
  readonly spawner: NodeId
  readonly requestSha: string
}

/**
 * 产物账。节点成功收产物后由调度器记账，独立于控制器状态。
 * 键是 `<node>/<path>`；同节点重跑整组覆盖。
 */
export class ArtifactLedger {
  readonly #byNode = new Map<NodeId, Map<string, ArtifactRef>>()
  readonly #graphInputs = new Map<string, ArtifactRef>()

  record(node: NodeId, outputs: readonly CommittedOutput[]): void {
    const map = new Map<string, ArtifactRef>()
    for (const output of outputs)
      map.set(output.path, { sha256: output.sha256, bytes: output.size })
    this.#byNode.set(node, map)
  }

  artifact(node: NodeId, path: string): ArtifactRef | undefined {
    return this.#byNode.get(node)?.get(path)
  }

  outputs(node: NodeId): readonly (readonly [string, ArtifactRef])[] {
    return [...(this.#byNode.get(node) ?? [])]
  }

  /** 图级入参由 run 启动时登记；节点只能当输入引用，读不到就当作缺。 */
  input(name: string, ref: ArtifactRef): void {
    this.#graphInputs.set(name, ref)
  }

  graphInput(name: string): ArtifactRef | undefined {
    return this.#graphInputs.get(name)
  }
}

export interface SpawnRuntimeOptions {
  readonly dataRoot: string
  readonly runId: RunId
  readonly launch: SpawnHost['launch']
  readonly pool?: SessionPool
  readonly limits?: Partial<SpawnLimits>
  /** 回放：`node-requested` 逐条对账，入参哈希一飘就抛 `replay-diverged`。 */
  readonly replay?: readonly SpawnReplayRecord[]
  readonly now?: () => number
}

export interface SpawnRuntime {
  readonly controller: SpawnController
  readonly ledger: ArtifactLedger
  /** 直接写 board（调度器的 ready/running/awaiting 用它）。 */
  board(event: BoardEvent): Promise<void>
  /** 静态节点直接灌（已带状态/产物用）；静态图优先用 `seedGraph`。 */
  seed(nodes: readonly SpawnNode[]): void
  seedGraph(nodes: readonly Node[], stateOf?: (node: Node) => NodeState): void
  graphInput(name: string, ref: ArtifactRef): void
  /** 节点成功：先记账、再写 board、最后放行父节点（顺序不能反）。 */
  succeed(node: NodeId, summary: string, outputs: readonly CommittedOutput[]): Promise<void>
  fail(node: NodeId, outcome: Exclude<SpawnOutcome, { state: 'succeeded' }>): Promise<void>
  /** 收池；之后 `acquire` 会抛，在途 spawn 走 `lease-closed`。 */
  close(): void
}

/** 把 board 里的 `node-requested` 抽回成回放序列。 */
export async function replayFromBoard(
  dataRoot: string,
  runId: RunId,
): Promise<SpawnReplayRecord[]> {
  const lines = await readBoard(dataRoot, runId).catch(() => [] as BoardLine[])
  return lines.flatMap((line) =>
    line.event.kind === 'node-requested'
      ? [{ spawner: line.event.spawner, requestSha: line.event.requestSha }]
      : [],
  )
}

export function createSpawnRuntime(options: SpawnRuntimeOptions): SpawnRuntime {
  const { dataRoot, runId } = options
  const ledger = new ArtifactLedger()
  const now = options.now ?? Date.now

  const board = async (event: BoardEvent): Promise<void> => {
    await appendBoard(dataRoot, runId, event, now())
  }

  const controller = new SpawnController(
    {
      board,
      launch: options.launch,
      nodeArtifact: (node, path) => ledger.artifact(node, path),
      graphInput: (name) => ledger.graphInput(name),
    },
    options.pool ?? new SessionPool(DEFAULT_SPAWN_LIMITS.maxSessions),
    { ...DEFAULT_SPAWN_LIMITS, ...options.limits },
    options.replay,
  )

  return {
    controller,
    ledger,
    board,

    seed(nodes) {
      controller.seed(nodes)
    },

    /** `needs` 就是"谁依赖谁"，`parent` 即直系父；都从这里推，不另写一份。 */
    seedGraph(nodes, stateOf = () => 'pending') {
      const depths = new Map(nodes.map((node) => [node.id, depthOf(nodes, node.id)]))
      controller.seed(
        nodes.map((node) => ({
          id: node.id,
          name: node.id,
          kind: node.kind,
          ...(node.parent === undefined ? {} : { parent: node.parent }),
          ...(node.parent === undefined ? {} : { spawnedBy: node.parent }),
          depth: depths.get(node.id) ?? 0,
          state: stateOf(node),
          outputs: node.outputs,
        })),
      )
    },

    graphInput(name, ref) {
      ledger.input(name, ref)
    },

    async succeed(node, summary, outputs) {
      ledger.record(node, outputs)
      await board({ kind: 'node-done', node, outputs })
      await controller.settle(node, { state: 'succeeded', summary })
    },

    async fail(node, outcome) {
      await board({ kind: 'node-failed', node, code: outcome.code, message: outcome.message })
      await controller.settle(node, outcome)
    },

    close() {
      controller.pool.close()
    },
  }
}

/**
 * 给 `planPack` 用的解析器：只认账上有记录的来源，其余一律 `null`。
 * 入参的有无由 `spawn`/`planPack` 判，这里不猜。
 */
export function ledgerResolver(ledger: ArtifactLedger): Resolver {
  return async (origin) => {
    const ref =
      origin.kind === 'graph'
        ? ledger.graphInput(origin.name)
        : ledger.artifact(origin.node, origin.path)
    return ref === undefined ? null : blobOf(ref.sha256, ref.bytes)
  }
}
