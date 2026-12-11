#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createInterface, type Interface } from 'node:readline/promises'
import { Command } from 'commander'
import { stringify } from 'yaml'
import {
  graphId,
  MAX_NODES,
  MAX_SESSIONS_PER_RUN,
  newRunId,
  type GraphDef,
  type NodeId,
  type RunId,
} from '@wh/contracts'
import { AcpExecutor } from '@wh/executor-acp'
import {
  asArray,
  asRecord,
  compileFile,
  diffGraphs,
  formatDiff,
  formatReport,
  graphPath,
  graphDir,
  GraphInvalidError,
  lintDir,
  lintFile,
  loadGraph,
  makeLocator,
  parseExtends,
  parseRef,
  pathText,
  pinOf,
  renderJson,
  renderMarkdown,
  resolveExtends,
  versionsIn,
} from '@wh/graph'
import { assertSupported, detect, resolveHome, seedGraphs, type Feature } from '@wh/platform'
import { isQueueState, newEntryId, Queue, QUEUE_STATES } from '@wh/queue'
import {
  boardPath,
  Cas,
  casRoot,
  createSpawnRuntime,
  nodeDir,
  readBoard,
  replayFromBoard,
  Scheduler,
  SessionPool,
  type BoardEvent,
} from '@wh/runs'
import { boot } from './app.ts'
import { connectionTable, resolveModels } from './connections.ts'
import { doctor } from './doctor.ts'
import { checkFixtures, recordFixtures } from './fixtures.ts'
import { regression } from './regression.ts'

const program = new Command('harness').description('上下文包工作流执行器').version('0.0.0')

/** 本平台真要用到的沙箱能力；矩阵里没有的当场报错。 */
const sandboxFeatures = (): Feature[] =>
  process.platform === 'win32' ? ['sandbox.job', 'sandbox.acl', 'sandbox.pwsh'] : ['sandbox.bash']

program.hook('preAction', async (_program, action) => {
  const info = detect(process.platform, process.arch)
  const name = action.name()
  // doctor 自己会报告平台问题，不让它被这句拦在半路。
  if (name === 'doctor') return
  const features: Feature[] = ['cli', ...sandboxFeatures()]
  if (name === 'run' || name === 'resume') features.push('executor.opencode-acp')
  assertSupported(info, features)
  const home = resolveHome()
  await seedGraphs(home, (line) => console.log(line))
})

program
  .command('doctor')
  .description('只读自检：平台、运行时、锁定依赖')
  .action(async () => {
    const result = await doctor()
    for (const line of result.lines) console.log(line)
    if (!result.ok) {
      for (const problem of result.problems) console.error(`✗ ${problem}`)
      process.exitCode = 1
    }
  })

program
  .command('boot')
  .description('起一棵空插件树并立即退出（装配冒烟）')
  .option('--profile <file>', 'profile JSON 路径')
  .action(async (opts: { profile?: string }) => {
    const profile = opts.profile ? JSON.parse(await readFile(opts.profile, 'utf8')) : undefined
    const kernel = await boot(profile === undefined ? {} : { profile })
    console.log(`已装载 profile=${kernel.profile.name} platform=${kernel.info.key}`)
    await kernel.dispose()
  })

const graph = program.command('graph').description('图定义：脚手架与静态检查')

graph
  .command('new <id>')
  .description('在 <data>/graphs/<id>/v1.yaml 生成一张空图')
  .option('--force', '已存在时覆盖')
  .action(async (id: string, opts: { force?: boolean }) => {
    const dir = join(resolveHome().graphs, id)
    const file = join(dir, 'v1.yaml')
    if (existsSync(file) && opts.force !== true) {
      console.error(`已存在：${file}（加 --force 覆盖）`)
      process.exitCode = 1
      return
    }
    await mkdir(dir, { recursive: true })
    await writeFile(file, template(id), 'utf8')
    console.log(`已生成 ${file}`)
    console.log('接着做：补齐每个节点的 contract 四段，然后跑 `harness graph lint`。')
  })

