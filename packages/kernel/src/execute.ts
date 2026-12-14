import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createInterface, type Interface } from 'node:readline/promises'
import {
  HOST_TOOLS,
  MAX_NODES,
  MAX_SESSIONS_PER_RUN,
  newRunId,
  type GraphDef,
  type NodeId,
  type RunId,
} from '@wh/contracts'
import { AcpExecutor } from '@wh/executor-acp'
import { resolveSkills, toolHostFor, type ToolRegistry } from '@wh/extensions'
import {
  compileFile,
  formatReport,
  graphDir,
  graphPath,
  GraphInvalidError,
  parseRef,
  pinOf,
  versionsIn,
} from '@wh/graph'
import { resolveHome } from '@wh/platform'
import {
  boardPath,
  Cas,
  casRoot,
  createSpawnRuntime,
  replayFromBoard,
  Scheduler,
  SessionPool,
} from '@wh/runs'
import { connectionTable, resolveModels } from './connections.ts'

/**
 * `graphFile` 接受文件路径、`<id>`、`<id>@<N>`。
 * 不给版本取最高版，并把解析结果说出来 —— 不静默跑别的版本。
 */
export const graphFile = (raw: string): string => {
  if (existsSync(raw)) return raw

  const ref = parseRef(raw)
  if (typeof ref === 'string') throw new Error(ref)

  const root = resolveHome().graphs
  const dir = graphDir(root, ref.id)
  const versions = versionsIn(dir)
  if (versions.length === 0) throw new Error(`找不到图：${raw}（${dir} 下没有 v<N>.yaml）`)

  const version = ref.version ?? versions[0]!
  if (!versions.includes(version)) {
    throw new Error(
      `图 ${ref.id} 没有 v${version}（现有：${versions.map((v) => `v${v}`).join('、')}）`,
    )
  }
  if (ref.version === undefined) console.error(`解析 ${raw} → ${ref.id}@${version}（最高版）`)
  return graphPath(root, ref.id, version)
}

/** `--data` 缺省走安装态的数据根；给了就按给定路径（测试与探针要用）。 */
export const dataRootOf = (raw: string | undefined): string =>
  raw === undefined ? resolveHome().data : resolve(raw)

/** 编译失败时先把逐条 finding 打出来，别只剩一句「N 处错误」。 */
export async function compileChecked(file: string, root: string) {
  try {
    return await compileFile(file, root)
  } catch (error) {
    if (error instanceof GraphInvalidError) console.error(formatReport(file, error.findings))
    throw error
  }
}

export interface RunOptions {
  readonly data?: string
  readonly model?: string
  /** 连接表文件；也可用 `WH_CONNECTIONS`。 */
  readonly connections?: string
  /** 单条目糖：按 provider 文件里的 `name` 变成一条连接。 */
  readonly provider?: string
  readonly input?: readonly string[]
  readonly yes?: boolean
  readonly json?: boolean
  /** 指定 runId；daemon 要先把它写进队列事件，再起跑。 */
  readonly runId?: RunId
  /** 外部掐断（条目墙钟）：等同于 `scheduler.cancel()`。 */
  readonly signal?: AbortSignal
  /** 插件工具注册表；缺省（回归、测试）就没有插件工具面。 */
  readonly tools?: ToolRegistry
  /** 本 run 装载插件的集合哈希；kernel 从宿主取。 */
  readonly pluginSetSha?: string
}

export interface RunContext {
  readonly dataRoot: string
  readonly runId: RunId
  readonly graph: GraphDef
}

export interface RunOutcome {
  readonly runId: RunId
  readonly ok: boolean
}

/** 图入参从文件读进 CAS，只认图上声明过的名字。 */
async function loadInputs(
  graph: GraphDef,
  pairs: readonly string[],
  cas: Cas,
  runtime: ReturnType<typeof createSpawnRuntime>,
): Promise<void> {
  const given = new Map<string, string>()
  for (const pair of pairs) {
    const at = pair.indexOf('=')
    if (at <= 0) throw new Error(`--input 要写成 name=path：${pair}`)
    given.set(pair.slice(0, at), pair.slice(at + 1))
  }
  for (const spec of graph.inputs ?? []) {
    const path = given.get(spec.name)
    if (path === undefined) {
      if (spec.required !== false) throw new Error(`缺图入参：--input ${spec.name}=<file>`)
      continue
    }
    given.delete(spec.name)
    const blob = await cas.put(await readFile(path))
    runtime.graphInput(spec.name, { sha256: blob.sha256, bytes: blob.size })
  }
  for (const extra of given.keys()) {
    console.error(`! 图上没有这个入参 ${extra}，已忽略`)
  }
}

