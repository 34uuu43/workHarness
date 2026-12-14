import { execFile } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, resolve, sep } from 'node:path'

import { ExtensionError } from './errors.ts'
import type { PluginPermission } from './types.ts'

export interface ExecResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

/** 插件拿到的 `wh.*` 口子。权限只有声明，这里按声明决定给不给。 */
export interface PluginWh {
  readonly dataRoot: string
  readonly dir: string
  readonly fs: {
    read(rel: string): Promise<Buffer>
    write(rel: string, data: string | Buffer): Promise<void>
  }
  fetch(input: string, init?: RequestInit): Promise<Response>
  exec(
    cmd: string,
    args: readonly string[],
    opts?: { cwd?: string },
  ): Promise<{ code: number; stdout: string; stderr: string }>
  env(name: string): string | undefined
}

export interface WhOptions {
  readonly dataRoot: string
  readonly dir: string
  readonly permissions: ReadonlySet<PluginPermission>
  readonly env?: NodeJS.ProcessEnv
  readonly fetchImpl?: typeof fetch
}

const deny = (what: string): never => {
  throw new ExtensionError('permission-denied', `EACCES：manifest 没声明 ${what}`)
}

/** 只接受插件目录内的相对路径；`..` 逃逸与绝对路径都拒。 */
export function inside(root: string, rel: string): string {
  if (isAbsolute(rel)) {
    throw new ExtensionError('permission-denied', `只接受相对插件目录的路径：${rel}`)
  }
  const target = resolve(root, rel)
  if (target !== root && !target.startsWith(`${root}${sep}`)) {
    throw new ExtensionError('permission-denied', `路径逃出插件目录：${rel}`)
  }
  return target
}

/**
 * 按 `permissions` 装配 `wh.*`。没声明的口子调用时抛 `permission-denied`，
 * 不是返回 undefined 让人猜。`wh.fs` 只落在插件自己目录内。
 */
export function createWh(options: WhOptions): PluginWh {
  const { dataRoot, dir, permissions } = options
  const env = options.env ?? process.env
  const fetchImpl = options.fetchImpl ?? fetch

  const need = (permission: PluginPermission): void => {
    if (!permissions.has(permission)) deny(permission)
  }

  return {
    dataRoot,
    dir,
    fs: {
      async read(rel: string): Promise<Buffer> {
        need('fs:read')
        return readFile(inside(dir, rel))
      },
      async write(rel: string, data: string | Buffer): Promise<void> {
        need('fs:write')
        const target = inside(dir, rel)
        await mkdir(dirname(target), { recursive: true })
        await writeFile(target, data)
      },
    },
    async fetch(input: string, init?: RequestInit): Promise<Response> {
      need('net')
      return fetchImpl(input, init)
    },
    async exec(cmd: string, args: readonly string[], opts = {}): Promise<ExecResult> {
      need('exec')
      return new Promise((settle, reject) => {
        execFile(
          cmd,
          [...args],
          {
            cwd: opts.cwd ?? dir,
            env,
            windowsHide: true,
            maxBuffer: 8 * 1024 * 1024,
          },
          (error, stdout, stderr) => {
            const code = (error as (Error & { code?: unknown }) | null)?.code
            if (error !== null && typeof code !== 'number') {
              reject(error)
              return
            }
            settle({ code: typeof code === 'number' ? code : 0, stdout, stderr })
          },
        )
      })
    },
    env(name: string): string | undefined {
      need('env')
      return env[name]
    },
  }
}
