import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'

import { ExtensionError } from './errors.ts'

/** 目录嵌套上限；插件目录不放工程，超过基本是放错了。 */
const MAX_DEPTH = 16

const digestFile = (file: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    createReadStream(file)
      .on('error', reject)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')))
  })

const walk = async (root: string, dir: string, depth: number, out: string[]): Promise<void> => {
  if (depth > MAX_DEPTH) {
    throw new ExtensionError('extension-bad-manifest', `目录嵌套超过 ${MAX_DEPTH} 层：${dir}`)
  }
  const names = await readdir(dir).catch((error: unknown) => {
    throw new ExtensionError('extension-source', `读不到目录 ${dir}：${(error as Error).message}`)
  })
  for (const name of names.sort()) {
    const full = join(dir, name)
    const info = await stat(full)
    if (info.isDirectory()) {
      await walk(root, full, depth + 1, out)
      continue
    }
    if (!info.isFile()) {
      throw new ExtensionError('extension-bad-manifest', `不是普通文件：${full}`)
    }
    out.push(relative(root, full).split(sep).join('/'))
  }
}

export interface TreeHash {
  readonly sha256: string
  readonly files: number
  readonly bytes: number
}

/**
 * 整目录哈希：相对路径排序后逐行喂 `path\0size\0sha256`。
 * 名字、大小、内容任一处变化都会改哈希；只算普通文件，符号链接按目标算。
 */
export async function treeHash(root: string): Promise<TreeHash> {
  const names: string[] = []
  await walk(root, root, 0, names)
  names.sort()
  const hash = createHash('sha256')
  let bytes = 0
  for (const name of names) {
    const info = await stat(join(root, name))
    bytes += info.size
    hash.update(`${name}\0${info.size}\0${await digestFile(join(root, name))}\n`)
  }
  return { sha256: hash.digest('hex'), files: names.length, bytes }
}

export const shortSha = (sha: string): string => sha.slice(0, 12)
