import { cp, mkdir, rename, rm, stat } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { resetTree } from '@wh/sandbox'

import { ExtensionError, describeKind, sameSource } from './errors.ts'
import {
  OLD_PREFIX,
  TMP_PREFIX,
  extensionRoot,
  extensionsRoot,
  type ExtensionKind,
} from './layout.ts'
import { mutateLock, readLock, writeLock } from './lock.ts'
import { clearFaults, forgetFaults, quarantinedAt, readState } from './state.ts'
import { treeHash, type TreeHash } from './hash.ts'
import { readManifest } from './manifest.ts'
import { parseNpmSpec, packageVersion, resolveSource } from './source.ts'
import type { InstalledExtension, LockEntry, PluginManifest, SkillFile } from './types.ts'

export interface InstallOptions {
  readonly dataRoot: string
  readonly kind: ExtensionKind
  readonly name: string
  /** 本地目录来源（绝对路径或相对 cwd）。与 `npm` 二选一。 */
  readonly path?: string
  /** npm 精确来源 `name@1.2.3`。与 `path` 二选一。 */
  readonly npm?: string
  /** 内容或来源变了也重钉。 */
  readonly allowDrift?: boolean
  readonly registry?: string
  readonly now?: number
}

export interface InstallResult {
  readonly name: string
  readonly version: string
  readonly treeSha: string
  /** 同一来源、同一哈希，没有第二份拷贝。 */
  readonly duplicate: boolean
  /** 重钉（内容或来源变了，且放行）。 */
  readonly repinned: boolean
}

const exists = async (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  )

async function swap(stage: string, target: string): Promise<void> {
  const root = join(target, '..')
  const backup = join(root, `${OLD_PREFIX}${randomUUID().slice(0, 8)}`)
  const had = await exists(target)
  if (had) await rename(target, backup)
  try {
    await rename(stage, target)
  } catch (error) {
    if (had) await rename(backup, target).catch(() => undefined)
    throw error
  }
  if (had) await rm(backup, { recursive: true, force: true })
}

/**
 * 安装一个插件或 skill：校验来源与清单、算目录哈希、拷进安装根、写 lock。
 * 全程不执行插件代码。
 *
 * 同一来源且哈希相同算重复安装，不产生第二份；内容或来源变了默认拒，
 * `allowDrift` 才重钉。
 */
export async function install(options: InstallOptions): Promise<InstallResult> {
  const { dataRoot, kind, name } = options
  const now = options.now ?? Date.now()
  if (name === 'wh' || name.startsWith('wh-')) {
    throw new ExtensionError('extension-bad-name', '`wh` 前缀保留给宿主')
  }

  const resolved = await resolveSource(
    kind,
    {
      ...(options.path === undefined ? {} : { path: options.path }),
      ...(options.npm === undefined ? {} : { npm: options.npm }),
    },
    options.registry,
  )
  try {
    const manifest = (await readManifest(kind, resolved.dir, name)) as PluginManifest | SkillFile
    if (resolved.source.kind === 'npm') {
      const spec = parseNpmSpec(resolved.source.spec)
      if (manifest.version !== spec.version) {
        throw new ExtensionError(
          'extension-bad-manifest',
          `清单版本 ${manifest.version} 与 npm 版本 ${spec.version} 不一致`,
        )
      }
      const packaged = await packageVersion(resolved.dir)
      if (packaged !== undefined && packaged !== spec.version) {
        throw new ExtensionError(
          'extension-bad-manifest',
          `package.json 版本 ${packaged} 与 npm 版本 ${spec.version} 不一致`,
        )
      }
    }

    const hash = await treeHash(resolved.dir)
    const target = extensionRoot(dataRoot, kind, name)
    const root = extensionsRoot(dataRoot, kind)

    return await mutateLock(dataRoot, kind, async (lock) => {
      const existing = lock[name]
      if (existing !== undefined) {
        const sameFrom = sameSource(existing.source, resolved.source)
        const sameTree = sameFrom && existing.treeSha === hash.sha256
        if (sameTree && (await exists(target))) {
          return {
            name,
            version: manifest.version,
            treeSha: hash.sha256,
            duplicate: true,
            repinned: false,
          }
        }
        if (!sameTree && options.allowDrift !== true) {
          const why = sameFrom
            ? `${describeKind(kind)} \`${name}\` 的内容与 lock 不符（${existing.treeSha.slice(0, 12)} → ${hash.sha256.slice(0, 12)}）`
            : `${describeKind(kind)} \`${name}\` 已用另一来源安装`
          throw new ExtensionError(
            sameFrom ? 'extension-drift' : 'extension-conflict',
            `${why}；确认后加 \`--allow-drift\` 重钉`,
          )
        }
      }

      await mkdir(root, { recursive: true })
      const stage = join(root, `${TMP_PREFIX}${name}-${randomUUID().slice(0, 8)}`)
      await cp(resolved.dir, stage, { recursive: true, verbatimSymlinks: true })
      try {
        await swap(stage, target)
      } catch (error) {
        await rm(stage, { recursive: true, force: true })
        throw error
      }

      const entry: LockEntry = {
        version: manifest.version,
        treeSha: hash.sha256,
        source: resolved.source,
        installedAt: now,
        enabled: true,
      }
      lock[name] = entry
      await writeLock(dataRoot, kind, lock)
      return {
        name,
        version: manifest.version,
        treeSha: hash.sha256,
        duplicate: false,
        repinned: existing !== undefined,
      }
    })
  } finally {
    await resolved.cleanup()
  }
}

