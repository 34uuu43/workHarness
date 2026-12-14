import { mkdir, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  HOST_TOOLS,
  newRunId,
  type ContextPack,
  type Executor,
  type GraphDef,
  type Node,
  type NodeId,
  type ProviderTable,
  type RunId,
} from '@wh/contracts'
import { resolveSkills, toolHostFor, type ToolRegistry } from '@wh/extensions'
import { compileFile, graphDir, graphPath, parseRef, pinOf, versionsIn } from '@wh/graph'
import {
  Cas,
  casRoot,
  commitOutputs,
  createSpawnRuntime,
  outDir,
  readPack,
  runDir,
  Scheduler,
  SessionPool,
} from '@wh/runs'
import { resolveModels } from './connections.ts'
import { fixtureDir, fixturesRoot, readFixture } from './fixtures.ts'

export type Verdict = 'pass' | 'drift' | 'fail'

export interface NodeReport {
  readonly node: NodeId
  readonly verdict: Verdict
  readonly reason: string
}

export interface RegressionNote {
  readonly code: 'fixture-missing' | 'fixture-orphan' | 'fixture-bad' | 'fixture-model-drift'
  readonly node: NodeId
  readonly reason: string
}

export interface RegressionReport {
  readonly id: string
  readonly version: number
  readonly runId: RunId
  readonly nodes: readonly NodeReport[]
  /** 不拦合入的提示：缺 fixture、孤立 fixture、坏掉跳过的。 */
  readonly notes: readonly RegressionNote[]
  readonly ok: boolean
}

export interface RegressionOptions {
  readonly dataRoot: string
  readonly graphsRoot: string
  /** `<id>` 或 `<id>@<N>`；不给版本取最高版。 */
  readonly ref: string
  readonly executor: (graph: GraphDef) => Executor
  /** `--model` / `WH_MODEL`：压过图上的绑定。 */
  readonly override?: string
  /** 连接表，用来把 `provider/model` 解析成真连接。 */
  readonly table?: ProviderTable
  readonly jobs?: number
  readonly requireAll?: boolean
  /** 插件工具注册表；缺省就没有插件工具面。 */
  readonly tools?: ToolRegistry
  /** 本 run 装载插件的集合哈希；kernel 从宿主取。 */
  readonly pluginSetSha?: string
}

interface LoadedFixture {
  readonly node: Node
  readonly pack: ContextPack
  /** fixture 里记的录制时模型，只作溯源。 */
  readonly recordedModel?: string
}

const isFixtureDir = (name: string): boolean => !name.includes('/')

/** 缺失或坏掉的 fixture 只记提示，不拖累其它节点。 */
async function plan(
  graphsRoot: string,
  id: string,
  graph: GraphDef,
  cas: Cas,
  notes: RegressionNote[],
): Promise<LoadedFixture[]> {
  const loaded: LoadedFixture[] = []
  for (const name of await readdir(fixturesRoot(graphsRoot, id)).catch(() => [] as string[])) {
    if (!isFixtureDir(name)) continue
    const node = name.replaceAll('__', '/') as NodeId
    const target = graph.nodes.find((item) => item.id === node)
    if (target === undefined) {
      notes.push({
        code: 'fixture-orphan',
        node,
        reason: `${node} 已不在 ${id}@${graph.version}，fixture 没人用了`,
      })
      continue
    }

    const dir = fixtureDir(graphsRoot, id, node)
    try {
      const fixture = await readPack(dir)
      if (fixture.node !== node) throw new Error(`pack 属于 ${fixture.node}`)
      for (const entry of fixture.entries) {
        const bytes = await readFile(join(dir, 'inbox', entry.as)).catch(() => {
          throw new Error(`inbox/${entry.as} 不在`)
        })
        const blob = await cas.put(bytes)
        if (blob.sha256 !== entry.sha256) throw new Error(`inbox/${entry.as} 哈希与登记表不符`)
      }
      const recorded = (await readFixture(join(dir, 'fixture.yaml')).catch(() => null))?.from.model
      loaded.push({
        node: target,
        pack: fixture,
        ...(recorded === undefined ? {} : { recordedModel: recorded }),
      })
    } catch (error) {
      notes.push({ code: 'fixture-bad', node, reason: (error as Error).message })
    }
  }
  return loaded
}

/** 摘掉节点间依赖：冻结包已经带了输入，重放不需要上游先成功。 */
function isolate(graph: GraphDef, nodes: readonly Node[]): GraphDef {
  return {
    ...graph,
    nodes: nodes.map((node) => ({ ...node, needs: [], parent: undefined, inputs: [] })),
  } as unknown as GraphDef
}

/**
 * 按 fixture 重放：每个 fixture 一个节点、一个新 run，冻结包直接进食。
 * 判定的是新契约能不能在旧输入上满足，不是文字相等。
 */
