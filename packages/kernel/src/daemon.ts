import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { newRunId, pluginSetSha, type RunId } from '@wh/contracts'
import { graphPath } from '@wh/graph'
import { resolveHome } from '@wh/platform'
import { daemonLock, Queue, tmpRoot, type QueueEntry } from '@wh/queue'
import { Cas, casRoot, readBoard, runsRoot } from '@wh/runs'
import { boot, type KernelHandle } from './app.ts'
import { dataRootOf, compileChecked, runGraph } from './execute.ts'
import { createNotifier } from './notify.ts'
import { startTriggers, type Triggers } from './triggers.ts'

interface Lock {
  readonly pid: number
  readonly startedAt: number
  readonly host: string
}

export interface DaemonOptions {
  readonly data?: string
  readonly jobs?: number
  readonly once?: boolean
  readonly model?: string
  readonly connections?: string
  readonly provider?: string
  readonly host?: string
  readonly port?: number
}

/** 可重试失败的次数与间隔：用完就进死信。 */
const DEFAULT_BACKOFF_MS = [60_000, 300_000, 900_000] as const
/** 条目墙钟在图预算之外留的宽限。 */
export const WALL_GRACE_MS = 60_000

/**
 * 只重试这些码：执行器起不来、看护进程异常、CAS/IO 瞬时错。
 * `budget-exceeded`、`cancelled`、闸门断言、lint/图错都不重试。
 */
const RETRYABLE = new Set([
  'executor-spawn-failed',
  'launch-failed',
  'lease-closed',
  'agent-error',
  'daemon-error',
  'EIO',
  'EBUSY',
  'EMFILE',
  'ENFILE',
  'ETIMEDOUT',
])

/** `WH_BACKOFF_MS=60000,300000,900000`；空串回默认，长度即最大重试次数。 */
function backoffOf(raw: string | undefined): number[] {
  if (raw === undefined || raw.trim() === '') return [...DEFAULT_BACKOFF_MS]
  const list = raw.split(',').map((part) => Number(part.trim()))
  if (list.length === 0 || list.some((ms) => !Number.isInteger(ms) || ms < 0)) {
    throw new Error(`WH_BACKOFF_MS 要写成逗号分隔的非负整数：${raw}`)
  }
  return list
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** `WH_WALL_GRACE_MS` 只为测试缩短；缺省 60 秒。 */
function graceOf(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return WALL_GRACE_MS
  const ms = Number(raw)
  if (!Number.isInteger(ms) || ms < 0) throw new Error(`WH_WALL_GRACE_MS 要写成非负整数：${raw}`)
  return ms
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const codeOf = (error: unknown): string | undefined =>
  (error as NodeJS.ErrnoException | undefined)?.code

/**
 * 单实例锁。同 pid 还活着就退出 1；锁是坏的或 pid 不在了就当陈旧接管。
 * 不用「先查再写」，靠 `wx` 让并发启动只有一个赢。
 */
async function takeLock(file: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  for (;;) {
    try {
      await writeFile(
        file,
        JSON.stringify({ pid: process.pid, startedAt: Date.now(), host: hostname() }),
        { encoding: 'utf8', flag: 'wx' },
      )
      return
    } catch (error) {
      if (codeOf(error) !== 'EEXIST') throw error
    }

    const raw = await readFile(file, 'utf8').catch(() => '')
    let old: Lock | undefined
    try {
      old = JSON.parse(raw) as Lock
    } catch {
      old = undefined
    }
    if (old !== undefined && Number.isInteger(old.pid) && alive(old.pid)) {
      throw new Error(`daemon 已在跑：pid ${old.pid} @ ${old.host}（锁 ${file}）`)
    }
    console.error(old === undefined ? '锁内容坏了，接管' : `pid ${old.pid} 已不在，接管`)
    await rm(file, { force: true })
  }
}

async function releaseLock(file: string): Promise<void> {
  const raw = await readFile(file, 'utf8').catch(() => '')
  try {
    if ((JSON.parse(raw) as Lock).pid !== process.pid) return
  } catch {
    return
  }
  await rm(file, { force: true })
}

/** 首选条失败原因，写进死信与日志，别只剩一句「未成功」。 */
async function reasonOf(dataRoot: string, runId: RunId): Promise<string> {
  const lines = await readBoard(dataRoot, runId).catch(() => [])
  const failed = lines.find((line) => line.event.kind === 'node-failed')
  if (failed === undefined || failed.event.kind !== 'node-failed') return 'run 未成功'
  return `${failed.event.code}: ${failed.event.message}`.slice(0, 240)
}

/** 首选条失败码，只用来判能不能重试；没有就按不可重试处理。 */
async function failureCode(dataRoot: string, runId: RunId): Promise<string> {
  const lines = await readBoard(dataRoot, runId).catch(() => [])
  const failed = lines.find((line) => line.event.kind === 'node-failed')
  return failed === undefined || failed.event.kind !== 'node-failed'
    ? 'run-failed'
    : failed.event.code
}

/** 等所有在跑的收尾，超过 30 秒返回 false。计时器要清掉，否则 `--once` 会多挂 30 秒。 */
async function settle(active: ReadonlyMap<string, Promise<void>>): Promise<boolean> {
  if (active.size === 0) return true
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), 30_000)
  })
  const drained = Promise.all([...active.values()]).then(() => true)
  const result = await Promise.race([drained, timeout])
  if (timer !== undefined) clearTimeout(timer)
  return result
}

