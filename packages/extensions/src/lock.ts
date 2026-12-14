import { isExtensionName } from '@wh/contracts'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'

import { ExtensionError } from './errors.ts'
import { extensionsRoot, lockFile, LOCK_FILE, type ExtensionKind } from './layout.ts'
import type { ExtensionSource, ExtensionState, LockEntry, LockFile } from './types.ts'

const STATES: readonly ExtensionState[] = [
  'installed',
  'disabled',
  'quarantined',
  'drift',
  'residue',
]

const SHA = /^[0-9a-f]{64}$/

const isRecord = (raw: unknown): raw is Record<string, unknown> =>
  typeof raw === 'object' && raw !== null && !Array.isArray(raw)

const source = (raw: unknown): ExtensionSource => {
  if (!isRecord(raw)) throw new ExtensionError('extension-corrupt', 'lock 条目的 source 不是对象')
  if (raw['kind'] === 'local' && typeof raw['path'] === 'string') {
    return { kind: 'local', path: raw['path'] }
  }
  if (
    raw['kind'] === 'npm' &&
    typeof raw['spec'] === 'string' &&
    typeof raw['integrity'] === 'string'
  ) {
    return { kind: 'npm', spec: raw['spec'], integrity: raw['integrity'] }
  }
  throw new ExtensionError('extension-corrupt', `不认识的 source：${JSON.stringify(raw)}`)
}

const entry = (raw: unknown, name: string): LockEntry => {
  if (!isRecord(raw)) throw new ExtensionError('extension-corrupt', `lock 条目 ${name} 不是对象`)
  const version = raw['version']
  const treeSha = raw['treeSha']
  const installedAt = raw['installedAt']
  if (typeof version !== 'string')
    throw new ExtensionError('extension-corrupt', `${name} 缺 version`)
  if (typeof treeSha !== 'string' || !SHA.test(treeSha)) {
    throw new ExtensionError('extension-corrupt', `${name} 的 treeSha 不是 64 位小写十六进制`)
  }
  if (typeof installedAt !== 'number' || !Number.isFinite(installedAt)) {
    throw new ExtensionError('extension-corrupt', `${name} 的 installedAt 不是数字`)
  }
  const state = raw['state']
  if (state !== undefined && !(STATES as readonly unknown[]).includes(state)) {
    throw new ExtensionError('extension-corrupt', `${name} 的 state 不认识：${String(state)}`)
  }
  return {
    version,
    treeSha,
    source: source(raw['source']),
    installedAt,
    enabled: raw['enabled'] !== false,
    ...(state === undefined ? {} : { state: state as ExtensionState }),
  }
}

export function parseLock(text: string, kind: ExtensionKind): LockFile {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (error) {
    throw new ExtensionError(
      'extension-corrupt',
      `${kind} lock.json 不是合法 JSON：${(error as Error).message}`,
    )
  }
  if (!isRecord(raw)) throw new ExtensionError('extension-corrupt', 'lock.json 顶层必须是对象')
  const out: Record<string, LockEntry> = {}
  for (const [name, value] of Object.entries(raw)) {
    if (!isExtensionName(name)) {
      throw new ExtensionError('extension-corrupt', `lock.json 里的名字不合法：${name}`)
    }
    out[name] = entry(value, name)
  }
  return out
}

export async function readLock(dataRoot: string, kind: ExtensionKind): Promise<LockFile> {
  const text = await readFile(lockFile(dataRoot, kind), 'utf8').catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '{}'
    throw error
  })
  return parseLock(text, kind)
}

let seq = 0

/**
 * 读—改—写临时文件—`rename`，同数据根按进程内队列串行。
 * 没有跨进程文件锁：与 ADR 一致，写入口只应当有 CLI 与宿主。
 */
export async function writeLock(
  dataRoot: string,
  kind: ExtensionKind,
  lock: LockFile,
): Promise<void> {
  const dir = extensionsRoot(dataRoot, kind)
  await mkdir(dir, { recursive: true })
  const target = join(dir, LOCK_FILE)
  const tmp = join(dir, `.${LOCK_FILE}.${process.pid}.${++seq}.tmp`)
  const text = `${JSON.stringify(lock, null, 2)}\n`
  const handle = await open(tmp, 'wx')
  try {
    await handle.writeFile(text, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  try {
    await rename(tmp, target)
  } catch (error) {
    await rm(tmp, { force: true })
    throw error
  }
}

const queues = new Map<string, Promise<unknown>>()

/** 一次安装/卸载从读 lock 到写完独占；不同数据根互不影响。 */
export async function mutateLock<T>(
  dataRoot: string,
  kind: ExtensionKind,
  fn: (lock: LockFile) => Promise<T>,
): Promise<T> {
  const key = `${dataRoot}\0${kind}`
  const previous = queues.get(key) ?? Promise.resolve()
  const run = previous.then(async () => {
    const lock = await readLock(dataRoot, kind)
    return fn(lock)
  })
  const tail = run.then(
    () => undefined,
    () => undefined,
  )
  queues.set(key, tail)
  try {
    return await run
  } finally {
    if (queues.get(key) === tail) queues.delete(key)
  }
}
