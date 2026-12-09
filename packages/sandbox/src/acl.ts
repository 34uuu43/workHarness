import { execFile } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { promisify } from 'node:util'

const run = promisify(execFile)

/**
 * NTFS 写保护。**只管写，不管读**：`cat ../x` 在 I2 下照样读得到，这是明说的洞（ADR-0007 §6）。
 *
 * 只用 DENY 的写位 `(WD,AD,DC)`，不 DENY `F` —— `F` 会把 owner 的删除和改属性一起锁死，
 * 宿主自己收产物就写不进去了。
 */
export class AclError extends Error {
  readonly code = 'acl-failed'
  constructor(
    readonly action: string,
    readonly detail: string,
  ) {
    super(`icacls ${action} 失败：${detail.trim()}`)
    this.name = 'AclError'
  }
}

const DENY_WRITE = '(OI)(CI)(WD,AD,DC)'
/**
 * 只封目录自己，不带 `(OI)(CI)`：子目录已有/将来建立的 ACE 不受影响。
 * 封的是"能不能在里层加/删条目"，正是挡住 agent 伪造兄弟节点的位。
 */
const DENY_ENTRIES = '(WD,AD,DC)'
const GRANT_MODIFY = '(OI)(CI)(M)'
const GRANT_READ = '(OI)(CI)(RX)'

let sidCache: string | null = null

/** 当前用户 SID。ACL 用 SID 不用用户名，免得换机器/改显示名后失配。 */
export async function currentSid(): Promise<string> {
  if (sidCache !== null) return sidCache
  const { stdout } = await run('whoami', ['/user', '/fo', 'csv', '/nh'], { windowsHide: true })
  const sid = /S-1-[0-9-]+/.exec(stdout)?.[0]
  if (sid === undefined) throw new AclError('whoami', '拿不到当前用户 SID')
  sidCache = sid
  return sid
}

const acl = async (args: readonly string[]): Promise<void> => {
  try {
    await run('icacls', [...args], { windowsHide: true })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new AclError(args[args.length - 1] ?? '?', detail)
  }
}

const WIN = (): boolean => process.platform === 'win32'

/** 只读：能遍历、能读，不能写、不能加子项、不能删子项。 */
export async function readOnly(dir: string): Promise<void> {
  if (!WIN()) return
  const sid = await currentSid()
  await acl([dir, '/grant', `*${sid}:${GRANT_READ}`])
  await acl([dir, '/deny', `*${sid}:${DENY_WRITE}`])
}

/** 可写：`out/`、`work/` 用。 */
export async function writable(dir: string): Promise<void> {
  if (!WIN()) return
  const sid = await currentSid()
  await acl([dir, '/grant', `*${sid}:${GRANT_MODIFY}`])
}

/**
 * 封住目录自己：里面的条目不能再加、不能再删。`cas/`、`nodes/` 这类父目录用，
 * 免得 agent 在 store 里塞自己的文件、或在 `nodes/` 下伪造 sibling。
 *
 * 不带继承位是刻意的：`nodes/web/` 既是节点目录又是它子节点的父目录，
 * 若把 DENY 继承下去，宿主自己就建不了 `nodes/web/<child>` 了。
 */
export async function seal(dir: string): Promise<void> {
  if (!WIN()) return
  const sid = await currentSid()
  await mkdir(dir, { recursive: true })
  // 先摘旧的：同一目录可能被 seal 过多次（每次 run 都封一次），别让 DENY 叠加。
  await acl([dir, '/remove:d', `*${sid}`])
  await acl([dir, '/deny', `*${sid}:${DENY_ENTRIES}`])
}

/** 摘掉 seal。DENY 一摘，owner 的继承权限就回来了，不用再单独 grant。 */
export async function unseal(dir: string): Promise<void> {
  if (!WIN()) return
  const sid = await currentSid()
  await mkdir(dir, { recursive: true })
  await acl([dir, '/remove:d', `*${sid}`])
}

const windows = new Map<string, Promise<unknown>>()

/**
 * 宿主自己要往"平时封住的"目录里建东西，就短暂开个口子。
 * 同一目录的窗口必须串行：A 关上的时候 B 可能还在写。
 */
export async function withWritableDir<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  if (!WIN()) return fn()
  const previous = windows.get(dir) ?? Promise.resolve()
  const next = previous.then(async () => {
    await unseal(dir)
    try {
      return await fn()
    } finally {
      await seal(dir).catch(() => {})
    }
  })
  const tail = next.catch(() => {})
  windows.set(dir, tail)
  void tail.finally(() => {
    if (windows.get(dir) === tail) windows.delete(dir)
  })
  return next
}

/** 恢复继承来的权限。归档/拷走之前必须调，否则目标机 SID 对不上。 */
export async function resetTree(dir: string): Promise<void> {
  if (!WIN()) return
  await acl([dir, '/reset', '/t', '/c', '/q'])
}

export const aclCapability = (): 'ntfs' | 'none' => (WIN() ? 'ntfs' : 'none')
