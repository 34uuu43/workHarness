import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import {
  assertPackSize,
  normalizeAlias,
  parseModel,
  type ContextPack,
  type Node,
  type NodeId,
  type RunId,
} from '@wh/contracts'
import { compileFile, graphDir, graphPath, parseRef, versionsIn } from '@wh/graph'
import {
  Cas,
  casRoot,
  defaultAlias,
  hashOf,
  nodeDir,
  outDir,
  readBoard,
  readPack,
  type BoardLine,
} from '@wh/runs'
import { parse, stringify } from 'yaml'

/** fixture 目录名：节点 id 里的 `/` 写 `__`，和宿主产物目录同一套。 */
export const fixtureName = (node: NodeId): string => node.replaceAll('/', '__')

export function fixturesRoot(graphsRoot: string, id: string): string {
  // 图目录可能是 `_<id>` 种子目录，fixture 必须跟着图文件走。
  return join(graphDir(graphsRoot, id), 'fixtures')
}

export function fixtureDir(graphsRoot: string, id: string, node: NodeId): string {
  return join(fixturesRoot(graphsRoot, id), fixtureName(node))
}

interface FixtureInput {
  readonly as: string
  readonly sha256: string
  readonly bytes: number
  readonly origin: ContextPack['entries'][number]['origin']
}

export interface Fixture {
  readonly from: {
    readonly run: RunId
    readonly node: NodeId
    readonly version: number
    readonly graphSha?: string
    /** 录这一跑时执行器真正用的模型，只作溯源。 */
    readonly model?: string
  }
  readonly inputs: readonly FixtureInput[]
  readonly outputs: readonly { path: string; mediaType: string; bytes: number; sha256: string }[]
  readonly must_contain?: readonly string[]
}

export interface FixtureFinding {
  readonly level: 'error' | 'warn'
  readonly code: string
  readonly file: string
  readonly message: string
}

const FIXTURE_FILE = 'fixture.yaml'

export class FixtureError extends Error {
  readonly code = 'fixture-bad'

  constructor(message: string) {
    super(message)
    this.name = 'FixtureError'
  }
}

const isStatic = (node: string): boolean => !node.includes('/')

/** 递归列文件，相对给定根，用 `/`。inbox 允许子目录。 */
async function walk(dir: string, base = dir): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  const files: string[] = []
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...(await walk(full, base)))
    else files.push(relative(base, full).split('\\').join('/'))
  }
  return files
}

/** 从 board 里认出这场 run 到底是哪张图的哪一版。 */
function runStart(lines: readonly BoardLine[]): { id: string; version: number; sha?: string } {
  const first = lines.find((line) => line.event.kind === 'run-start')
  if (first === undefined || first.event.kind !== 'run-start') {
    throw new FixtureError('这场 run 没有 run-start，认不出图')
  }
  const event = first.event
  return {
    id: event.graph.id as string,
    version: event.graph.version,
    ...(event.graphSha === undefined ? {} : { sha: event.graphSha }),
  }
}

/** 录下这一跑真正用的模型：执行器写在节点的 `agent/opencode.json` 里。形状不对就当没录。 */
async function usedModel(dir: string): Promise<string | undefined> {
  const raw = await readFile(join(dir, 'agent', 'opencode.json'), 'utf8').catch(() => null)
  if (raw === null) return undefined
  try {
    const value = (JSON.parse(raw) as Record<string, unknown>)['model']
    return typeof value === 'string' && parseModel(value) !== null ? value : undefined
  } catch {
    return undefined
  }
}

export interface RecordOptions {
  readonly dataRoot: string
  readonly graphsRoot: string
  readonly runId: RunId
  readonly nodes: readonly NodeId[]
  readonly mustContain?: readonly string[]
  readonly force?: boolean
}

export interface RecordResult {
  readonly node: NodeId
  readonly dir: string
  readonly files: number
  readonly bytes: number
}

/**
 * 把一次真跑的输入字节与产物摘要冻成 fixture。
 * 只收静态节点：动态节点的 id 每跑一次都变，冻下来也没有对应关系。
 */