graph
  .command('show <ref>')
  .description('打印合并后的图，每段标明来自哪个文件的哪一行')
  .option('--json', '输出 JSON（含来源表）')
  .action((rawRef: string, opts: { json?: boolean }) =>
    guard(async () => {
      const root = resolveHome().graphs
      const file = graphFile(rawRef)
      const text = await readFile(file, 'utf8')
      const loaded = loadGraph(text, file)
      const raw = asRecord(loaded.raw)
      if (raw === undefined) throw new Error(`${file}: 顶层不是映射`)

      const problems: string[] = []
      const resolved = resolveExtends(raw, file, root, (code, path, message) =>
        problems.push(`${pathText(path)}: ${message}（${code}）`),
      )

      const locators = new Map([[file, makeLocator(loaded.doc, loaded.lineCounter)]])
      for (const [path, doc] of resolved.docs) {
        locators.set(path, makeLocator(doc.doc, doc.lineCounter))
      }
      const at = (origin: { file: string; path: readonly (string | number)[] }): string => {
        const pos = locators.get(origin.file)?.(origin.path) ?? { line: 1, column: 1 }
        return `${origin.file}:${pos.line}:${pos.column}`
      }

      if (opts.json === true) {
        const origins: Record<string, string> = {}
        for (const [path, origin] of resolved.origins) origins[path] = at(origin)
        console.log(JSON.stringify({ file, raw: resolved.raw, origins, problems }, null, 2))
        return
      }

      const id = String(resolved.raw['id'] ?? '?')
      const version = String(resolved.raw['version'] ?? '?')
      console.log(`${id}@${version}  ${file}`)

      for (const [node, index] of asArray(resolved.raw['nodes']).map(
        (node, index) => [node, index] as const,
      )) {
        const record = asRecord(node)
        if (record === undefined) continue
        const origin = resolved.origins.get(pathText(['nodes', index]))
        console.log(
          `  ${String(record['id'] ?? `#${index}`)}  ${origin === undefined ? '?' : at(origin)}`,
        )
      }

      console.log('')
      process.stdout.write(stringify(resolved.raw))

      if (problems.length > 0) {
        console.log('\n问题：')
        for (const problem of problems) console.log(`  ${problem}`)
        process.exitCode = 1
      }
    })(),
  )

graph
  .command('diff <a> <b>')
  .description('三层比对两版图（图级/节点/节点内），有差异退出码 1')
  .option('--json', '输出 JSON，迁移对账吃这个')
  .action((a: string, b: string, opts: { json?: boolean }) =>
    guard(async () => {
      const root = resolveHome().graphs
      const left = await compileChecked(graphFile(a), root)
      const right = await compileChecked(graphFile(b), root)
      const items = diffGraphs(left, right)

      if (opts.json === true) {
        console.log(
          JSON.stringify(
            {
              a: { id: left.id, version: left.version },
              b: { id: right.id, version: right.version },
              items,
            },
            null,
            2,
          ),
        )
      } else {
        console.log(`${left.id}@${left.version} → ${right.id}@${right.version}`)
        console.log(formatDiff(items))
      }
      if (items.length > 0) process.exitCode = 1
    })(),
  )

graph
  .command('next <ref>')
  .description('写下一版骨架（extends 带 pin）与迁移存根')
  .option('--repin', '只重算最新版里那条 extends pin')
  .option('--force', '下一版文件已存在时覆盖')
  .action((rawRef: string, opts: { repin?: boolean; force?: boolean }) =>
    guard(async () => {
      const root = resolveHome().graphs
      const ref = parseRef(rawRef)
      if (typeof ref === 'string') throw new Error(ref)

      const dir = graphDir(root, ref.id)
      const versions = versionsIn(dir)
      const current = ref.version ?? versions[0]
      if (current === undefined) {
        throw new Error(`图 ${ref.id} 还没有任何版本：${dir}`)
      }
      const file = graphPath(root, ref.id, current)
      const text = await readFile(file, 'utf8')
      const graph = loadGraph(text, file).raw as Record<string, unknown>

      if (opts.repin === true) {
        const extendsText = graph['extends']
        const parsed =
          typeof extendsText === 'string' ? parseExtends(extendsText) : '文件里没有 extends'
        if (typeof parsed === 'string') throw new Error(`${file}: ${parsed}`)
        const parentFile = graphPath(root, parsed.id, parsed.version)
        const sha = pinOf(await compileChecked(parentFile, root))
        if (sha === parsed.sha) {
          console.log(`${file} 的 pin 本来就是对的（${sha}），没改`)
          return
        }
        await writeFile(
          file,
          text.replace(/^extends:.*$/m, `extends: ${parsed.id}@${parsed.version}#${sha}`),
          'utf8',
        )
        console.log(`${file}: pin ${parsed.sha} → ${sha}`)
        return
      }

      const child = current + 1
      const target = join(dir, `v${child}.yaml`)
      if (existsSync(target) && opts.force !== true) {
        throw new Error(`已存在：${target}（加 --force 覆盖）`)
      }
      const sha = pinOf(await compileChecked(file, root))
      const skeleton = stringify({
        id: graph['id'] ?? ref.id,
        version: child,
        extends: `${ref.id}@${current}#${sha}`,
        schemaVersion: 1,
        title: graph['title'] ?? '',
        nodes: [],
      })
      await writeFile(target, skeleton, 'utf8')
      const migration = join(dir, `v${child}.migration.yaml`)
      await writeFile(migration, stringify({ from: current, to: child, changes: [] }), 'utf8')
      console.log(`已生成 ${target}`)
      console.log(`已生成 ${migration}`)
      console.log(
        `接着做：改 v${child}.yaml，再把改动逐条写进 v${child}.migration.yaml，最后跑 \`harness graph lint\`。`,
      )
    })(),
  )

