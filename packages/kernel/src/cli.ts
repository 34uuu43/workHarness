#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { Command } from 'commander'
import { stringify } from 'yaml'
import { graphId, pluginSetSha, type NodeId, type RunId } from '@wh/contracts'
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
import type { ExtensionKind } from '@wh/extensions'
import { install, list, remove, setEnabled, shortSha, sourceText } from '@wh/extensions'
import { nodeDir, readBoard, Cas, casRoot, type BoardEvent } from '@wh/runs'
import { boot } from './app.ts'
import { connectionTable } from './connections.ts'
import { daemon, type DaemonOptions } from './daemon.ts'
import { doctor } from './doctor.ts'
import { compileChecked, dataRootOf, graphFile, runGraph, type RunOptions } from './execute.ts'
import { checkFixtures, recordFixtures } from './fixtures.ts'
import { regression } from './regression.ts'
import { snapshotInputs, type InputValue } from './snapshot.ts'
import { DEFAULT_HOOK_PORT } from './triggers.ts'

const program = new Command('harness').description('上下文包工作流执行器').version('0.0.0')

/** 本平台真要用到的沙箱能力；矩阵里没有的当场报错。 */
const sandboxFeatures = (): Feature[] =>
  process.platform === 'win32' ? ['sandbox.job', 'sandbox.acl', 'sandbox.pwsh'] : ['sandbox.bash']

/** 起执行面的命令：真跑节点，必须过平台闸门。其余命令只断言 CLI 面（暂缓平台也能只读 / 离线）。 */
const EXECUTING_COMMANDS: ReadonlySet<string> = new Set(['run', 'resume', 'daemon', 'regression'])