/** 看闸门：默认在 TTY 问一句，非 TTY 或 --yes 直接放行。 */
function watchGates(scheduler: Scheduler, yes: boolean): { readonly stop: () => void } {
  const asked = new Set<NodeId>()
  let rl: Interface | null = null
  let busy = false
  let stopped = false

  const tick = async (): Promise<void> => {
    if (busy || stopped) return
    busy = true
    try {
      for (const id of scheduler.approvals()) {
        if (asked.has(id)) continue
        asked.add(id)
        if (yes || process.stdin.isTTY !== true) {
          await scheduler.approve(id)
          console.log(`闸门 ${id} 自动放行`)
          continue
        }
        rl ??= createInterface({ input: process.stdin, output: process.stdout })
        const summary = scheduler.gateSummary(id) ?? '（无说明）'
        const answer = await rl.question(`\n闸门 ${id}：${summary}\n放行？[Y/n] `)
        if (/^n/i.test(answer.trim())) {
          asked.delete(id)
          console.log(`停在闸门 ${id}，按 Ctrl+C 结束整跑`)
        } else {
          await scheduler.approve(id)
        }
      }
    } finally {
      busy = false
    }
  }

  const timer = setInterval(() => void tick(), 120)
  return {
    stop() {
      stopped = true
      clearInterval(timer)
      rl?.close()
    },
  }
}

export async function runGraph(
  file: string | null,
  opts: RunOptions,
  resume?: RunContext,
): Promise<RunOutcome> {
  const graph = resume?.graph ?? (await compileFile(file ?? graphFile(''), resolveHome().graphs))
  const dataRoot = dataRootOf(opts.data)
  // resume 追加到原 run：board、节点目录、产物都留在同一处，回放才对得上账。
  const runId = resume?.runId ?? opts.runId ?? newRunId()
  const cas = new Cas(casRoot(dataRoot))
  const model = opts.model ?? process.env['WH_MODEL']
  const hasAgent = graph.nodes.some((item) => item.kind === 'agent')
  const table = await connectionTable({
    connections: opts.connections ?? process.env['WH_CONNECTIONS'],
    provider: opts.provider,
  })
  // 全静态 join/tool 的图不开会话，模型可以缺省；有 agent 就先按绑定解析出来。
  const models = hasAgent ? resolveModels(graph, table, model) : new Map<NodeId, string>()
  const fallback = models.values().next().value ?? 'unused/unused'

  // 池只建一次，静态节点与 spawn 子节点共用；图形值由调度器再夹到硬顶。
  const pool = new SessionPool(graph.concurrency.maxConcurrentSessions)
  let scheduler: Scheduler | null = null
  const runtime = createSpawnRuntime({
    dataRoot,
    runId,
    pool,
    launch: (node, request) => {
      if (scheduler === null) throw new Error('调度器还没建好')
      return scheduler.launchSpawned(node, request)
    },
    limits: { maxNodes: MAX_NODES, maxSessions: MAX_SESSIONS_PER_RUN },
    ...(resume === undefined
      ? {}
      : { replay: await replayFromBoard(resume.dataRoot, resume.runId) }),
  })

  await loadInputs(graph, opts.input ?? [], cas, runtime)

  scheduler = new Scheduler({
    dataRoot,
    runId,
    graph,
    graphSha: pinOf(graph),
    runtime,
    executor: new AcpExecutor({
      model: fallback,
      root: process.cwd(),
      ...(table.size === 0 ? {} : { providers: table }),
    }),
    models,
    skills: (node) => resolveSkills(dataRoot, node.skills ?? []),
    ...(opts.tools === undefined ? {} : { tools: toolHostFor(opts.tools, HOST_TOOLS) }),
    ...(opts.pluginSetSha === undefined ? {} : { pluginSetSha: opts.pluginSetSha }),
  })

  console.log(`run ${runId}  ${graph.id}@${graph.version}  data=${dataRoot}`)
  const gates = watchGates(scheduler, opts.yes === true)
  const onAbort = (): void => scheduler?.cancel()
  if (opts.signal?.aborted === true) onAbort()
  else opts.signal?.addEventListener('abort', onAbort)
  try {
    await scheduler.start()
  } finally {
    gates.stop()
    opts.signal?.removeEventListener('abort', onAbort)
  }

  const states = scheduler.states()
  const bad = states.some(([, state]) => state !== 'succeeded' && state !== 'skipped')
  if (opts.json === true) {
    console.log(
      JSON.stringify({
        runId,
        ok: !bad,
        nodes: states.map(([id, state]) => ({ id, state })),
      }),
    )
  } else {
    for (const [id, state] of states) {
      const usage = scheduler.usage(id)
      const tokens = usage === undefined ? '' : `  ${usage.inputTokens + usage.outputTokens} tok`
      console.log(`  ${id.padEnd(32)} ${state}${tokens}`)
    }
    console.log(`${bad ? '✗' : '✓'} run ${runId} ${bad ? '未全部成功' : '完成'}`)
    console.log(`board: ${boardPath(dataRoot, runId)}`)
  }
  return { runId, ok: !bad }
}
