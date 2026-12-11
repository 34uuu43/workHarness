import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { newRunId, type RunId } from '@wh/contracts'
import { graphPath } from '@wh/graph'
import { resolveHome } from '@wh/platform'
import { daemonLock, Queue, tmpRoot, type QueueEntry } from '@wh/queue'
import { Cas, casRoot, readBoard } from '@wh/runs'
import { dataRootOf, runGraph } from './execute.ts'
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

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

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
  if (!Number.isInteger(jobs) || jobs < 1) throw new Error(`--jobs 必须是 ≥1 的整数：${opts.jobs}`)
  if (
    opts.port !== undefined &&
    (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65_535)
  ) {
    throw new Error(`--port 必须是 0–65535 的整数：${opts.port}`)
  }

  const lock = daemonLock(dataRoot)
  await takeLock(lock)

  let triggers: Triggers | undefined
  let failed = false
  try {
    const pass = {
      data: dataRoot,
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

    // 半截 run 不悄悄续；留给 `queue retry` 或人决定。
    for (const state of ['claimed', 'running'] as const) {
      for (const entry of (await queue.list(state)).entries) {
        await queue.interrupt(entry.id, `daemon 启动接管（原 ${state}）`)
        console.log(`接管 ${entry.id}（${state}）→ interrupted`)
      }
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

      let finished = false
      try {
        const file = graphPath(resolveHome().graphs, entry.graph.id, entry.graph.version)
        if (!existsSync(file)) {
          await queue.interrupt(entry.id, '图文件不在')
          finished = true
          failed = true
          console.error(`${entry.id} 图文件不在：${file}`)
          return
        }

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

        const outcome = await runGraph(file, { ...pass, runId, input: inputs, yes: true })
        if (!outcome.ok) failed = true
        await queue.finish(
          entry.id,
          outcome.ok ? 'done' : 'dead',
          outcome.ok ? undefined : await reasonOf(dataRoot, outcome.runId),
        )
        finished = true
        await triggers?.finished(entry.graph, outcome.ok, outcome.runId)
      } catch (error) {
        const message = (error as Error).message
        console.error(`${entry.id} 起跑失败：${message}`)
        if (!finished) {
          const state = await queue.stateOf(entry.id).catch(() => undefined)
          const settleDown = async (): Promise<void> => {
            if (state === 'running') await queue.finish(entry.id, 'dead', message)
            else if (state === 'claimed') await queue.interrupt(entry.id, message)
          }
          await settleDown().catch((again: Error) => {
            console.error(`${entry.id} 落死信也失败：${again.message}`)
          })
        }
        failed = true
      } finally {
        await rm(join(tmpRoot(dataRoot), entry.id), { recursive: true, force: true })
      }
    }

    try {
      while (!stopping) {
        const { entries } = await queue.list('pending')
        const pick = entries.find((entry) => !busy.has(entry.graph.id) && !active.has(entry.id))

        if (pick !== undefined && active.size < jobs) {
          const running = runOne(pick).finally(() => {
            active.delete(pick.id)
            busy.delete(pick.graph.id)
          })
          active.set(pick.id, running)
          busy.add(pick.graph.id)
          continue
        }

        if (opts.once === true && active.size === 0) break
        await sleep(pick === undefined ? 400 : 200)
      }

      if (!(await settle(active))) {
        for (const id of active.keys()) await queue.interrupt(id, '停止超时，强制中断')
        console.error(`超过 30 秒未收尾，记 interrupted：${[...active.keys()].join('、')}`)
      }
    } finally {
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
      await triggers?.stop()
      console.log('daemon 退出')
    }
  } finally {
    await releaseLock(lock)
  }

  if (failed) process.exitCode = 1
}