/**
 * 单进程 daemon：只做认领与收尾，执行仍走 `runGraph`。
 *
 * 闸门一律自动放行；`--jobs` 是同时运行的条目数，同一张图在上一跑未终态时不抢跑。
 */
export async function daemon(opts: DaemonOptions): Promise<void> {
  const dataRoot = dataRootOf(opts.data)
  const queue = new Queue(dataRoot)
  await queue.init()
  const cas = new Cas(casRoot(dataRoot))

  const jobs = opts.jobs ?? 1
  const backoff = backoffOf(process.env['WH_BACKOFF_MS'])
  const grace = graceOf(process.env['WH_WALL_GRACE_MS'])
  if (!Number.isInteger(jobs) || jobs < 1) throw new Error(`--jobs 必须是 ≥1 的整数：${opts.jobs}`)
  if (
    opts.port !== undefined &&
    (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65_535)
  ) {
    throw new Error(`--port 必须是 0–65535 的整数：${opts.port}`)
  }

  const lock = daemonLock(dataRoot)
  await takeLock(lock)
  const notify = createNotifier(dataRoot)

  let triggers: Triggers | undefined
  let failed = false
  let kernel: KernelHandle | null = null
  try {
    // 插件进程与 daemon 同寿：装一次，之后每条 run 都拿到同一张工具面。
    kernel = await boot({ dataRoot, watch: true })
    const host = kernel.host
    const tools = kernel.ctx.tools
    const pass = {
      data: dataRoot,
      tools,
      ...(opts.model === undefined || opts.model === '' ? {} : { model: opts.model }),
      ...(opts.connections === undefined ? {} : { connections: opts.connections }),
      ...(opts.provider === undefined ? {} : { provider: opts.provider }),
    }

    let stopping = false
    const active = new Map<string, Promise<void>>()
    const busy = new Set<string>()

    const stop = (): void => {
      if (stopping) return
      stopping = true
      console.log('收到停止信号：不再认领，等在跑的收尾（最多 30 秒）')
    }
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)

    // 上次强杀留下的半截物化目录与过期索引先清；在途条目另按重试策略接管。
    await rm(tmpRoot(dataRoot), { recursive: true, force: true })
    await mkdir(tmpRoot(dataRoot), { recursive: true })
    const swept = await queue.sweepSeen()
    if (swept > 0) console.log(`清掉 ${swept} 条过期去重索引`)

    // 半截 run 不悄悄续（resume 仍由人决定）；崩溃按重试策略回 pending 或落死信。
    let staging = 0
    for (const state of ['claimed', 'running'] as const) {
      for (const entry of (await queue.list(state)).entries) {
        const runId = (await queue.events(entry.id)).find(
          (event) => event.kind === 'started',
        )?.runId
        if (runId !== undefined) {
          staging += (
            await readdir(join(runsRoot(dataRoot), runId, 'nodes')).catch(() => [] as string[])
          ).length
        }
        const used = await queue.attempts(entry.id).catch(() => 0)
        const delay = backoff[used]
        const reason = `daemon 启动接管（原 ${state}）`
        const to = await queue.recover(entry.id, reason, delay)
        await notify(entry, 'interrupted', reason, runId)
        if (to === 'pending') {
          console.log(
            `接管 ${entry.id}（${state}）→ interrupted，第 ${used + 1} 次重试等 ${Math.ceil((delay ?? 0) / 1000)} 秒`,
          )
        } else {
          console.log(`接管 ${entry.id}（${state}）→ interrupted，重试已用完落死信`)
          failed = true
        }
      }
    }
    if (staging > 0) {
      console.log(`上次中断留下 ${staging} 个节点 staging，不删（harness trace 仍可看）`)
    }

    triggers = await startTriggers({
      dataRoot,
      graphsRoot: resolveHome().graphs,
      queue,
      cas,
      ...(opts.host === undefined ? {} : { host: opts.host }),
      ...(opts.port === undefined ? {} : { port: opts.port }),
    })
    console.log(`daemon 启动  pid=${process.pid}  jobs=${jobs}  data=${dataRoot}`)

    const runOne = async (entry: QueueEntry): Promise<void> => {
      try {
        await queue.claim(entry.id)
      } catch (error) {
        console.error(`认领 ${entry.id} 失败：${(error as Error).message}`)
        return
      }

      const abort = new AbortController()
      let wallKilled = false
      let timer: NodeJS.Timeout | undefined
      let settled = false

      /**
       * 收尾只落一次：`done` 直接终态；可重试失败回 `pending` 等退避；
       * 其余（含退避用完、墙钟）进死信。
       */
      const settle = async (
        outcome: 'done' | 'retry' | 'dead',
        code: string,
        reason: string,
        runId?: RunId,
      ): Promise<'done' | 'retry' | 'dead'> => {
        settled = true
        if (outcome === 'done') {
          await queue.finish(entry.id, 'done')
          await notify(entry, 'done', '', runId)
          return 'done'
        }
        const used = await queue.attempts(entry.id).catch(() => 0)
        const delay = outcome === 'retry' && RETRYABLE.has(code) ? backoff[used] : undefined
        if (delay !== undefined) {
          const at = await queue.scheduleRetry(entry.id, delay, `${code}：${reason}`)
          console.log(
            `重试 ${used + 1}/${backoff.length}  ${entry.id}  等 ${Math.ceil((at - Date.now()) / 1000)} 秒`,
          )
          return 'retry'
        }
        await queue.finish(entry.id, 'dead', reason === '' ? code : `${code}：${reason}`)
        failed = true
        await notify(entry, code === 'budget-exceeded' ? 'budget-exceeded' : 'dead', reason, runId)
        return 'dead'
      }

      try {
        const root = resolveHome()
        const file = graphPath(root.graphs, entry.graph.id, entry.graph.version)
        if (!existsSync(file)) {
          settled = true
          await queue.interrupt(entry.id, '图文件不在')
          failed = true
          console.error(`${entry.id} 图文件不在：${file}`)
          await notify(entry, 'interrupted', '图文件不在')
          return
        }

        // 先编译：图错不值得起跑；顺带拿预算做墙钟。
        const graph = await compileChecked(file, root.graphs)
        const runId = newRunId()
        await queue.start(entry.id, runId)
        console.log(`跑 ${entry.id}  ${entry.graph.id}@${entry.graph.version}  run=${runId}`)

        const dir = join(tmpRoot(dataRoot), entry.id, 'in')
        const inputs: string[] = []
        for (const [name, ref] of Object.entries(entry.inputs)) {
          // CAS 读回会重算哈希；入队后文件被改也不影响这一跑。
          const bytes = await cas.get({ sha256: ref.sha256, size: ref.bytes })
          await mkdir(dir, { recursive: true })
          const target = join(dir, name)
          await writeFile(target, bytes)
          inputs.push(`${name}=${target}`)
        }

        // 条目墙钟 = 图预算 + 宽限；到点走 cancel 掐整跑，记 budget-exceeded，不重试。
        const wall = graph.budget.wallMs + grace
        timer = setTimeout(() => {
          wallKilled = true
          console.log(`条目 ${entry.id} 到墙钟 ${wall}ms，掐整跑`)
          abort.abort()
        }, wall)

        const outcome = await runGraph(file, {
          ...pass,
          runId,
          input: inputs,
          yes: true,
          signal: abort.signal,
          pluginSetSha: pluginSetSha(host.pins()),
        })

        let result: 'done' | 'retry' | 'dead'
        if (wallKilled) {
          result = await settle(
            'dead',
            'budget-exceeded',
            await reasonOf(dataRoot, outcome.runId),
            outcome.runId,
          )
        } else if (outcome.ok) {
          result = await settle('done', '', '', outcome.runId)
        } else {
          const code = await failureCode(dataRoot, outcome.runId)
          result = await settle(
            'retry',
            code,
            await reasonOf(dataRoot, outcome.runId),
            outcome.runId,
          )
        }
        // 重排的条目还在等退避，事件要等真正终态才发。
        if (result !== 'retry') await triggers?.finished(entry.graph, outcome.ok, outcome.runId)
      } catch (error) {
        const code = (error as { code?: string }).code ?? 'daemon-error'
        const message = (error as Error).message
        console.error(`${entry.id} 起跑失败：${message}`)
        if (!settled) {
          const state = await queue.stateOf(entry.id).catch(() => undefined)
          const settleDown = async (): Promise<void> => {
            if (state === 'running') {
              await settle(wallKilled ? 'dead' : 'retry', code, message)
            } else if (state === 'claimed') {
              await queue.interrupt(entry.id, message)
              await notify(entry, 'interrupted', message)
            }
          }
          await settleDown().catch((again: Error) => {
            console.error(`${entry.id} 落死信也失败：${again.message}`)
          })
          if (state === 'claimed') failed = true
        }
      } finally {
        if (timer !== undefined) clearTimeout(timer)
        await rm(join(tmpRoot(dataRoot), entry.id), { recursive: true, force: true })
      }
    }

    try {
      while (!stopping) {
        const { entries } = await queue.list('pending')
        let nextDue = Number.POSITIVE_INFINITY
        let pick: QueueEntry | undefined
        for (const entry of entries) {
          if (active.has(entry.id) || busy.has(entry.graph.id)) continue
          const at = await queue.retryAt(entry.id)
          if (at !== undefined) {
            nextDue = Math.min(nextDue, at)
            continue
          }
          pick = entry
          break
        }

        if (pick !== undefined && active.size < jobs) {
          const running = runOne(pick).finally(() => {
            active.delete(pick.id)
            busy.delete(pick.graph.id)
          })
          active.set(pick.id, running)
          busy.add(pick.graph.id)
          continue
        }

        // `--once` 排队干：没在跑、只剩等退避的，就等到最近一条到点再走。
        if (opts.once === true && active.size === 0) {
          if (entries.length === 0) break
          if (nextDue !== Number.POSITIVE_INFINITY) {
            await sleep(Math.min(Math.max(nextDue - Date.now(), 20), 1000))
            continue
          }
        }
        await sleep(pick === undefined ? 400 : 200)
      }

      if (!(await settle(active))) {
        for (const id of active.keys()) {
          await queue.interrupt(id, '停止超时，强制中断')
          const file = await queue.get(id).catch(() => undefined)
          if (file !== undefined) {
            const runId = (await queue.events(id).catch(() => [])).find(
              (event) => event.kind === 'started',
            )?.runId
            await notify(file.entry, 'interrupted', '停止超时，强制中断', runId)
          }
        }
        console.error(`超过 30 秒未收尾，记 interrupted：${[...active.keys()].join('、')}`)
      }
    } finally {
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
      await triggers?.stop()
      console.log('daemon 退出')
    }
  } finally {
    await kernel?.dispose()
    await releaseLock(lock)
  }

  if (failed) process.exitCode = 1
}
