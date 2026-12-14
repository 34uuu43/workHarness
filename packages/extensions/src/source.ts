import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'

import { ExtensionError } from './errors.ts'
import { STRICT_VERSION } from './manifest.ts'
import { manifestName, type ExtensionKind } from './layout.ts'
import type { ExtensionSource } from './types.ts'

const run = promisify(execFile)

const DEFAULT_REGISTRY = 'https://registry.npmjs.org'
const MAX_TARBALL_BYTES = 32 * 1024 * 1024
const FETCH_TIMEOUT_MS = 30_000

const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/

export interface NpmSpec {
  readonly name: string
  readonly version: string
}

/** `name@1.2.3`；`@latest`、范围符、不带版本都在这里拒。 */
export function parseNpmSpec(raw: string): NpmSpec {
  const text = raw.trim()
  const at = text.lastIndexOf('@')
  if (at <= 0) {
    throw new ExtensionError(
      'extension-latest',
      `npm 来源要写精确版本 \`name@1.2.3\`，不许 latest/范围符：${raw}`,
    )
  }
  const name = text.slice(0, at)
  const version = text.slice(at + 1)
  if (!PACKAGE_NAME.test(name)) {
    throw new ExtensionError('extension-source', `npm 包名不合法：${raw}`)
  }
  if (!STRICT_VERSION.test(version)) {
    throw new ExtensionError(
      'extension-latest',
      `npm 版本必须是精确 semver（不许 latest/^/~/x/*）：${version}`,
    )
  }
  return { name, version }
}

export interface ResolvedSource {
  readonly source: ExtensionSource
  readonly dir: string
  readonly cleanup: () => Promise<void>
}

const noop = async (): Promise<void> => undefined

async function resolveLocal(raw: string): Promise<ResolvedSource> {
  if (!isAbsolute(raw)) {
    throw new ExtensionError('extension-source', `本地来源要写绝对路径：${raw}`)
  }
  const path = raw
  const info = await stat(path).catch(() => {
    throw new ExtensionError('extension-source', `本地来源不存在：${path}`)
  })
  if (!info.isDirectory()) throw new ExtensionError('extension-source', `本地来源不是目录：${path}`)
  return { source: { kind: 'local', path }, dir: path, cleanup: noop }
}

const algo = (integrity: string): { name: string; expected: string } => {
  const at = integrity.indexOf('-')
  const name = integrity.slice(0, at)
  const expected = integrity.slice(at + 1)
  if (!['sha512', 'sha384', 'sha256', 'sha1'].includes(name) || expected === '') {
    throw new ExtensionError('extension-integrity', `integrity 形状不对：${integrity}`)
  }
  return { name, expected }
}

async function resolveNpm(
  raw: string,
  registry: string,
  kind: ExtensionKind,
): Promise<ResolvedSource> {
  const spec = parseNpmSpec(raw)
  const base = registry.replace(/\/+$/, '') || DEFAULT_REGISTRY
  const url = `${base}/${encodeURIComponent(spec.name)}/${encodeURIComponent(spec.version)}`
  const meta = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }).catch(
    (error: unknown) => {
      throw new ExtensionError(
        'extension-source',
        `连不上 registry（${url}）：${(error as Error).message}`,
      )
    },
  )
  if (!meta.ok) {
    throw new ExtensionError(
      'extension-source',
      `registry 没有 ${spec.name}@${spec.version}：${meta.status}`,
    )
  }
  const body = (await meta.json().catch(() => ({}))) as {
    version?: unknown
    dist?: { tarball?: unknown; integrity?: unknown }
  }
  if (body.version !== spec.version) {
    throw new ExtensionError('extension-source', `registry 返回的版本是 ${String(body.version)}`)
  }
  const tarball = body.dist?.tarball
  const integrity = body.dist?.integrity
  if (typeof tarball !== 'string' || typeof integrity !== 'string') {
    throw new ExtensionError(
      'extension-source',
      `${spec.name}@${spec.version} 的 dist 缺 tarball/integrity`,
    )
  }

  const download = await fetch(tarball, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }).catch(
    (error: unknown) => {
      throw new ExtensionError(
        'extension-source',
        `下载 ${tarball} 失败：${(error as Error).message}`,
      )
    },
  )
  if (!download.ok) throw new ExtensionError('extension-source', `下载失败：${download.status}`)
  const bytes = Buffer.from(await download.arrayBuffer())
  if (bytes.byteLength > MAX_TARBALL_BYTES) {
    throw new ExtensionError('extension-source', `包体超过 ${MAX_TARBALL_BYTES} 字节`)
  }
  const { name: hashName, expected } = algo(integrity)
  const actual = createHash(hashName).update(bytes).digest('base64')
  if (actual !== expected) {
    throw new ExtensionError('extension-integrity', `${spec.name}@${spec.version} integrity 不符`)
  }

  const work = await mkdtemp(join(tmpdir(), 'wh-ext-'))
  const cleanup = async (): Promise<void> => {
    await rm(work, { recursive: true, force: true })
  }
  try {
    const tar = join(work, 'package.tgz')
    await writeFile(tar, bytes)
    const unpacked = join(work, 'unpacked')
    await mkdir(unpacked)
    await run('tar', ['-xzf', tar, '-C', unpacked], { windowsHide: true }).catch(
      (error: unknown) => {
        throw new ExtensionError('extension-source', `解包失败：${(error as Error).message}`)
      },
    )
    const entries = await readdir(unpacked)
    // npm tarball 固定一层 `package/`；个别工具产出的包没有外层，按根处理。
    const top =
      entries.length === 1 && entries[0] !== undefined ? join(unpacked, entries[0]) : unpacked
    const dir = (await stat(top).catch(() => undefined))?.isDirectory() === true ? top : unpacked
    const manifest = join(dir, manifestName(kind))
    if (!(await stat(manifest).catch(() => undefined))?.isFile()) {
      throw new ExtensionError('extension-bad-manifest', `npm 包里没有 ${manifestName(kind)}`)
    }
    return {
      source: { kind: 'npm', spec: `${spec.name}@${spec.version}`, integrity },
      dir,
      cleanup,
    }
  } catch (error) {
    await cleanup()
    throw error
  }
}

export async function resolveSource(
  kind: ExtensionKind,
  input: { readonly path?: string; readonly npm?: string },
  registry = process.env['WH_NPM_REGISTRY'] ?? DEFAULT_REGISTRY,
): Promise<ResolvedSource> {
  const hasPath = input.path !== undefined && input.path.trim() !== ''
  const hasNpm = input.npm !== undefined && input.npm.trim() !== ''
  if (hasPath === hasNpm) {
    throw new ExtensionError(
      'extension-source',
      '来源要给且只给一个：`--path <目录>` 或 `--npm <name@1.2.3>`',
    )
  }
  return hasPath ? resolveLocal(input.path!.trim()) : resolveNpm(input.npm!.trim(), registry, kind)
}

/** 读 `package.json` 的 version（npm 用），与清单版本对照。 */
export async function packageVersion(dir: string): Promise<string | undefined> {
  const text = await readFile(join(dir, 'package.json'), 'utf8').catch(() => undefined)
  if (text === undefined) return undefined
  try {
    const raw = JSON.parse(text) as { version?: unknown }
    return typeof raw.version === 'string' ? raw.version : undefined
  } catch {
    return undefined
  }
}