export async function regression(options: RegressionOptions): Promise<RegressionReport> {
  const { dataRoot, graphsRoot, ref } = options
  const parsed = parseRef(ref)
  if (typeof parsed === 'string') throw new Error(parsed)

  const version = parsed.version ?? versionsIn(graphDir(graphsRoot, parsed.id))[0]
  if (version === undefined) throw new Error(`${parsed.id} 没有版本`)
  const graph = await compileFile(graphPath(graphsRoot, parsed.id, version), graphsRoot)

  const reports: NodeReport[] = []
  const notes: RegressionNote[] = []
  const cas = new Cas(casRoot(dataRoot))
  const loaded = await plan(graphsRoot, parsed.id, graph, cas, notes)

  const covered = new Set(loaded.map((item) => item.node.id as string))
  for (const node of graph.nodes) {
    if (covered.has(node.id)) continue
    if (options.requireAll === true) {
      reports.push({ node: node.id, verdict: 'fail', reason: '没有 fixture（--require-all）' })
    } else {
      notes.push({ code: 'fixture-missing', node: node.id, reason: '没有 fixture，跳过' })
    }
  }

  const runId = newRunId()
  const runGraph = isolate(
    graph,
    loaded.map((item) => item.node),
  )
  // 先解析模型：连接不对就在建 run 目录之前炸掉。
  const models = resolveModels(runGraph, options.table ?? new Map(), options.override)
  // 模型改了不算错：回归本来就该跑当前绑定，只留一条提示说明 fixture 是旧模型录的。
  for (const item of loaded) {
    const used = models.get(item.node.id)
    if (item.recordedModel !== undefined && used !== undefined && item.recordedModel !== used) {
      notes.push({
        code: 'fixture-model-drift',
        node: item.node.id,
        reason: `fixture 录自 ${item.recordedModel}，这次跑 ${used}`,
      })
    }
  }
  await mkdir(runDir(dataRoot, runId), { recursive: true })
  const pool = new SessionPool(
    options.jobs !== undefined && Number.isInteger(options.jobs) && options.jobs > 0
      ? options.jobs
      : 2,
  )

  let scheduler: Scheduler | null = null
  const runtime = createSpawnRuntime({
    dataRoot,
    runId,
    pool,
    launch: (node, request) => {
      if (scheduler === null) throw new Error('调度器还没建好')
      return scheduler.launchSpawned(node, request)
    },
  })

  const packs = new Map<NodeId, ContextPack>(loaded.map((item) => [item.node.id, item.pack]))

  scheduler = new Scheduler({
    dataRoot,
    runId,
    graph: runGraph,
    graphSha: pinOf(graph),
    runtime,
    executor: options.executor(runGraph),
    frozen: (id) => packs.get(id),
    models,
    skills: (node) => resolveSkills(dataRoot, node.skills ?? []),
    ...(options.tools === undefined ? {} : { tools: toolHostFor(options.tools, HOST_TOOLS) }),
    ...(options.pluginSetSha === undefined ? {} : { pluginSetSha: options.pluginSetSha }),
  })

  const gate = setInterval(() => {
    for (const id of scheduler?.approvals() ?? []) void scheduler?.approve(id)
  }, 100)
  try {
    await scheduler.start()
  } finally {
    clearInterval(gate)
  }

  for (const item of loaded) {
    reports.push(await judge(scheduler, dataRoot, runId, item.node, graph, graphsRoot, parsed.id))
  }
  reports.sort((a, b) => a.node.localeCompare(b.node))
  notes.sort((a, b) => a.node.localeCompare(b.node))
  return {
    id: parsed.id,
    version,
    runId,
    nodes: reports,
    notes,
    ok: reports.every((item) => item.verdict === 'pass'),
  }
}

async function judge(
  scheduler: Scheduler,
  dataRoot: string,
  runId: RunId,
  node: Node,
  graph: GraphDef,
  graphsRoot: string,
  id: string,
): Promise<NodeReport> {
  const state = scheduler.state(node.id)
  if (state !== 'succeeded') {
    const log = scheduler.logs(node.id).slice(-1)[0]
    return {
      node: node.id,
      verdict: 'fail',
      reason: `节点 ${state ?? '未知'}${log === undefined ? '' : `：${log}`}`,
    }
  }

  const dir = fixtureDir(graphsRoot, id, node.id)
  const recorded = await readFixture(join(dir, 'fixture.yaml')).catch(() => null)
  const out = outDir(dataRoot, runId, node.id)
  const summary = await readFile(join(out, 'summary.md'), 'utf8').catch(() => '')
  for (const keyword of recorded?.must_contain ?? []) {
    if (!summary.includes(keyword)) {
      return { node: node.id, verdict: 'fail', reason: `summary 里没有 ${JSON.stringify(keyword)}` }
    }
  }

  // 判的是新契约：声明过的产物在不在、有没有多写。旧清单只作记录，
  // 故意改过的 maxBytes / 新增产物不该被算成漂移。
  let extra: readonly string[]
  try {
    extra = (await commitOutputs({ dataRoot, runId, node })).extra
  } catch (error) {
    return { node: node.id, verdict: 'fail', reason: (error as Error).message }
  }
  if (extra.length > 0) {
    return { node: node.id, verdict: 'drift', reason: `多出未声明文件：${extra.join('、')}` }
  }

  const usage = scheduler.usage(node.id)
  const budget = { ...graph.budget, ...node.budget }
  if (usage !== undefined && usage.inputTokens + usage.outputTokens > budget.tokens) {
    return { node: node.id, verdict: 'drift', reason: 'token 超预算' }
  }
  return { node: node.id, verdict: 'pass', reason: '' }
}
