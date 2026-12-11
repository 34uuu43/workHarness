import {
  graphId,
  MAX_INBOX_BYTES,
  MAX_INBOX_FILES,
  type GraphDef,
  type GraphRef,
  type RunId,
} from '@wh/contracts'
import {
  compileFile,
  cronFields,
  latestCronSlot,
  matchCron,
  matchGlob,
  parseRef,
  slotText,
  wallClock,
  type CronFields,
  type WallClock,
} from '@wh/graph'
import {
  DEDUPE_TTL_MS,
  inboxRoot,
  queueToken,
  type InputRef,
  type Queue,
  type TriggerSource,
} from '@wh/queue'
import type { Cas } from '@wh/runs'
import { createHash, createHmac, randomBytes, timingSafeEqual, type Hmac } from 'node:crypto'
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { dirname, join, relative } from 'node:path'
import { snapshotInputs, type InputValue } from './snapshot.ts'

/** 回环监听的缺省端口。 */
export const DEFAULT_HOOK_PORT = 7521
/** webhook 时间窗。 */
export const HOOK_WINDOW_SEC = 300

type Source = Exclude<TriggerSource, 'manual'>

interface Armed {
  readonly graph: GraphDef
  readonly ref: GraphRef
  readonly source: Source
  readonly slot?: string
}

interface CronArmed extends Armed {
  readonly source: 'cron'
  readonly fields: CronFields
  readonly zone: string
  lastSlot: string
}

interface WatchArmed extends Armed {
  readonly source: 'watch'
  readonly glob: string
  readonly dir: string
  readonly input?: string
}

interface EventArmed extends Armed {
  readonly source: 'event'
  readonly on: 'success' | 'failure' | 'any'
  readonly target?: GraphRef
}

interface HookArmed extends Armed {
  readonly source: 'webhook'
  readonly path: string
}

export interface TriggerOptions {
  readonly dataRoot: string
  readonly graphsRoot: string
  readonly queue: Queue
  readonly cas: Cas
  readonly host?: string
  readonly port?: number
  readonly scanMs?: number
  readonly debounceMs?: number
  readonly tickMs?: number
  readonly now?: () => number
  readonly log?: (line: string) => void
}