graph
  .command('lint [paths...]')
  .description('静态检查图：契约、包限额、输入边、深度与规模')
  .option('--json', '输出 JSON，便于 CI 消费')
  .action((paths: string[], opts: { json?: boolean }) =>
    guard(async () => {
      const targets = paths.length > 0 ? paths : [resolveHome().graphs]
      const all = []
      let ok = true

      for (const target of targets) {
        const isFile = /\.ya?ml$/.test(target)
        if (existsSync(target) && isFile) {
          const result = await lintFile(target, dirname(dirname(resolve(target))))
          all.push({ file: target, findings: result.findings })
          if (!result.ok) ok = false
        } else if (existsSync(target)) {
          const result = await lintDir(target)
          all.push({ file: target, report: result.report })
          if (!result.ok) ok = false
        } else {
          const file = graphFile(target)
          const result = await lintFile(file, resolveHome().graphs)
          all.push({ file, findings: result.findings })
          if (!result.ok) ok = false
        }
      }

      if (opts.json === true) {
        console.log(JSON.stringify({ ok, results: all }, null, 2))
      } else {
        for (const entry of all) {
          console.log('report' in entry ? entry.report : formatReport(entry.file, entry.findings))
        }
      }

      if (!ok) process.exitCode = 1
    })(),
  )

graph
  .command('schema')
  .description('打印 DSL v1 字段表（markdown；--json 给机器）')
  .option('--json', '输出 JSON')
  .action((opts: { json?: boolean }) => {
    process.stdout.write(opts.json === true ? renderJson() : renderMarkdown())
  })

graph
  .command('check <ref>')
  .description('确认一张图可编译（lint 无 error），打印节点清单')
  .action(async (raw: string) => {
    try {
      const definition = await compileChecked(graphFile(raw), resolveHome().graphs)
      console.log(
        `${definition.id}@${definition.version} 可编译，${definition.nodes.length} 个节点`,
      )
      for (const node of definition.nodes) {
        console.log(
          `  ${node.id}  ${node.kind}${node.parent === undefined ? '' : `  ← ${node.parent}`}`,
        )
      }
    } catch (error) {
      console.error((error as Error).message)
      process.exitCode = 1
    }
  })

const fixtures = program.command('fixtures').description('回归 fixture：从真跑录制、离线核对')

fixtures
  .command('record <runId>')
  .description('从一场跑完的 run 里把节点输入与摘要冻成 fixture（只收静态节点）')
  .option(
    '--node <id>',
    '要录的节点，可重复',
    (value: string, prev: string[]) => [...prev, value],
    [],
  )
  .option(
    '--must-contain <text>',
    'summary 必须包含的关键词，可重复',
    (value: string, prev: string[]) => [...prev, value],
    [],
  )
  .option('--force', '已有 fixture 也覆盖')
  .option('--data <dir>', '数据根目录')
  .action(
    (
      runId: string,
      opts: { node: string[]; mustContain: string[]; force?: boolean; data?: string },
    ) =>
      guard(async () => {
        const results = await recordFixtures({
          dataRoot: dataRootOf(opts.data),
          graphsRoot: resolveHome().graphs,
          runId: runId as RunId,
          nodes: opts.node as NodeId[],
          ...(opts.mustContain === undefined || opts.mustContain.length === 0
            ? {}
            : { mustContain: opts.mustContain }),
          ...(opts.force === true ? { force: true } : {}),
        })
        for (const result of results) {
          console.log(
            `录下 ${result.node} → ${result.dir}（${result.files} 个输入 / ${result.bytes} 字节）`,
          )
        }
      })(),
  )

