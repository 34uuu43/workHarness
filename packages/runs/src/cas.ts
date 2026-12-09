import { withWritableDir } from '@wh/sandbox'
import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'

export interface Blob {
  /** 小写 hex，内容即地址。 */
  readonly sha256: string
  readonly size: number
  /** 相对 CAS 根的路径，冻结进 pack.json，CAS 搬家不用改格式。 */
  readonly relPath: string
}

export class CasCorruptError extends Error {
  readonly code = 'artifact-corrupt'

  constructor(
    readonly sha256: string,
    reason: string,
  ) {
    super(`CAS 内容损坏 ${sha256}：${reason}`)
    this.name = 'CasCorruptError'
  }
}

export function hashOf(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** 由内容哈希拼出 CAS 内的相对路径；`pack.json` 里存的就是它。 */
export function blobOf(sha256: string, size: number): Blob {
  return { sha256, size, relPath: `cas/${sha256.slice(0, 2)}/${sha256}` }
}

/**
 * 内容寻址存储。写入永远 临时文件 + 原子改名，已存在即丢弃。
 * 读取必须重算哈希，对不上就是损坏，不猜。
 */
export class Cas {
  constructor(readonly root: string) {}

  pathOf(sha256: string): string {
    return join(this.root, sha256.slice(0, 2), sha256)
  }

  async put(bytes: Uint8Array): Promise<Blob> {
    const sha256 = hashOf(bytes)
    const target = this.pathOf(sha256)
    const blob = blobOf(sha256, bytes.byteLength)

    if (await this.has(sha256)) return blob

    // 只有新建分片目录才需要往封住的 `cas/` 里加条目；分片已存在时写文件本身不被封。
    const shard = dirname(target)
    const fresh = !(await stat(shard).then(
      () => true,
      () => false,
    ))
    const write = async (): Promise<void> => {
      await mkdir(shard, { recursive: true })
      const temp = `${target}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
      await writeFile(temp, bytes)
      try {
        await rename(temp, target)
      } catch (error) {
        // 并发下目标可能刚被写上；只要内容一致就算成功。
        await rm(temp, { force: true })
        if (!(await this.has(sha256))) throw error
      }
    }
    if (fresh) await withWritableDir(this.root, write)
    else await write()
    return blob
  }

  async get(blob: { sha256: string; size: number }): Promise<Buffer> {
    const bytes = await readFile(this.pathOf(blob.sha256)).catch(() => {
      throw new CasCorruptError(blob.sha256, '文件丢失')
    })
    if (bytes.byteLength !== blob.size) {
      throw new CasCorruptError(blob.sha256, `大小 ${bytes.byteLength} ≠ 记录 ${blob.size}`)
    }
    if (hashOf(bytes) !== blob.sha256) throw new CasCorruptError(blob.sha256, '哈希不符')
    return bytes
  }

  async has(sha256: string): Promise<boolean> {
    return stat(this.pathOf(sha256)).then(
      () => true,
      () => false,
    )
  }

  /** 校验一份相对路径确实是 CAS 内的 blob，防止 pack.json 被手改成 ../。 */
  resolve(relPath: string): string {
    const absolute = resolve(this.root, relPath)
    const back = relative(this.root, absolute)
    if (back.startsWith('..') || back.startsWith(sep)) {
      throw new CasCorruptError(relPath, '路径逃出 CAS 根')
    }
    return absolute
  }
}