export interface Triggers {
  /** 停掉所有触发源；返回时不再有新的投递。 */
  stop(): Promise<void>
  /** 一次 run 收尾后由 daemon 调用，喂 `run-finished` 事件。 */
  finished(ref: GraphRef, ok: boolean, runId: RunId): Promise<void>
  /** webhook 实际端口；没起服务时为 `undefined`。 */
  port(): number | undefined
  /** 测试与排障用：实际 arm 起来的图。 */
  armed(): readonly { readonly graph: string; readonly source: Source; readonly slot: string }[]
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** 本地时区名；`Intl` 拿不到就退 UTC，至少不崩。 */
function localZone(): string {
  try {
    return new Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

function asGraphRef(text: string): GraphRef | undefined {
  const ref = parseRef(text)
  return typeof ref === 'string' || ref.version === undefined
    ? undefined
    : { id: graphId(ref.id), version: ref.version }
}

/**
 * 只 arm 每个图 id 的最高版：版本是显式引用，同一张图的旧版再跑一遍没有意义。
 * 形状已由 lint 保证，这里只做运行期配置检查（重复路径、watch 入参）。
 */
async function loadArmed(
  graphsRoot: string,
  inbox: string,
  log: (line: string) => void,
): Promise<{
  readonly all: readonly Armed[]
  readonly hooks: readonly HookArmed[]
}> {
  const dirs = await readdir(graphsRoot, { withFileTypes: true }).catch(() => [])
  const all: Armed[] = []
  const hooks: HookArmed[] = []
  const paths = new Map<string, string>()

  for (const dir of dirs) {
    if (!dir.isDirectory()) continue
    const id = dir.name.replace(/^_/, '')
    const names = await readdir(join(graphsRoot, dir.name)).catch(() => [] as string[])
    const versions = names
      .map((name) => /^v(\d+)\.ya?ml$/.exec(name))
      .filter((hit): hit is RegExpExecArray => hit !== null)
      .map((hit) => Number(hit[1]))
      .sort((a, b) => b - a)
    const version = versions[0]
    if (version === undefined) continue

    const file = join(graphsRoot, dir.name, `v${version}.yaml`)
    let graph: GraphDef
    try {
      graph = await compileFile(file, graphsRoot)
    } catch (error) {
      log(`图不合法，跳过 ${id}@${version}：${(error as Error).message.split('\n')[0] ?? ''}`)
      continue
    }

    const trigger = graph.trigger
    if (trigger.kind === 'manual') continue
    const ref: GraphRef = { id: graphId(graph.id), version: graph.version }
    const base = { graph, ref }

    if (trigger.kind === 'webhook') {
      const owner = paths.get(trigger.path)
      if (owner !== undefined) {
        throw new Error(`webhook 路径重复：${trigger.path}（${owner} 与 ${id}@${version}）`)
      }
      paths.set(trigger.path, `${id}@${version}`)
      const armed: HookArmed = {
        ...base,
        source: 'webhook',
        slot: trigger.path,
        path: trigger.path,
      }
      all.push(armed)
      hooks.push(armed)
      continue
    }

    if (trigger.kind === 'watch') {
      const extra = (graph.inputs ?? []).slice(1).filter((spec) => spec.required !== false)
      if (extra.length > 0) {
        throw new Error(
          `watch 图 ${id}@${version} 有第二个必填入参 ${extra[0]!.name}，watch 只灌第一个`,
        )
      }
      const input = graph.inputs?.[0]?.name
      const armed: WatchArmed = {
        ...base,
        source: 'watch',
        slot: trigger.glob,
        glob: trigger.glob,
        dir: join(inbox, graph.id),
        ...(input === undefined ? {} : { input }),
      }
      all.push(armed)
      continue
    }

    if (trigger.kind === 'cron') {
      const fields = cronFields(trigger.cron)
      if (fields === undefined) throw new Error(`cron 解析不了：${trigger.cron}`)
      const armed: CronArmed = {
        ...base,
        source: 'cron',
        slot: trigger.cron,
        fields,
        zone: trigger.tz ?? localZone(),
        lastSlot: '',
      }
      all.push(armed)
      continue
    }

    if (trigger.kind === 'at') {
      all.push({ ...base, source: 'at', slot: trigger.at })
      continue
    }

    const target = trigger.graph === undefined ? undefined : asGraphRef(trigger.graph)
    if (trigger.graph !== undefined && target === undefined) {
      throw new Error(`event.graph 写不成图引用：${trigger.graph}`)
    }
    const armed: EventArmed = {
      ...base,
      source: 'event',
      slot: `${trigger.event}#${trigger.on ?? 'any'}${trigger.graph === undefined ? '' : `#${trigger.graph}`}`,
      on: trigger.on ?? 'any',
      ...(target === undefined ? {} : { target }),
    }
    all.push(armed)
  }
  return { all, hooks }
}

/** HMAC 密钥；首次启用 webhook 时生成，之后复用。 */
async function ensureToken(file: string, log: (line: string) => void): Promise<string> {
  await mkdir(dirname(file), { recursive: true })
  const existing = await readFile(file, 'utf8').catch(() => '')
  if (existing.trim() !== '') return existing.trim()
  const token = randomBytes(32).toString('hex')
  try {
    await writeFile(file, `${token}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    log(`已生成 webhook 密钥 ${file}（权限 0600）`)
  } catch {
    const again = await readFile(file, 'utf8').catch(() => '')
    if (again.trim() !== '') return again.trim()
    throw new Error(`写不了 webhook 密钥：${file}`)
  }
  return token
}

const hex = (text: string): Hmac => createHmac('sha256', text)

function sameHex(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex')
  const right = Buffer.from(b, 'hex')
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right)
}

/** 超限也把剩余读完：半截丢流，回执会变成连接重置。 */
async function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buffer = chunk as Buffer
    total += buffer.byteLength
    if (total > MAX_INBOX_BYTES) continue
    chunks.push(buffer)
  }
  return total > MAX_INBOX_BYTES ? undefined : Buffer.concat(chunks)
}

function reply(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(text)
}

/**
 * 起全部触发源。触发只管投递，执行仍然只有 daemon 的认领循环。
 *
 * 中途出错就整体拆掉，不留半个已监听的端口。
 */
export async function startTriggers(options: TriggerOptions): Promise<Triggers> {
  const now = options.now ?? Date.now
  const log = options.log ?? ((line: string) => console.log(line))
  const scanMs = options.scanMs ?? 2_000
  const debounceMs = options.debounceMs ?? 500
  const tickMs = options.tickMs ?? 15_000
  const inbox = inboxRoot(options.dataRoot)

  await options.queue.init()
  const { all, hooks } = await loadArmed(options.graphsRoot, inbox, log)

  let stopped = false
  let token = ''
  let server: Server | undefined
  const timers: NodeJS.Timeout[] = []
  const watches = new Map<WatchArmed, { pending: Map<string, { sig: string; at: number }> }>()
  const known = new Map<WatchArmed, Map<string, string>>()

  const cleanup = async (): Promise<void> => {
    stopped = true
    for (const timer of timers) clearInterval(timer)
    timers.length = 0
    server?.closeAllConnections()
    if (server !== undefined) {
      const closing = server
      server = undefined
      await new Promise<void>((resolve) => closing.close(() => resolve()))
    }
  }

  try {
    const enqueue = async (
      armed: Armed,
      source: TriggerSource,
      dedupeKey: string,
      slot: string | undefined,
      values: Readonly<Record<string, InputValue>>,
      skippedSlots?: number,
    ): Promise<void> => {
      let inputs: Record<string, InputRef>
      try {
        inputs = await snapshotInputs(armed.graph, values, options.cas, { inbox })
      } catch (error) {
        const message = (error as Error).message
        const code = (error as { code?: string }).code ?? 'enqueue-invalid'
        log(`${code} ${armed.graph.id}@${armed.graph.version}：${message}`)
        return
      }
      try {
        const result = await options.queue.enqueue({
          graph: armed.ref,
          source,
          dedupeKey,
          ...(slot === undefined ? {} : { slot }),
          ...(skippedSlots === undefined || skippedSlots === 0 ? {} : { skippedSlots }),
          inputs,
        })
        if (result.duplicate) {
          log(`重复 ${armed.graph.id}@${armed.graph.version}  ${dedupeKey} → ${result.id}`)
          return
        }
        log(`投递 ${result.id}  ${armed.graph.id}@${armed.graph.version}  ${source}  ${dedupeKey}`)
      } catch (error) {
        log(`投递失败 ${armed.graph.id}@${armed.graph.version}：${(error as Error).message}`)
      }
    }

    const keyOf = (armed: Armed, body: string): string =>
      `${armed.graph.id}@${armed.graph.version}#${armed.source}#${body}`

    // --- cron ---------------------------------------------------------------

    const crons = all.filter((item): item is CronArmed => item.source === 'cron')
    if (crons.length > 0) {
      const lookback = Math.min(DEDUPE_TTL_MS, 366 * 24 * 60 * 60 * 1000)
      for (const armed of crons) {
        const previous = latestCronSlot(armed.fields, armed.zone, now() - 60_000, lookback)
        if (previous === undefined) continue
        armed.lastSlot = previous.slot
        await enqueue(armed, 'cron', keyOf(armed, previous.slot), previous.slot, {})
      }
      timers.push(
        setInterval(() => {
          const at = now()
          for (const armed of crons) {
            const clock = wallClock(at, armed.zone)
            if (
              !matchCron(armed.fields, clock.minute, clock.hour, clock.day, clock.month, clock.dow)
            ) {
              continue
            }
            const slot = slotText(clock)
            if (slot === armed.lastSlot) continue
            const missed = missedSlots(armed, slot, at)
            armed.lastSlot = slot
            if (missed > 0) {
              log(`cron ${armed.graph.id}@${armed.graph.version} 错过 ${missed} 个槽，只补最近一个`)
            }
            void enqueue(armed, 'cron', keyOf(armed, slot), slot, {}, missed)
          }
        }, tickMs),
      )
    }

    // --- at -----------------------------------------------------------------

    const ats = all.filter((item): item is Armed & { source: 'at' } => item.source === 'at')
    for (const armed of ats) {
      const at = armed.graph.trigger.kind === 'at' ? Date.parse(armed.graph.trigger.at) : NaN
      if (Number.isNaN(at)) continue
      void (async () => {
        while (!stopped && at > now()) await sleep(Math.min(at - now(), 2 ** 31 - 1))
        if (stopped) return
        await enqueue(
          armed,
          'at',
          keyOf(armed, new Date(at).toISOString()),
          new Date(at).toISOString(),
          {},
        )
      })()
    }

    // --- watch --------------------------------------------------------------

    const watchList = all.filter((item): item is WatchArmed => item.source === 'watch')
    for (const armed of watchList) {
      watches.set(armed, { pending: new Map() })
      known.set(armed, new Map())
    }
    if (watchList.length > 0) {
      const scan = async (armed: WatchArmed): Promise<void> => {
        const state = watches.get(armed)!
        const seen = known.get(armed)!
        const rels = await readdir(armed.dir, { recursive: true }).catch(() => [] as string[])
        const hits = rels
          .map((rel) => rel.replace(/\\/g, '/'))
          .filter((rel) => matchGlob(armed.glob, rel))
          .sort()
        if (hits.length > MAX_INBOX_FILES) {
          log(`watch ${armed.graph.id} 匹配 ${hits.length} 个文件，只看前 ${MAX_INBOX_FILES} 个`)
        }
        const at = now()
        for (const rel of hits.slice(0, MAX_INBOX_FILES)) {
          const path = join(armed.dir, rel)
          const info = await stat(path).catch(() => undefined)
          if (info === undefined || !info.isFile()) continue
          if (info.size > MAX_INBOX_BYTES) {
            log(`watch 跳过 ${rel}：${info.size} 字节，超过单包上限`)
            continue
          }
          const sig = `${info.size}:${info.mtimeMs}`
          if (seen.get(rel) === sig) {
            state.pending.delete(rel)
            continue
          }
          const waiting = state.pending.get(rel)
          if (waiting?.sig === sig && at - waiting.at >= debounceMs) {
            state.pending.delete(rel)
            seen.set(rel, sig)
            const bytes = await readFile(path).catch(() => undefined)
            if (bytes === undefined) continue
            const sha = createHashHex(bytes)
            const values =
              armed.input === undefined ? {} : { [armed.input]: { bytes, from: 'watch' as const } }
            await enqueue(armed, 'watch', keyOf(armed, `${rel}#${sha}`), rel, values)
            continue
          }
          if (waiting?.sig !== sig) state.pending.set(rel, { sig, at })
        }
      }
      timers.push(
        setInterval(() => {
          for (const armed of watchList) {
            void scan(armed).catch((error: Error) => {
              log(`watch ${armed.graph.id} 扫描失败：${error.message}`)
            })
          }
        }, scanMs),
      )
    }

    // --- webhook ------------------------------------------------------------

    if (hooks.length > 0) {
      token = await ensureToken(queueToken(options.dataRoot), log)
      const routes = new Map(hooks.map((armed) => [armed.path, armed]))
      server = createServer((req, res) => {
        void (async () => {
          const path = (req.url ?? '').split('?')[0] ?? ''
          const armed = routes.get(path)
          if (armed === undefined) return reply(res, 404, { code: 'not-found', path })
          if (req.method !== 'POST') return reply(res, 405, { code: 'method' })
          if (stopped) return reply(res, 503, { code: 'stopping' })

          const stamp = Number(req.headers['x-wh-timestamp'])
          if (!Number.isInteger(stamp) || stamp < 1) {
            return reply(res, 401, { code: 'missing-timestamp' })
          }
          const seconds = stamp > 10_000_000_000 ? Math.floor(stamp / 1000) : stamp
          if (Math.abs(Math.floor(now() / 1000) - seconds) > HOOK_WINDOW_SEC) {
            return reply(res, 401, { code: 'stale-timestamp' })
          }

          const body = await readBody(req)
          if (body === undefined) return reply(res, 413, { code: 'pack-overflow' })

          const signature = String(req.headers['x-wh-signature'] ?? '')
          const expected = hex(token).update(`${stamp}.`).update(body).digest('hex')
          if (!signature.startsWith('sha256=') || !sameHex(signature.slice(7), expected)) {
            return reply(res, 401, { code: 'bad-signature' })
          }

          let payload: unknown = {}
          if (body.byteLength > 0) {
            try {
              payload = JSON.parse(body.toString('utf8'))
            } catch {
              return reply(res, 400, { code: 'bad-json' })
            }
          }
          if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
            return reply(res, 400, { code: 'bad-body' })
          }
          const raw = (payload as { inputs?: unknown }).inputs ?? {}
          if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
            return reply(res, 400, { code: 'bad-inputs' })
          }
          const values: Record<string, InputValue> = {}
          for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
            if (typeof value !== 'string') return reply(res, 400, { code: 'bad-inputs', name })
            values[name] = { text: value, from: 'webhook' }
          }

          const idem = String(req.headers['idempotency-key'] ?? '').trim()
          const dedupeKey =
            idem === '' ? keyOf(armed, `body#${createHashHex(body)}`) : keyOf(armed, `idem#${idem}`)

          let snapshot: Record<string, InputRef>
          try {
            snapshot = await snapshotInputs(armed.graph, values, options.cas, { inbox })
          } catch (error) {
            return reply(res, 400, {
              code: (error as { code?: string }).code ?? 'enqueue-invalid',
              message: (error as Error).message,
            })
          }
          const result = await options.queue.enqueue({
            graph: armed.ref,
            source: 'webhook',
            dedupeKey,
            slot: armed.path,
            inputs: snapshot,
          })
          log(
            `${result.duplicate ? '重复' : '投递'} ${result.id}  ${armed.graph.id}@${armed.graph.version}  webhook  ${armed.path}`,
          )
          reply(res, result.duplicate ? 200 : 202, {
            id: result.id,
            duplicate: result.duplicate,
          })
        })().catch((error: Error) => {
          if (!res.headersSent) reply(res, 500, { code: 'internal', message: error.message })
          else res.end()
        })
      })
      await new Promise<void>((resolve, reject) => {
        server!.once('error', reject)
        server!.listen(options.port ?? DEFAULT_HOOK_PORT, options.host ?? '127.0.0.1', () => {
          server!.off('error', reject)
          resolve()
        })
      })
    }

    const address = server?.address()
    log(
      `触发源已起：cron=${crons.length} at=${ats.length} watch=${watchList.length} webhook=${hooks.length} event=${all.filter((item) => item.source === 'event').length}` +
        (address === null || address === undefined || typeof address === 'string'
          ? ''
          : `  http://${address.address}:${address.port}`),
    )

    return {
      port() {
        const address = server?.address()
        return address === null || address === undefined || typeof address === 'string'
          ? undefined
          : address.port
      },
      armed: () =>
        all.map((item) => ({
          graph: `${item.graph.id}@${item.graph.version}`,
          source: item.source,
          slot: item.slot ?? '',
        })),
      async finished(ref, ok, runId) {
        for (const armed of all) {
          if (armed.source !== 'event') continue
          const event = armed as EventArmed
          if (event.target !== undefined) {
            if (event.target.id !== ref.id || event.target.version !== ref.version) continue
          }
          if (event.on !== 'any' && event.on !== (ok ? 'success' : 'failure')) continue
          await enqueue(armed, 'event', keyOf(armed, `run-finished#${runId}`), undefined, {})
        }
      },
      async stop() {
        await cleanup()
      },
    }
  } catch (error) {
    await cleanup()
    throw error
  }
}

/**
 * 上一次入过的槽与当前槽之间还隔着几个命中槽。
 *
 * 从 `at` 往回走整分（按时区取墙钟），撞到 `armed.lastSlot` 就停；
 * 最多回看 3 天，够覆盖睡眠/断点，又不至于卡住。
 */
function missedSlots(armed: CronArmed & { lastSlot: string }, slot: string, at: number): number {
  if (armed.lastSlot === '') return 0
  let count = 0
  for (let cursor = at - 60_000; cursor > at - 3 * 86_400_000; cursor -= 60_000) {
    const clock: WallClock = wallClock(cursor, armed.zone)
    const each = slotText(clock)
    if (each >= slot) continue
    if (each <= armed.lastSlot) return count
    if (matchCron(armed.fields, clock.minute, clock.hour, clock.day, clock.month, clock.dow)) {
      count += 1
    }
  }
  return count
}

function createHashHex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** 测试用：把目录里的文件转成 inbox 相对路径。 */
export const relOf = (root: string, path: string): string => relative(root, path)