program.hook('preAction', async (_program, action) => {
  const info = detect(process.platform, process.arch)
  const name = action.name()
  // doctor 自己会报告平台问题，不让它被这句拦在半路。
  if (name === 'doctor') return
  assertSupported(
    info,
    EXECUTING_COMMANDS.has(name) ? ['cli', ...sandboxFeatures(), 'executor.opencode-acp'] : ['cli'],
  )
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

        const kernel = await boot({ dataRoot })
        let report: Awaited<ReturnType<typeof regression>>
        try {
          report = await regression({
            dataRoot,
            graphsRoot: root,
            ref,
            tools: kernel.ctx.tools,
            pluginSetSha: pluginSetSha(kernel.host.pins()),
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
        } finally {
          await kernel.dispose()
        }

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
    const code = (error as { code?: string }).code
    console.error(
      code === undefined ? (error as Error).message : `${code}：${(error as Error).message}`,
    )
    process.exitCode = 1
  }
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
  .action((graph: string, opts: RunOptions) =>
    guard(async () => {
      const kernel = await boot({ dataRoot: dataRootOf(opts.data) })
      try {
        const outcome = await runGraph(graphFile(graph), {
          ...opts,
          tools: kernel.ctx.tools,
          pluginSetSha: pluginSetSha(kernel.host.pins()),
        })
        if (!outcome.ok) process.exitCode = 1
      } finally {
        await kernel.dispose()
      }
    })(),
  )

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
      const kernel = await boot({ dataRoot })
      try {
        const outcome = await runGraph(
          null,
          {
            ...opts,
            tools: kernel.ctx.tools,
            pluginSetSha: pluginSetSha(kernel.host.pins()),
          },
          {
            dataRoot,
            runId: old,
            graph: await compileFile(file, resolveHome().graphs),
          },
        )
        if (!outcome.ok) process.exitCode = 1
      } finally {
        await kernel.dispose()
      }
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

/**
 * `name=value`，只按第一个 `=` 切。
 * `--input` 是文本，`--input-file` 是文件；同名时文件压过文本。
 */
function parseInputs(
  text: readonly string[],
  files: readonly string[],
): Record<string, InputValue> {
  const out: Record<string, InputValue> = {}
  const split = (item: string): [string, string] => {
    const at = item.indexOf('=')
    if (at <= 0) throw new Error(`入参要写成 name=value：${item}`)
    return [item.slice(0, at), item.slice(at + 1)]
  }
  for (const item of text) {
    const [name, value] = split(item)
    out[name] = { text: value, from: 'text' }
  }
  for (const item of files) {
    const [name, value] = split(item)
    out[name] = { path: value, from: 'path' }
  }
  return out
}

queue
  .command('add <graph>')
  .description('手工入队，图引用必须带版本 `<id>@<N>`')
  .option('--data <dir>', '数据根目录')
  .option('--slot <text>', '槽说明，仅记录')
  .option('--input <name=value>', '文本入参，可重复', pairs, [])
  .option('--input-file <name=path>', '文件入参，拷进 CAS，可重复', pairs, [])
  .option('--dedupe <key>', '去重键；缺省每次都是新键')
  .action(
    (
      rawRef: string,
      opts: {
        data?: string
        slot?: string
        input?: string[]
        inputFile?: string[]
        dedupe?: string
      },
    ) =>
      guard(async () => {
        const ref = parseRef(rawRef)
        if (typeof ref === 'string') throw new Error(ref)
        if (ref.version === undefined) throw new Error('queue add 要写版本：`<id>@<N>`')
        const root = resolveHome()
        const file = graphPath(root.graphs, ref.id, ref.version)
        if (!existsSync(file)) throw new Error(`图文件不在：${file}`)

        const graph = await compileChecked(file, root.graphs)
        const dataRoot = dataRootOf(opts.data)
        const inputs = await snapshotInputs(
          graph,
          parseInputs(opts.input ?? [], opts.inputFile ?? []),
          new Cas(casRoot(dataRoot)),
        )
        const store = new Queue(dataRoot)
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
      const queue = new Queue(dataRootOf(opts.data))
      const file = await queue.get(id)
      if (opts.json === true) {
        console.log(JSON.stringify(file))
        return
      }
      const entry = file.entry
      console.log(`id: ${entry.id}`)
      console.log(`状态: ${file.state}`)
      const attempts = await queue.attempts(id)
      if (attempts > 0) console.log(`自动重试过: ${attempts} 次（queue retry 后清零）`)
      const next = await queue.retryAt(id)
      if (next !== undefined) console.log(`下次重试: ${new Date(next).toISOString()}`)
      console.log(`图: ${entry.graph.id}@${entry.graph.version}`)
      console.log(`来源: ${entry.source}${entry.slot === undefined ? '' : `  ${entry.slot}`}`)
      if (entry.skippedSlots !== undefined) console.log(`跳过槽数: ${entry.skippedSlots}`)
      console.log(`去重键: ${entry.dedupeKey}`)
      console.log(`入队: ${new Date(entry.enqueuedAt).toISOString()}`)
      for (const [name, ref] of Object.entries(entry.inputs)) {
        console.log(
          `入参 ${name}: ${ref.bytes} 字节  sha256 ${ref.sha256.slice(0, 12)}  (${ref.from})`,
        )
      }
      console.log('事件:')
      for (const event of file.events) {
        const at = new Date(event.at).toISOString().slice(11, 19)
        const extra = [event.reason, event.runId].filter((x) => x !== undefined).join('  ')
        console.log(`  ${at} ${event.kind}${extra === '' ? '' : `  ${extra}`}`)
      }
    })(),
  )

queue
  .command('retry <id>')
  .description('把死信条目拉回 pending')
  .option('--data <dir>', '数据根目录')
  .option('--reason <text>', '原因，仅记录', '手工重试')
  .action((id: string, opts: { data?: string; reason?: string }) =>
    guard(async () => {
      await new Queue(dataRootOf(opts.data)).retry(id, opts.reason)
      console.log(`已拉回 pending：${id}`)
    })(),
  )

/** 插件与 skill 的命令形状相同，只有目录与清单不同。 */
function extensionCommands(kind: ExtensionKind): void {
  const group = program
    .command(kind)
    .description(
      kind === 'plugin'
        ? '插件：安装、列表、启停、卸载（不执行插件代码）'
        : 'skill：安装、列表、启停、卸载（不执行 skill）',
    )

  group
    .command(`install <name>`)
    .description('从本地目录或 npm 精确版本安装')
    .option('--data <dir>', '数据根目录')
    .option('--path <dir>', '本地来源目录')
    .option('--npm <name@version>', 'npm 来源，必须精确版本')
    .option('--allow-drift', '内容或来源变了也重钉')
    .option('--registry <url>', 'npm registry，缺省读 WH_NPM_REGISTRY')
    .action(
      (
        name: string,
        opts: {
          data?: string
          path?: string
          npm?: string
          allowDrift?: boolean
          registry?: string
        },
      ) =>
        guard(async () => {
          const result = await install({
            dataRoot: dataRootOf(opts.data),
            kind,
            name,
            ...(opts.path === undefined ? {} : { path: opts.path }),
            ...(opts.npm === undefined ? {} : { npm: opts.npm }),
            ...(opts.allowDrift === true ? { allowDrift: true } : {}),
            ...(opts.registry === undefined ? {} : { registry: opts.registry }),
          })
          if (result.duplicate) {
            console.log(`已在安装根（同来源同哈希，未重复拷贝）：${result.name}@${result.version}`)
            return
          }
          console.log(
            `${result.repinned ? '已重钉' : '已安装'} ${kind} ${result.name}@${result.version}  ${shortSha(result.treeSha)}`,
          )
        })(),
    )

  group
    .command('list')
    .description('列出已安装项与状态（不执行代码）')
    .option('--data <dir>', '数据根目录')
    .option('--json', '原始 JSON')
    .action((opts: { data?: string; json?: boolean }) =>
      guard(async () => {
        const entries = await list(dataRootOf(opts.data), kind)
        if (opts.json === true) {
          for (const entry of entries) console.log(JSON.stringify(entry))
          return
        }
        for (const entry of entries) {
          const sha = shortSha(entry.entry.treeSha)
          console.log(
            `${entry.name}  ${entry.entry.version}  ${sha}  ${sourceText(entry.entry.source)}  ${entry.state}`,
          )
          if (entry.state === 'quarantined') {
            console.log(`  注意：隔离中，确认后跑 \`harness ${kind} enable ${entry.name} --reset\``)
          }
        }
        if (entries.length === 0) console.log('（空）')
      })(),
    )

  group
    .command('remove <name>')
    .description('先卸活体再删目录与 lock 条目；有残留就标 residue')
    .option('--data <dir>', '数据根目录')
    .action((name: string, opts: { data?: string }) =>
      guard(async () => {
        const dataRoot = dataRootOf(opts.data)
        // skill 不执行代码、没有 fiber；插件起一次内核，卸载后才有东西可断言。
        const kernel = kind === 'plugin' ? await boot({ dataRoot }) : undefined
        try {
          const result = await remove(
            dataRoot,
            kind,
            name,
            kernel === undefined ? {} : { detach: (target) => kernel.host.detach(target) },
          )
          console.log(
            result.residue
              ? `已移除 ${kind} ${result.name}@${result.version}；有残留，lock 条目改标 residue`
              : `已移除 ${kind} ${result.name}@${result.version}；目录与 lock 条目都删了`,
          )
          for (const note of result.notes) console.log(`注意：${note}`)
          console.log('在途工具调用不等；目录已删只影响下一次调用。')
        } finally {
          await kernel?.dispose()
        }
      })(),
    )

  group
    .command('enable <name>')
    .description('允许装载；隔离中的要加 --reset')
    .option('--data <dir>', '数据根目录')
    .option('--reset', '清故障计数与隔离标记')
    .action((name: string, opts: { data?: string; reset?: boolean }) =>
      guard(async () => {
        const result = await setEnabled(dataRootOf(opts.data), kind, name, true, {
          ...(opts.reset === true ? { reset: true } : {}),
        })
        console.log(`已启用 ${kind} ${result.name}${result.reset ? '（计数已清）' : ''}`)
        console.log('daemon 常驻时热加载；单独跑的命令下次启动生效。')
      })(),
    )

  group
    .command('disable <name>')
    .description('禁止装载，目录与 lock 条目保留')
    .option('--data <dir>', '数据根目录')
    .action((name: string, opts: { data?: string }) =>
      guard(async () => {
        const result = await setEnabled(dataRootOf(opts.data), kind, name, false)
        console.log(`已停用 ${kind} ${result.name}`)
        console.log('daemon 常驻时热加载；在途会话不受影响。')
      })(),
    )
}

extensionCommands('plugin')
extensionCommands('skill')

program
  .command('daemon')
  .description('无人值守：认领队列并跑（单实例；闸门自动放行）')
  .option('--data <dir>', '数据根目录')
  .option('--jobs <n>', '同时运行的条目数', '1')
  .option('--once', '先补投错过的 cron/at 再排干当前队列，然后退出')
  .option('--host <ip>', 'webhook 监听地址，缺省 127.0.0.1')
  .option('--port <n>', `webhook 端口，缺省 ${DEFAULT_HOOK_PORT}`)
  .option('--model <provider/model>', '压过图里的模型绑定，临时全图改；缺省读 WH_MODEL')
  .option('--connections <file>', '连接表（名字 → baseURL/models）；缺省读 WH_CONNECTIONS')
  .option('--provider <file>', '单条目糖：一个 provider JSON 当一条连接，名字取文件里的 name')
  .action((opts: DaemonOptions) =>
    guard(() =>
      daemon({
        ...opts,
        jobs: Number(opts.jobs ?? 1),
        ...(opts.port === undefined ? {} : { port: Number(opts.port) }),
      }),
    )(),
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
