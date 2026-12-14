import { isExtensionName } from '@wh/contracts'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'

import { ExtensionError } from './errors.ts'
import { extensionsRoot } from './layout.ts'

/**
 * 故障计数窗口与阈值：`FAULT_WINDOW_MS` 内满 `FAULT_LIMIT` 次即隔离。
 * 计数按时间戳存，窗口随时间滑动，不需要定时清。
 */
export const FAULT_WINDOW_MS = 10 * 60_000
export const FAULT_LIMIT = 3
export const STATE_FILE = 'state.json'

export interface FaultLog {
  readonly faults: number[]
  readonly quarantinedAt?: number
}

export type PluginStateFile = Record<string, FaultLog>

const isRecord = (raw: unknown): raw is Record<string, unknown> =>
  typeof raw === 'object' && raw !== null && !Array.isArray(raw)

/** 坏条目按空算：熔断状态丢了最多多启动一次，不值得挡住开机。 */
function entry(raw: unknown): FaultLog {
  if (!isRecord(raw)) return { faults: [] }
  const faults = Array.isArray(raw['faults'])
    ? raw['faults'].filter(
        (value): value is number => typeof value === 'number' && Number.isFinite(value),
      )
    : []
  const quarantinedAt = raw['quarantinedAt']
  return typeof quarantinedAt === 'number' && Number.isFinite(quarantinedAt)
    ? { faults: faults.sort((a, b) => a - b), quarantinedAt }
    : { faults: faults.sort((a, b) => a - b) }
}

export function parseState(text: string): PluginStateFile {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return {}
  }
  if (!isRecord(raw)) return {}
  const out: PluginStateFile = {}
  for (const [name, value] of Object.entries(raw)) {
    if (isExtensionName(name)) out[name] = entry(value)
  }
  return out
}

export async function readState(dataRoot: string): Promise<PluginStateFile> {
  const text = await readFile(join(extensionsRoot(dataRoot, 'plugin'), STATE_FILE), 'utf8').catch(
    (error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '{}'
      throw error
    },
  )
  return parseState(text)
}

let seq = 0

export async function writeState(dataRoot: string, state: PluginStateFile): Promise<void> {
  const dir = extensionsRoot(dataRoot, 'plugin')
  const target = join(dir, STATE_FILE)
  const text = `${JSON.stringify(state, null, 2)}\n`
  // 目录可能被卸载/清理同时删掉；重来一次，别把一笔计数丢在 ENOTDIR 里。
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await mkdir(dir, { recursive: true })
    const tmp = join(dir, `.${STATE_FILE}.${process.pid}.${++seq}.tmp`)
    const handle = await open(tmp, 'wx')
    try {
      await handle.writeFile(text, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    try {
      await rename(tmp, target)
      return
    } catch (error) {
      await rm(tmp, { force: true })
      if (attempt === 1) throw error
    }
  }
}

/** 只留窗口内的时刻；窗口外的旧故障不再压着插件。 */
export function liveFaults(
  faults: readonly number[],
  now: number,
  windowMs: number = FAULT_WINDOW_MS,
): number[] {
  return faults.filter((at) => at > now - windowMs && at <= now).sort((a, b) => a - b)
}

export interface FaultResult {
  readonly faults: number
  readonly quarantined: boolean
  /** 本次正好跨过阈值。 */
  readonly justQuarantined: boolean
}

/** 算上这一次之后的状态；隔离后时间戳不再参与，重置才清。 */
export function applyFault(
  log: FaultLog,
  now: number,
  options: { windowMs?: number; limit?: number } = {},
): { log: FaultLog; result: FaultResult } {
  if (log.quarantinedAt !== undefined) {
    return { log, result: { faults: log.faults.length, quarantined: true, justQuarantined: false } }
  }
  const limit = options.limit ?? FAULT_LIMIT
  const faults = [...liveFaults(log.faults, now, options.windowMs), now]
  if (faults.length >= limit) {
    return {
      log: { faults, quarantinedAt: now },
      result: { faults: faults.length, quarantined: true, justQuarantined: true },
    }
  }
  return {
    log: { faults },
    result: { faults: faults.length, quarantined: false, justQuarantined: false },
  }
}

const queues = new Map<string, Promise<unknown>>()

/** 读—改—写串行；state 与 lock 各用各的队列。 */
async function mutateState<T>(
  dataRoot: string,
  fn: (state: PluginStateFile) => Promise<T> | T,
): Promise<T> {
  const previous = queues.get(dataRoot) ?? Promise.resolve()
  const run = previous.then(async () => {
    const state = await readState(dataRoot)
    const result = await fn(state)
    await writeState(dataRoot, state)
    return result
  })
  const tail = run.then(
    () => undefined,
    () => undefined,
  )
  queues.set(dataRoot, tail)
  try {
    return await run
  } finally {
    if (queues.get(dataRoot) === tail) queues.delete(dataRoot)
  }
}

export async function noteFault(
  dataRoot: string,
  name: string,
  now: number = Date.now(),
  options: { windowMs?: number; limit?: number } = {},
): Promise<FaultResult> {
  return mutateState(dataRoot, (state) => {
    const outcome = applyFault(state[name] ?? { faults: [] }, now, options)
    state[name] = outcome.log
    return outcome.result
  })
}

/** `--reset`：清计数与隔离时间；条目本身留着。 */
export async function clearFaults(dataRoot: string, name: string): Promise<void> {
  await mutateState(dataRoot, (state) => {
    state[name] = { faults: [] }
  })
}

/** 卸载后清掉状态；隔离标记不留给下一次同名安装。 */
export async function forgetFaults(dataRoot: string, name: string): Promise<void> {
  await mutateState(dataRoot, (state) => {
    delete state[name]
  })
}

export function quarantinedAt(state: PluginStateFile, name: string): number | undefined {
  return state[name]?.quarantinedAt
}

export { ExtensionError as StateError }
