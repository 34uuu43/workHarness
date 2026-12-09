import { execFile } from 'node:child_process'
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

/** 恢复继承来的权限。归档/拷走之前必须调，否则目标机 SID 对不上。 */
export async function resetTree(dir: string): Promise<void> {
  if (!WIN()) return
  await acl([dir, '/reset', '/t', '/c', '/q'])
}

export const aclCapability = (): 'ntfs' | 'none' => (WIN() ? 'ntfs' : 'none')