fixtures
  .command('check [refs...]')
  .description('离线核对 fixture：字节哈希、节点存活、输入边；有 error 退出码 1')
  .option('--json', '输出 JSON')
  .action((refs: string[], opts: { json?: boolean }) =>
    guard(async () => {
      const { checked, findings } = await checkFixtures(resolveHome().graphs, refs)
      if (opts.json === true) {
        console.log(JSON.stringify({ checked, findings }, null, 2))
      } else {
        for (const finding of findings) {
          console.log(
            `${finding.file}  ${finding.level === 'error' ? '错误' : '警告'}  ${finding.message}  (${finding.code})`,
          )
        }
        console.log(`${checked} 份 fixture，${findings.length} 处问题`)
      }
      if (findings.some((finding) => finding.level === 'error')) process.exitCode = 1
    })(),
  )

program
  .command('regression <ref>')
  .description('按 fixture 重放某版图（每个 fixture 一个节点、一个新 run），按产物契约判定')
  .option('--data <dir>', '数据根目录')
  .option('--model <provider/model>', '压过图里的模型绑定，临时全图改；缺省读 WH_MODEL')
  .option('--connections <file>', '连接表（名字 → baseURL/models）；缺省读 WH_CONNECTIONS')
  .option('--provider <file>', '单条目糖：一个 provider JSON 当一条连接，名字取文件里的 name')
  .option('--jobs <n>', '回归自己的池宽，默认 2', (value: string) => Number(value))
  .option('--require-all', '图上每个静态节点都必须有 fixture，缺了算失败')
  .option('--json', '输出 JSON')
  .action(
    (
      ref: string,
      opts: {
        model?: string
        connections?: string
        provider?: string
        jobs?: number
        requireAll?: boolean
        data?: string
        json?: boolean
      },
    ) =>
      guard(async () => {
        const dataRoot = dataRootOf(opts.data)
        const root = resolveHome().graphs
        const model = opts.model ?? process.env['WH_MODEL']
        const table = await connectionTable({
          connections: opts.connections ?? process.env['WH_CONNECTIONS'],
          provider: opts.provider,
        })

        const report = await regression({
          dataRoot,
          graphsRoot: root,
          ref,
          ...(model === undefined || model === '' ? {} : { override: model }),
          table,
          ...(opts.jobs === undefined ? {} : { jobs: opts.jobs }),
          ...(opts.requireAll === true ? { requireAll: true } : {}),
          executor: () =>
            new AcpExecutor({
              model: model === undefined || model === '' ? 'unused/unused' : model,
              root: process.cwd(),
              ...(table.size === 0 ? {} : { providers: table }),
            }),
        })

        if (opts.json === true) {
          console.log(JSON.stringify(report, null, 2))
        } else {
          for (const note of report.notes) {
            console.log(`  ${note.node.padEnd(32)} 提示  ${note.reason}  (${note.code})`)
          }
          for (const item of report.nodes) {
            console.log(
              `  ${item.node.padEnd(32)} ${item.verdict}${item.reason === '' ? '' : `  ${item.reason}`}`,
            )
          }
          if (report.nodes.length === 0) console.log('  没有可跑的 fixture')
          console.log(
            `${report.ok ? '✓' : '✗'} regression ${report.id}@${report.version}  run ${report.runId}`,
          )
        }
        if (!report.ok) process.exitCode = 1
      })(),
  )

/** 包装 action，异常统一落成退出码 1，不吐栈。 */
const guard = (fn: () => Promise<void>) => async (): Promise<void> => {
  try {
    await fn()
  } catch (error) {
    console.error((error as Error).message)
    process.exitCode = 1
  }
}