/**
 * 列表：不执行插件代码，但会重算哈希，所以能如实报 `drift` 与 `residue`。
 * 有宿主之后 `installed` 才会细分出 `active` / `pending`。
 */
export async function list(dataRoot: string, kind: ExtensionKind): Promise<InstalledExtension[]> {
  const lock = await readLock(dataRoot, kind)
  const state = kind === 'plugin' ? await readState(dataRoot) : {}
  const names = Object.keys(lock).sort()
  const out: InstalledExtension[] = []
  for (const name of names) {
    const entry = lock[name]
    if (entry === undefined) continue
    const dir = extensionRoot(dataRoot, kind, name)
    if (!(await exists(dir))) {
      out.push({ name, kind, entry, state: 'residue' })
      continue
    }
    const hash: TreeHash | undefined = await treeHash(dir).catch(() => undefined)
    if (hash?.sha256 !== entry.treeSha) {
      out.push({ name, kind, entry, state: 'drift' })
      continue
    }
    if (!entry.enabled) {
      out.push({ name, kind, entry, state: 'disabled' })
      continue
    }
    if (kind === 'plugin' && quarantinedAt(state, name) !== undefined) {
      out.push({ name, kind, entry, state: 'quarantined' })
      continue
    }
    out.push({ name, kind, entry, state: entry.state ?? 'installed' })
  }
  return out
}

export interface RemoveResult {
  readonly name: string
  readonly version: string
  /** 残留说明；没有就是空数组。目录已删；有残留时 lock 条目改标 `residue` 留着。 */
  readonly notes: readonly string[]
  readonly residue: boolean
}

export interface RemoveOptions {
  /**
   * 先卸内存里的活体并返回残留断言结果（宿主给；CLI 无宿主时不给）。
   * 返回非空即按 `residue` 处理：条目留在 lock 里，让人看得见。
   */
  readonly detach?: (name: string) => Promise<readonly string[]>
}

/**
 * 卸载：先摘活体（有 `detach` 时），删目录，再落 lock。
 * 断言干净就删条目；有任何残留就把条目改标 `residue` 留着。
 */
export async function remove(
  dataRoot: string,
  kind: ExtensionKind,
  name: string,
  options: RemoveOptions = {},
): Promise<RemoveResult> {
  const target = extensionRoot(dataRoot, kind, name)
  return mutateLock(dataRoot, kind, async (lock) => {
    const entry = lock[name]
    if (entry === undefined) {
      throw new ExtensionError('extension-missing', `没有装${describeKind(kind)} \`${name}\``)
    }
    const notes: string[] = []
    if (options.detach !== undefined) notes.push(...(await options.detach(name)))
    if (!(await exists(target))) notes.push('目录已不在（按 residue 处理）')
    // skill 目录在注入时被设成只读；先还继承再删，否则 Windows 上删不掉。
    if (kind === 'skill') await resetTree(target).catch(() => undefined)
    await rm(target, { recursive: true, force: true })
    if (notes.length === 0) delete lock[name]
    else lock[name] = { ...entry, state: 'residue' }
    await writeLock(dataRoot, kind, lock)
    if (kind === 'plugin') await forgetFaults(dataRoot, name)
    return { name, version: entry.version, notes, residue: notes.length > 0 }
  })
}

export interface ToggleResult {
  readonly name: string
  readonly enabled: boolean
  /** 之前是否在隔离中。 */
  readonly wasQuarantined: boolean
  /** 计数是否被清掉。 */
  readonly reset: boolean
}

/**
 * 启停。隔离中的插件要 `reset` 才放行，否则提示先清计数；
 * 清单条目始终留着，锁定的哈希与来源不动。
 */
export async function setEnabled(
  dataRoot: string,
  kind: ExtensionKind,
  name: string,
  enabled: boolean,
  options: { reset?: boolean } = {},
): Promise<ToggleResult> {
  return mutateLock(dataRoot, kind, async (lock) => {
    const entry = lock[name]
    if (entry === undefined) {
      throw new ExtensionError('extension-missing', `没有装${describeKind(kind)} \`${name}\``)
    }
    const wasQuarantined =
      kind === 'plugin' && quarantinedAt(await readState(dataRoot), name) !== undefined
    if (wasQuarantined && options.reset !== true && enabled) {
      throw new ExtensionError(
        'plugin-quarantined',
        `${describeKind(kind)} \`${name}\` 在隔离中；加 \`--reset\` 清计数`,
      )
    }
    if (wasQuarantined && options.reset === true) await clearFaults(dataRoot, name)
    lock[name] = { ...entry, enabled }
    await writeLock(dataRoot, kind, lock)
    return { name, enabled, wasQuarantined, reset: wasQuarantined && options.reset === true }
  })
}