export async function recordFixtures(options: RecordOptions): Promise<RecordResult[]> {
  const { dataRoot, graphsRoot, runId, nodes } = options
  if (nodes.length === 0) throw new FixtureError('至少要给一个 --node')

  const lines = await readBoard(dataRoot, runId)
  if (lines.length === 0) throw new FixtureError(`没有这场 run：${runId}`)
  const start = runStart(lines)
  const file = graphPath(graphsRoot, start.id, start.version)
  const graph = await compileFile(file, graphsRoot)
  const cas = new Cas(casRoot(dataRoot))
  const results: RecordResult[] = []

  for (const raw of nodes) {
    const node = raw as NodeId
    if (!isStatic(node)) throw new FixtureError(`${node} 是动态节点，只录静态节点`)
    const target = graph.nodes.find((item) => item.id === node)
    if (target === undefined) throw new FixtureError(`图上没有节点 ${node}`)

    const done = [...lines]
      .reverse()
      .find((line) => line.event.kind === 'node-done' && line.event.node === node)
    if (done === undefined || done.event.kind !== 'node-done') {
      throw new FixtureError(`${node} 还没有成功收尾，录不了`)
    }

    const dir = fixtureDir(graphsRoot, start.id, node)
    if (
      (await stat(dir).then(
        () => true,
        () => false,
      )) &&
      options.force !== true
    ) {
      throw new FixtureError(`${dir} 已存在，加 --force 覆盖`)
    }

    const source = nodeDir(dataRoot, runId, node)
    const pack = await readPack(source)
    assertPackSize(pack.entries)
    const model = await usedModel(source)

    const summary = done.event.outputs.find((output) => output.path === 'summary.md')
    if (summary === undefined) throw new FixtureError(`${node} 没有 summary.md 产物，录不了`)
    const summaryBytes = await cas.get({ sha256: summary.sha256, size: summary.size })
    const text = summaryBytes.toString('utf8')
    for (const keyword of options.mustContain ?? []) {
      if (!text.includes(keyword)) {
        throw new FixtureError(`summary 里没有 ${JSON.stringify(keyword)}，换个关键词`)
      }
    }

    await rm(dir, { recursive: true, force: true })
    await mkdir(join(dir, 'inbox'), { recursive: true })
    let bytes = 0
    for (const entry of pack.entries) {
      const blob = await cas.get({ sha256: entry.sha256, size: entry.bytes })
      const dst = join(dir, 'inbox', entry.as)
      await mkdir(dirname(dst), { recursive: true })
      await writeFile(dst, blob)
      bytes += entry.bytes
    }
    await writeFile(join(dir, 'summary.md'), text, 'utf8')

    const fixture: Fixture = {
      from: {
        run: runId,
        node,
        version: start.version,
        ...(start.sha === undefined ? {} : { graphSha: start.sha }),
        ...(model === undefined ? {} : { model }),
      },
      inputs: pack.entries.map((entry) => ({
        as: entry.as,
        sha256: entry.sha256,
        bytes: entry.bytes,
        origin: entry.origin,
      })),
      outputs: done.event.outputs.map((output) => ({
        path: output.path,
        mediaType: output.mediaType,
        bytes: output.size,
        sha256: output.sha256,
      })),
      ...(options.mustContain === undefined || options.mustContain.length === 0
        ? {}
        : { must_contain: options.mustContain }),
    }
    await writeFile(join(dir, FIXTURE_FILE), stringify(fixture), 'utf8')
    await writeFile(join(dir, 'pack.json'), `${JSON.stringify(pack, null, 2)}\n`, 'utf8')

    results.push({ node, dir, files: pack.entries.length, bytes })
  }
  return results
}

export interface CheckTarget {
  readonly id: string
  readonly version: number
  readonly nodes: ReadonlyMap<string, Node>
}

const edgeKey = (origin: FixtureInput['origin'], as: string): string =>
  JSON.stringify([originLabel(origin), as])

/** 输入边是否与目标版一致；契约改动不算 stale，那是回归要测的。 */
function staleReason(fixture: Fixture, node: Node): string | null {
  const want = fixture.inputs.map((entry) => edgeKey(entry.origin, entry.as))
  const have = (node.inputs ?? []).map((input) =>
    edgeKey(input.from, normalizeAlias(input.as ?? defaultAlias(input.from))),
  )
  if (want.length !== have.length) return `输入条数 ${want.length} → ${have.length}`

  const left = [...want]
  for (const item of have) {
    const at = left.indexOf(item)
    if (at < 0) return `目标版换了输入 ${item.replace(/\[|\]|"/g, '').replace(',', ' → ')}`
    left.splice(at, 1)
  }
  for (const item of left)
    return `目标版少了输入 ${item.replace(/\[|\]|"/g, '').replace(',', ' → ')}`
  return null
}

const originLabel = (origin: FixtureInput['origin']): string =>
  origin.kind === 'graph' ? `graph:${origin.name}` : `${origin.node}/${origin.path}`

export async function readFixture(file: string): Promise<Fixture> {
  const raw = (await readFile(file, 'utf8').catch(() => {
    throw new FixtureError(`${file} 读不到`)
  })) as string
  const parsed = parse(raw) as Fixture | null
  if (parsed === null || typeof parsed !== 'object') throw new FixtureError(`${file} 不是映射`)
  if (parsed.from === undefined || parsed.from.run === undefined) {
    throw new FixtureError(`${file} 缺 from`)
  }
  if (!Array.isArray(parsed.inputs)) throw new FixtureError(`${file} 缺 inputs`)
  if (!Array.isArray(parsed.outputs)) throw new FixtureError(`${file} 缺 outputs`)
  return parsed
}