/**
 * `graphFile` 接受文件路径、`<id>`、`<id>@<N>`。
 * 不给版本取最高版，并把解析结果说出来 —— 不静默跑别的版本。
 */
const graphFile = (raw: string): string => {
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
const dataRootOf = (raw: string | undefined): string =>
  raw === undefined ? resolveHome().data : resolve(raw)

/** 编译失败时先把逐条 finding 打出来，别只剩一句「N 处错误」。 */
async function compileChecked(file: string, root: string) {
  try {
    return await compileFile(file, root)
  } catch (error) {
    if (error instanceof GraphInvalidError) console.error(formatReport(file, error.findings))
    throw error
  }
}

interface RunOptions {
  readonly data?: string
  readonly model?: string
  /** 连接表文件；也可用 `WH_CONNECTIONS`。 */
  readonly connections?: string
  /** 单条目糖：按 provider 文件里的 `name` 变成一条连接。 */
  readonly provider?: string
  readonly input?: readonly string[]
  readonly yes?: boolean
  readonly json?: boolean
}

interface RunContext {
  readonly dataRoot: string
  readonly runId: RunId
  readonly graph: GraphDef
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
    console.error(`! 图上没声明入参 ${extra}，已忽略`)
  }
}

/** 盯闸门：默认在 TTY 上问一句，非 TTY 或 --yes 直接放行。 */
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

async function runGraph(file: string | null, opts: RunOptions, resume?: RunContext): Promise<void> {
  const graph = resume?.graph ?? (await compileFile(file ?? graphFile(''), resolveHome().graphs))
  const dataRoot = dataRootOf(opts.data)
  // resume 追加到原 run：board、节点目录、产物都留在同一处，回放才对得上账。
  const runId = resume?.runId ?? newRunId()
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
  })

  console.log(`run ${runId}  ${graph.id}@${graph.version}  data=${dataRoot}`)
  const gates = watchGates(scheduler, opts.yes === true)
  try {
    await scheduler.start()
  } finally {
    gates.stop()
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
  if (bad) process.exitCode = 1
}

program
  .command('run <graph>')
  .description('跑一张图（文件路径、graphs/<id> 或 <id>@<N>；不给版本取最高版）')
  .option('--data <dir>', '数据根目录')
  .option('--model <provider/model>', '压过图里的模型绑定，临时全图改；缺省读 WH_MODEL')
  .option('--connections <file>', '连接表（名字 → baseURL/models）；缺省读 WH_CONNECTIONS')
  .option('--provider <file>', '单条目糖：一个 provider JSON 当一条连接，名字取文件里的 name')
  .option(
    '--input <name=path>',
    '图入参，可重复',
    (value: string, prev: string[]) => [...prev, value],
    [],
  )
  .option('--yes', '人工闸门一律自动放行')
  .option('--json', '收尾时输出 JSON')
  .action((graph: string, opts: RunOptions) => guard(() => runGraph(graphFile(graph), opts))())

program
  .command('resume <runId>')
  .description('按旧 run 的 spawn 日志重放一张图（入参需重新给）')
  .option('--data <dir>', '数据根目录')
  .option('--model <provider/model>', '压过图里的模型绑定，临时全图改；缺省读 WH_MODEL')
  .option('--connections <file>', '连接表（名字 → baseURL/models）；缺省读 WH_CONNECTIONS')
  .option('--provider <file>', '单条目糖：一个 provider JSON 当一条连接，名字取文件里的 name')
  .option(
    '--input <name=path>',
    '图入参，可重复',
    (value: string, prev: string[]) => [...prev, value],
    [],
  )
  .option('--yes', '人工闸门一律自动放行')
  .option('--json', '收尾时输出 JSON')
  .action((raw: string, opts: RunOptions) =>
    guard(async () => {
      const dataRoot = dataRootOf(opts.data)
      const old = raw as RunId
      const lines = await readBoard(dataRoot, old)
      if (lines.length === 0) throw new Error(`run 不存在：${raw}`)
      const start = lines.find((line) => line.event.kind === 'run-start')
      if (start === undefined) throw new Error(`board 里没有 run-start：${raw}`)
      const ref = start.event.kind === 'run-start' ? start.event.graph : undefined
      if (ref === undefined) throw new Error('取不到图引用')
      const file = graphPath(resolveHome().graphs, ref.id, ref.version)
      if (!existsSync(file)) throw new Error(`图文件不在：${file}`)
      await runGraph(null, opts, {
        dataRoot,
        runId: old,
        graph: await compileFile(file, resolveHome().graphs),
      })
    })(),
  )

