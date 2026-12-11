import { isSlug, type GraphRef, type RunId } from '@wh/contracts'
import { createHash } from 'node:crypto'
import { mkdir, open, readFile, readdir, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { newEntryId, isEntryId } from './ids.ts'
import {
  ENTRY_FILE,
  EVENTS_FILE,
  RETRY_FILE,
  entryDir,
  inboxRoot,
  queueRoot,
  seenRoot,
  stateRoot,
  tmpRoot,
} from './layout.ts'
import {
  INPUT_FROM,
  QUEUE_STATES,
  isResident,
  type EnqueueInput,
  type Enqueued,
  type EventKind,
  type QueueEntry,
  type QueueEvent,
  type QueueFile,
  type QueueState,
} from './types.ts'

/** 终态去重的保留期；过了就允许同键再入队。 */
export const DEDUPE_TTL_MS = 7 * 24 * 60 * 60 * 1000

const MOVE_RETRIES = 6

type QueueCode = 'queue-missing' | 'queue-conflict' | 'queue-bad-input' | 'queue-corrupt'

export class QueueError extends Error {
  constructor(
    readonly code: QueueCode,
    message: string,
  ) {
    super(message)
    this.name = 'QueueError'
  }
}

export interface QueueOptions {
  readonly dedupeTtlMs?: number
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** 同数据根的入队串行化：进程内不靠轮询也能保证同键只放一个。 */
const enqueueLocks = new Map<string, Promise<unknown>>()

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')

const exists = async (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  )

function codeOf(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code
}

/** `wx`：目标已存在就 EEXIST，不覆盖。写完 `fsync` 再放手。 */
async function writeDurable(file: string, text: string): Promise<void> {
  const handle = await open(file, 'wx')
  try {
    await handle.writeFile(text, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function truncateDurable(file: string, text = ''): Promise<void> {
  const handle = await open(file, 'w')
  try {
    if (text !== '') await handle.write(text, null, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/** 目录项也刷盘；Windows 上打开目录不稳，失败就算了。 */
async function syncDir(dir: string): Promise<void> {
  try {
    const handle = await open(dir, 'r')
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
  } catch {
    // 尽力而为：目录没刷成不影响 rename 的原子性。
  }
}

async function appendEvent(dir: string, event: QueueEvent): Promise<void> {
  const handle = await open(join(dir, EVENTS_FILE), 'a')
  try {
    await handle.write(`${JSON.stringify(event)}\n`, null, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function readJson<T>(file: string): Promise<T> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    throw new QueueError('queue-missing', `读不到 ${file}：${(error as Error).message}`)
  }
  try {
    return JSON.parse(text) as T
  } catch {
    throw new QueueError('queue-corrupt', `${file} 不是合法 JSON`)
  }
}

/**
 * 持久队列。一个条目一个目录，目录所在的顶层目录就是状态。
 *
 * 只有入队不可逆：先去重索引占位，再写 `entry.json`（`wx` + `fsync`），
 * 最后整体 `rename` 进 `pending/`。其余迁移都是一次 `rename`，
 * 目标已存在就报冲突，不猜。
 */
export class Queue {
  readonly #ttl: number

  constructor(
    readonly dataRoot: string,
    options: QueueOptions = {},
  ) {
    this.#ttl = options.dedupeTtlMs ?? DEDUPE_TTL_MS
  }

  get root(): string {
    return queueRoot(this.dataRoot)
  }

  async init(): Promise<void> {
    await Promise.all([
      ...QUEUE_STATES.map((state) => mkdir(stateRoot(this.dataRoot, state), { recursive: true })),
      mkdir(tmpRoot(this.dataRoot), { recursive: true }),
      mkdir(seenRoot(this.dataRoot), { recursive: true }),
      mkdir(inboxRoot(this.dataRoot), { recursive: true }),
    ])
  }

  async enqueue(input: EnqueueInput): Promise<Enqueued> {
    return this.#serial(() => this.#enqueue(input))
  }

  async #enqueue(input: EnqueueInput): Promise<Enqueued> {
    const now = input.now ?? Date.now()
    const key = input.dedupeKey.trim()
    if (key === '') throw new QueueError('queue-bad-input', '去重键不能为空')
    if (
      input.skippedSlots !== undefined &&
      (!Number.isInteger(input.skippedSlots) || input.skippedSlots < 0)
    ) {
      throw new QueueError('queue-bad-input', `skippedSlots 不是非负整数：${input.skippedSlots}`)
    }
    this.#graph(input.graph)

    for (const [name, ref] of Object.entries(input.inputs ?? {})) {
      if (name === '') throw new QueueError('queue-bad-input', '入参名不能为空')
      if (!/^[0-9a-f]{64}$/.test(ref.sha256)) {
        throw new QueueError('queue-bad-input', `入参 ${name} 的 sha256 不是 64 位小写十六进制`)
      }
      if (!Number.isInteger(ref.bytes) || ref.bytes < 0) {
        throw new QueueError('queue-bad-input', `入参 ${name} 的字节数不是非负整数`)
      }
      if (!(INPUT_FROM as readonly string[]).includes(ref.from)) {
        throw new QueueError('queue-bad-input', `入参 ${name} 的来路不认识：${ref.from}`)
      }
    }

    await this.init()
    const seen = join(seenRoot(this.dataRoot), sha256(key))
    const hit = await this.#claimSeen(seen, key, now)
    if (hit !== undefined) return hit

    const id = newEntryId(now)
    const tmp = join(tmpRoot(this.dataRoot), id)
    await mkdir(tmp, { recursive: true })

    const entry: QueueEntry = {
      id,
      graph: { id: input.graph.id, version: input.graph.version },
      source: input.source,
      ...(input.slot === undefined ? {} : { slot: input.slot }),
      ...(input.skippedSlots === undefined ? {} : { skippedSlots: input.skippedSlots }),
      inputs: { ...input.inputs },
      dedupeKey: key,
      enqueuedAt: now,
    }
    await writeDurable(join(tmp, ENTRY_FILE), `${JSON.stringify(entry)}\n`)
    await appendEvent(tmp, { at: now, kind: 'enqueued' })
    await this.#move(id, 'tmp', 'pending')
    await truncateDurable(seen, id)

    return { id, state: 'pending', duplicate: false }
  }

  async list(state?: QueueState): Promise<{ entries: QueueEntry[]; broken: string[] }> {
    const states = state === undefined ? QUEUE_STATES : [state]
    const entries: QueueEntry[] = []
    const broken: string[] = []
    for (const each of states) {
      const names = await readdir(stateRoot(this.dataRoot, each)).catch(() => [] as string[])
      for (const id of names.sort()) {
        try {
          entries.push(await this.#entry(id, each))
        } catch {
          broken.push(`${each}/${id}`)
        }
      }
    }
    return { entries, broken }
  }

  async get(id: string): Promise<QueueFile> {
    const state = await this.stateOf(id)
    if (state === undefined) throw new QueueError('queue-missing', `队列里没有 ${id}`)
    return { entry: await this.#entry(id, state), state, events: await this.events(id) }
  }

  async stateOf(id: string): Promise<QueueState | undefined> {
    if (!isEntryId(id)) return undefined
    for (const state of QUEUE_STATES) {
      if (await exists(entryDir(this.dataRoot, state, id))) return state
    }
    return undefined
  }

  async events(id: string): Promise<QueueEvent[]> {
    const state = await this.stateOf(id)
    if (state === undefined) throw new QueueError('queue-missing', `队列里没有 ${id}`)
    const text = await readFile(
      join(entryDir(this.dataRoot, state, id), EVENTS_FILE),
      'utf8',
    ).catch(() => '')
    return text
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line, index) => {
        try {
          return JSON.parse(line) as QueueEvent
        } catch {
          throw new QueueError('queue-corrupt', `${id} 的 events 第 ${index + 1} 行不是 JSON`)
        }
      })
  }

  /** 重试次数由事件推算，`entry.json` 保持不可变；`queue retry` 写 `reset` 清零。 */
  async attempts(id: string): Promise<number> {
    const events = await this.events(id)
    let lastReset = -1
    events.forEach((event, index) => {
      if (event.kind === 'reset') lastReset = index
    })
    return events.slice(lastReset + 1).filter((event) => event.kind === 'retried').length
  }

  /** 退避到点时刻；没有或在过去都返回 `undefined`。 */
  async retryAt(id: string, now = Date.now()): Promise<number | undefined> {
    const state = await this.stateOf(id)
    if (state === undefined) return undefined
    const raw = await readFile(join(entryDir(this.dataRoot, state, id), RETRY_FILE), 'utf8').catch(
      () => '',
    )
    const at = Number(raw.trim())
    return Number.isFinite(at) && at > now ? at : undefined
  }

  async claim(id: string, now = Date.now()): Promise<QueueEntry> {
    const dir = await this.#move(id, 'pending', 'claimed')
    await rm(join(dir, RETRY_FILE), { force: true })
    await appendEvent(dir, { at: now, kind: 'claimed' })
    return this.#entry(id, 'claimed')
  }

  async start(id: string, runId: RunId, now = Date.now()): Promise<void> {
    const dir = await this.#move(id, 'claimed', 'running')
    await appendEvent(dir, { at: now, kind: 'started', runId })
  }

  async finish(
    id: string,
    outcome: 'done' | 'dead',
    reason?: string,
    now = Date.now(),
  ): Promise<void> {
    const dir = await this.#move(id, 'running', outcome)
    await appendEvent(dir, {
      at: now,
      kind: outcome === 'done' ? 'finished' : 'dead',
      ...(reason === undefined ? {} : { reason }),
    })
  }

  /**
   * 死信拉回待跑：这是**人**的决定，重试计数清零，也不带退避。
   * 自动退避走 `scheduleRetry`。
   */
  async retry(id: string, reason?: string, now = Date.now()): Promise<void> {
    const dir = await this.#move(id, 'dead', 'pending')
    await rm(join(dir, RETRY_FILE), { force: true })
    await appendEvent(dir, {
      at: now,
      kind: 'reset',
      ...(reason === undefined ? {} : { reason }),
    })
  }

  /**
   * 自动重试：`running` 回 `pending`，写一条 `retried` 与到点标记。
   *
   * 标记落盘而不是靠内存，重启后照样要等完退避。
   */
  async scheduleRetry(
    id: string,
    delayMs: number,
    reason: string,
    now = Date.now(),
  ): Promise<number> {
    if (!Number.isFinite(delayMs) || delayMs < 0) {
      throw new QueueError('queue-bad-input', `退避时长不合法：${delayMs}`)
    }
    const dir = await this.#move(id, 'running', 'pending')
    const at = now + delayMs
    await truncateDurable(join(dir, RETRY_FILE), String(at))
    await appendEvent(dir, { at: now, kind: 'retried', reason, retryAt: at })
    return at
  }

  /** 崩溃接管：`claimed` / `running` 统一记 `interrupted` 落死信，不自动续跑。 */
  async interrupt(id: string, reason: string, now = Date.now()): Promise<void> {
    const state = await this.stateOf(id)
    if (state !== 'claimed' && state !== 'running') {
      throw new QueueError(
        'queue-conflict',
        `${id} 当前是 ${state ?? '不存在'}，不是 claimed/running`,
      )
    }
    const dir = await this.#move(id, state, 'dead')
    await appendEvent(dir, { at: now, kind: 'interrupted', reason })
  }

  /**
   * 启动接管：先把 `claimed` / `running` 记 `interrupted`，再按重试策略决定去向。
   * 给了退避就回 `pending` 并写 `retried`，否则直接落 `dead`。
   * 「不自动续跑」指的是不接着原 run，重试是另起一跑。
   */
  async recover(
    id: string,
    reason: string,
    retryMs?: number,
    now = Date.now(),
  ): Promise<'pending' | 'dead'> {
    if (retryMs !== undefined && (!Number.isFinite(retryMs) || retryMs < 0)) {
      throw new QueueError('queue-bad-input', `退避时长不合法：${retryMs}`)
    }
    const state = await this.stateOf(id)
    if (state !== 'claimed' && state !== 'running') {
      throw new QueueError(
        'queue-conflict',
        `${id} 当前是 ${state ?? '不存在'}，不是 claimed/running`,
      )
    }
    if (retryMs === undefined) {
      const dir = await this.#move(id, state, 'dead')
      await appendEvent(dir, { at: now, kind: 'interrupted', reason })
      return 'dead'
    }
    const dir = await this.#move(id, state, 'pending')
    const at = now + retryMs
    await truncateDurable(join(dir, RETRY_FILE), String(at))
    await appendEvent(dir, { at: now, kind: 'interrupted', reason })
    await appendEvent(dir, { at: now, kind: 'retried', reason, retryAt: at })
    return 'pending'
  }

  /**
   * 清过期去重索引：只清终态或指向已消失条目的；在途条目留着。
   * 条目本身按 ADR 保留 7 天，不在这里物理删。
   */
  async sweepSeen(now = Date.now()): Promise<number> {
    const dir = seenRoot(this.dataRoot)
    let removed = 0
    for (const name of await readdir(dir).catch(() => [] as string[])) {
      const file = join(dir, name)
      const info = await stat(file).catch(() => undefined)
      if (info === undefined || now - info.mtimeMs < this.#ttl) continue
      const id = (await readFile(file, 'utf8').catch(() => '')).trim()
      const state = isEntryId(id) ? await this.stateOf(id) : undefined
      if (state !== undefined && isResident(state)) continue
      await rm(file, { force: true })
      removed += 1
    }
    return removed
  }

  async #entry(id: string, state: QueueState): Promise<QueueEntry> {
    const entry = await readJson<QueueEntry>(join(entryDir(this.dataRoot, state, id), ENTRY_FILE))
    if (entry.id !== id) {
      throw new QueueError('queue-corrupt', `${id} 的 entry.json 里是 ${entry.id}`)
    }
    return entry
  }

  #graph(graph: GraphRef): void {
    if (!isSlug(graph.id)) {
      throw new QueueError('queue-bad-input', `图 id \`${graph.id}\` 不是 slug`)
    }
    if (!Number.isInteger(graph.version) || graph.version < 1) {
      throw new QueueError('queue-bad-input', '图版本必须是 ≥1 的整数')
    }
  }

  async #serial<T>(fn: () => Promise<T>): Promise<T> {
    const previous = enqueueLocks.get(this.dataRoot) ?? Promise.resolve()
    const run = previous.then(fn, fn)
    const tail = run.then(
      () => undefined,
      () => undefined,
    )
    enqueueLocks.set(this.dataRoot, tail)
    try {
      return await run
    } finally {
      if (enqueueLocks.get(this.dataRoot) === tail) enqueueLocks.delete(this.dataRoot)
    }
  }

  /**
   * 占住去重键。返回 `undefined` 表示可以入队；返回条目表示命中。
   *
   * 索引里存原条目 id：在途一律命中；终态只在 TTL 内命中。
   * 索引空着（上次死在占位与写入之间）就先按 dedupeKey 找回在途条目，找不到才当陈旧。
   */
  async #claimSeen(seen: string, key: string, now: number): Promise<Enqueued | undefined> {
    try {
      await writeDurable(seen, '')
      return undefined
    } catch (error) {
      if (codeOf(error) !== 'EEXIST') throw error
    }

    let raw = (await readFile(seen, 'utf8')).trim()
    // 别的进程可能刚占位、id 还没落盘：等一小会儿，别急着当陈旧。
    for (let round = 0; raw === '' && round < 5; round += 1) {
      await sleep(20)
      raw = (await readFile(seen, 'utf8').catch(() => '')).trim()
    }

    const old = await stat(seen).then(
      (info) => info.mtimeMs,
      () => now,
    )
    const stale = now - old >= this.#ttl

    if (!isEntryId(raw)) {
      const hit = await this.#findByKey(key)
      if (hit !== undefined) return hit
    } else {
      const state = await this.stateOf(raw)
      if (state !== undefined && isResident(state)) {
        return { id: raw, state, duplicate: true }
      }
      if (!stale) return { id: raw, state, duplicate: true }
    }

    await truncateDurable(seen)
    return undefined
  }

  async #findByKey(key: string): Promise<Enqueued | undefined> {
    const { entries } = await this.list()
    for (const each of entries) {
      if (each.dedupeKey !== key) continue
      const state = await this.stateOf(each.id)
      if (state !== undefined && isResident(state)) return { id: each.id, state, duplicate: true }
    }
    return undefined
  }

  /** 同盘 `rename`，目标已存在即冲突；Windows 上被杀软/索引器短暂占用时重试。 */
  async #move(id: string, from: QueueState | 'tmp', to: QueueState): Promise<string> {
    const source =
      from === 'tmp' ? join(tmpRoot(this.dataRoot), id) : entryDir(this.dataRoot, from, id)
    const target = entryDir(this.dataRoot, to, id)
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(source, target)
        await syncDir(stateRoot(this.dataRoot, to))
        return target
      } catch (error) {
        const code = codeOf(error)
        if (code === 'ENOENT') throw new QueueError('queue-missing', `${id} 不在 ${from}/`)
        const retriable = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES'
        if (retriable && attempt < MOVE_RETRIES) {
          await sleep(20 * (attempt + 1))
          continue
        }
        if (await exists(target)) throw new QueueError('queue-conflict', `${id} 已经在 ${to}/`)
        throw error
      }
    }
  }
}

export const isQueueState = (raw: string): raw is QueueState =>
  (QUEUE_STATES as readonly string[]).includes(raw)

export const eventKinds = (events: readonly QueueEvent[]): EventKind[] =>
  events.map((event) => event.kind)