/** 逐份核对 fixture 的字节与登记表，不碰模型。 */
async function checkOne(
  graphsRoot: string,
  id: string,
  name: string,
  target: CheckTarget,
): Promise<FixtureFinding[]> {
  const dir = join(fixturesRoot(graphsRoot, id), name)
  const file = join(dir, FIXTURE_FILE)
  const node = target.nodes.get(name.replaceAll('__', '/'))
  const findings: FixtureFinding[] = []

  if (node === undefined) {
    return [
      {
        level: 'warn',
        code: 'fixture-orphan',
        file: dir,
        message: `${id}@${target.version} 里没有节点 ${name}，这份 fixture 没人用了`,
      },
    ]
  }

  try {
    const fixture = await readFixture(file)
    const stale = staleReason(fixture, node)
    if (stale !== null) {
      findings.push({
        level: 'warn',
        code: 'fixture-stale',
        file,
        message: `${name} 的输入边变了（${stale}），重录一份`,
      })
    }

    const pack = await readPack(dir).catch((error: Error) => {
      throw new FixtureError(`${dir}/pack.json 坏了：${error.message}`)
    })
    if (pack.node !== node.id) throw new FixtureError(`pack 属于 ${pack.node}，不是 ${node.id}`)
    assertPackSize(pack.entries)
    const registered = new Set(pack.entries.map((entry) => entry.as))

    for (const entry of pack.entries) {
      const bytes = await readFile(join(dir, 'inbox', entry.as)).catch(() => null)
      if (bytes === null) {
        findings.push({
          level: 'error',
          code: 'fixture-bad',
          file: join(dir, 'inbox', entry.as),
          message: '登记了但文件不在',
        })
        continue
      }
      if (bytes.byteLength !== entry.bytes || hashOf(bytes) !== entry.sha256) {
        findings.push({
          level: 'error',
          code: 'fixture-bad',
          file: join(dir, 'inbox', entry.as),
          message: `字节与登记表对不上（${bytes.byteLength}/${entry.bytes} 字节）`,
        })
      }
    }

    for (const entry of await walk(join(dir, 'inbox'))) {
      if (!registered.has(entry)) {
        findings.push({
          level: 'error',
          code: 'fixture-bad',
          file: join(dir, 'inbox', entry),
          message: '没登记的额外文件',
        })
      }
    }

    const summary = await readFile(join(dir, 'summary.md'), 'utf8').catch(() => null)
    if (summary === null) {
      findings.push({
        level: 'error',
        code: 'fixture-bad',
        file: join(dir, 'summary.md'),
        message: 'summary.md 不在',
      })
    } else {
      for (const keyword of fixture.must_contain ?? []) {
        if (!summary.includes(keyword)) {
          findings.push({
            level: 'error',
            code: 'fixture-must-contain',
            file: join(dir, 'summary.md'),
            message: `summary 里没有 ${JSON.stringify(keyword)}`,
          })
        }
      }
    }
  } catch (error) {
    findings.push({
      level: 'error',
      code: 'fixture-bad',
      file,
      message: error instanceof Error ? error.message : String(error),
    })
  }
  return findings
}

export interface CheckResult {
  readonly checked: number
  readonly findings: readonly FixtureFinding[]
}

/**
 * 全量确定性检查：图不必改，fixture 也得自洽。
 * `refs` 给了就只查那些图（取给的那一版或最高版）。
 */
export async function checkFixtures(
  graphsRoot: string,
  refs: readonly string[] = [],
): Promise<CheckResult> {
  const targets = new Map<string, number>()
  if (refs.length === 0) {
    for (const entry of await readdir(graphsRoot, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory()) continue
      const id = entry.name.startsWith('_') ? entry.name.slice(1) : entry.name
      const top = versionsIn(graphDir(graphsRoot, id))[0]
      if (top !== undefined) targets.set(id, top)
    }
  } else {
    for (const ref of refs) {
      const parsed = parseRef(ref)
      if (typeof parsed === 'string') throw new FixtureError(parsed)
      const versions = versionsIn(graphDir(graphsRoot, parsed.id))
      const version = parsed.version ?? versions[0]
      if (version === undefined) throw new FixtureError(`${parsed.id} 没有版本`)
      targets.set(parsed.id, version)
    }
  }

  const findings: FixtureFinding[] = []
  let checked = 0
  for (const [id, version] of targets) {
    const graph = await compileFile(graphPath(graphsRoot, id, version), graphsRoot)
    const target: CheckTarget = {
      id,
      version,
      nodes: new Map(graph.nodes.map((node) => [node.id as string, node])),
    }
    for (const name of await readdir(fixturesRoot(graphsRoot, id)).catch(() => [] as string[])) {
      checked += 1
      findings.push(...(await checkOne(graphsRoot, id, name, target)))
    }
  }
  return { checked, findings }
}

export { outDir }