program
  .command('board <runId>')
  .description('按行打印 board')
  .option('--data <dir>', '数据根目录')
  .option('--json', '原样输出 JSONL')
  .action((raw: string, opts: { data?: string; json?: boolean }) =>
    guard(async () => {
      const dataRoot = dataRootOf(opts.data)
      const lines = await readBoard(dataRoot, raw as RunId)
      if (opts.json === true) {
        for (const line of lines) console.log(JSON.stringify(line))
        return
      }
      for (const line of lines) {
        const at = new Date(line.at).toISOString().slice(11, 19)
        const event = line.event
        // 子节点 id 是 `<spawner>/<name>-<n>`，按层级缩进就自动挂到开它的那次 spawn 下面。
        const raw = event as { node?: string; spawner?: string }
        const anchor = raw.node ?? raw.spawner ?? ''
        const indent = '  '.repeat(anchor === '' ? 0 : anchor.split('/').length - 1)
        const branch = event.kind === 'node-requested' ? '└ ' : ''
        console.log(
          `${String(line.seq).padStart(4)} ${at} ${indent}${branch}${describeEvent(event)}`,
        )
      }
    })(),
  )

program
  .command('trace <runId> <node>')
  .description('看一个节点：状态事件、brief、日志')
  .option('--data <dir>', '数据根目录')
  .option('--show <what>', '附加内容：pack')
  .action((raw: string, rawNode: string, opts: { data?: string; show?: string }) =>
    guard(async () => {
      const dataRoot = dataRootOf(opts.data)
      const node = rawNode as NodeId
      const lines = await readBoard(dataRoot, raw as RunId)
      for (const line of lines) {
        if (!('node' in line.event) || line.event.node !== node) continue
        const at = new Date(line.at).toISOString().slice(11, 19)
        console.log(`${at} ${describeEvent(line.event)}`)
      }
      const dir = nodeDir(dataRoot, raw as RunId, node)
      const brief = await readFile(join(dir, 'brief.md'), 'utf8').catch(() => '')
      if (brief !== '') console.log(`\n--- brief.md ---\n${brief}`)
      if (opts.show === 'pack') {
        const pack = await readFile(join(dir, 'pack.json'), 'utf8').catch(() => '')
        console.log(`\n--- pack.json ---\n${pack === '' ? '（无）' : pack}`)
      }
      const log = await readFile(join(dir, 'acp.log'), 'utf8').catch(() => '')
      if (log !== '')
        console.log(`\n--- acp.log（末尾）---\n${log.split('\n').slice(-200).join('\n')}`)
    })(),
  )

const queue = program.command('queue').description('持久队列：入队与查看')

/** `name=value`，只按第一个 `=` 切。 */
const pairs = (value: string, prev: string[]): string[] => [...prev, value]

function parseInputs(raw: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const item of raw) {
    const at = item.indexOf('=')
    if (at <= 0) throw new Error(`--input 要写成 name=value：${item}`)
    out[item.slice(0, at)] = item.slice(at + 1)
  }
  return out
}

queue
  .command('add <graph>')
  .description('手工入队，图引用必须带版本 `<id>@<N>`')
  .option('--data <dir>', '数据根目录')
  .option('--slot <text>', '槽说明，仅记录')
  .option('--input <name=value>', '文本入参，可重复', pairs, [])
  .option('--dedupe <key>', '去重键；缺省每次都是新键')
  .action(
    (rawRef: string, opts: { data?: string; slot?: string; input?: string[]; dedupe?: string }) =>
      guard(async () => {
        const ref = parseRef(rawRef)
        if (typeof ref === 'string') throw new Error(ref)
        if (ref.version === undefined) throw new Error('queue add 要写版本：`<id>@<N>`')
        const file = graphPath(resolveHome().graphs, ref.id, ref.version)
        if (!existsSync(file)) throw new Error(`图文件不在：${file}`)

        const inputs = parseInputs(opts.input ?? [])
        const store = new Queue(dataRootOf(opts.data))
        const result = await store.enqueue({
          graph: { id: graphId(ref.id), version: ref.version },
          source: 'manual',
          dedupeKey: opts.dedupe?.trim() || `manual#${ref.id}@${ref.version}#${newEntryId()}`,
          ...(opts.slot === undefined ? {} : { slot: opts.slot }),
          inputs,
        })
        if (result.duplicate) {
          console.log(`已在队列（${result.state ?? '未知状态'}）：${result.id}`)
          return
        }
        console.log(`已入队 ${result.id}  ${ref.id}@${ref.version}`)
      })(),
  )

queue
  .command('list [state]')
  .description('列出条目；可按 pending/claimed/running/done/dead 过滤')
  .option('--data <dir>', '数据根目录')
  .option('--json', '原始 JSON')
  .action((rawState: string | undefined, opts: { data?: string; json?: boolean }) =>
    guard(async () => {
      if (rawState !== undefined && !isQueueState(rawState)) {
        throw new Error(`状态只能是 ${QUEUE_STATES.join('/')}：${rawState}`)
      }
      const { entries, broken } = await new Queue(dataRootOf(opts.data)).list(rawState)
      if (opts.json === true) {
        for (const entry of entries) console.log(JSON.stringify(entry))
        return
      }
      for (const entry of entries) {
        const at = new Date(entry.enqueuedAt).toISOString().replace('T', ' ').slice(0, 19)
        const slot = entry.slot === undefined ? '' : `  ${entry.slot}`
        console.log(
          `${entry.id}  ${at}  ${entry.graph.id}@${entry.graph.version}  ${entry.source}${slot}`,
        )
      }
      if (entries.length === 0) console.log('（空）')
      for (const id of broken) console.log(`坏条目：${id}`)
    })(),
  )

queue
  .command('show <id>')
  .description('看一个条目：状态、来源、事件')
  .option('--data <dir>', '数据根目录')
  .option('--json', '原始 JSON')
  .action((id: string, opts: { data?: string; json?: boolean }) =>
    guard(async () => {
      const file = await new Queue(dataRootOf(opts.data)).get(id)
      if (opts.json === true) {
        console.log(JSON.stringify(file))
        return
      }
      const entry = file.entry
      console.log(`id: ${entry.id}`)
      console.log(`状态: ${file.state}`)
      console.log(`图: ${entry.graph.id}@${entry.graph.version}`)
      console.log(`来源: ${entry.source}${entry.slot === undefined ? '' : `  ${entry.slot}`}`)
      console.log(`去重键: ${entry.dedupeKey}`)
      console.log(`入队: ${new Date(entry.enqueuedAt).toISOString()}`)
      for (const [name, value] of Object.entries(entry.inputs)) {
        console.log(`入参 ${name}: ${value}`)
      }
      console.log('事件:')
      for (const event of file.events) {
        const at = new Date(event.at).toISOString().slice(11, 19)
        const extra = [event.reason, event.runId].filter((x) => x !== undefined).join('  ')
        console.log(`  ${at} ${event.kind}${extra === '' ? '' : `  ${extra}`}`)
      }
    })(),
  )

function describeEvent(event: BoardEvent): string {
  const raw = event as unknown as Record<string, unknown>
  const node = typeof raw['node'] === 'string' ? `${raw['node']} ` : ''
  const rest = Object.entries(raw)
    .filter(([key]) => key !== 'kind' && key !== 'node' && key !== 'outputs')
    .map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`)
    .join(' ')
  return `${event.kind} ${node}${rest}`.trim()
}

function template(id: string): string {
  return `id: ${id}
version: 1
schemaVersion: 1
title: 待补标题
# 默认模型：<连接名>/<模型>，连接表在 --connections 或 WH_CONNECTIONS 里
defaultModel: deep/some-model
trigger:
  kind: manual
concurrency:
  maxConcurrentSessions: 2
  sharedLevel: serial
onFailure: abort
budget:
  tokens: 200000
  wallMs: 900000
  diskBytes: 20971520
nodes:
  - id: first
    kind: agent
    executor: opencode-acp
    contract:
      objective: 待补：这个节点只干这一件事
      format: 待补：产出格式，必须落到 out/summary.md
      boundaries:
        - 只读 inbox
    inputs: []
    outputs:
      - path: summary.md
        mediaType: text/markdown
        maxBytes: 8192
`
}

await program.parseAsync(process.argv)
