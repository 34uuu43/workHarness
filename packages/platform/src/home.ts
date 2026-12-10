import { existsSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 安装根与数据根。
 *
 * 安装包运行时由启动器设 `WH_HOME=<install>`；源码直跑时回落到仓库根，
 * 开发时的相对路径行为（`graphs/`、`data/` 都在仓库里）保持不变。
 */

export class BadHomeError extends Error {
  readonly code = 'bad-home'

  constructor(
    readonly home: string,
    why: string,
  ) {
    super(`WH_HOME 不可用：${home}（${why}）`)
    this.name = 'BadHomeError'
  }
}

export interface Home {
  /** 安装根：`app/` 与 `data/` 的父目录。 */
  readonly home: string
  /** 只读的应用程序目录。 */
  readonly app: string
  /** 可写的运行数据目录。 */
  readonly data: string
  /** 图定义目录（安装态指向 `data/graphs`，用户可改）。 */
  readonly graphs: string
  /** 是否来自安装包（`WH_HOME` 存在）。 */
  readonly installed: boolean
}

const REPO_NAME = 'workHarness'

/** 从本文件往上找仓库根；找不着就用 cwd。开发态只走这条路。 */
function repoRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url))
  for (let i = 0; i < 8; i += 1) {
    const pkgFile = join(dir, 'package.json')
    if (existsSync(pkgFile)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgFile, 'utf8')) as { name?: string }
        if (pkg.name === REPO_NAME) return dir
      } catch {
        // 坏 package.json 不致命，继续往上。
      }
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return resolve('.')
}

const absolute = (value: string | undefined, base: string): string | undefined =>
  value === undefined || value === '' ? undefined : resolve(base, value)

export function resolveHome(env: NodeJS.ProcessEnv = process.env): Home {
  const raw = env['WH_HOME']
  if (raw !== undefined && raw !== '') {
    const home = isAbsolute(raw) ? raw : resolve(raw)
    const app = join(home, 'app')
    if (!existsSync(app)) throw new BadHomeError(home, '缺 app/')
    const data = absolute(env['WH_DATA'], home) ?? join(home, 'data')
    return {
      home,
      app,
      data,
      graphs: absolute(env['WH_GRAPHS'], home) ?? join(data, 'graphs'),
      installed: true,
    }
  }

  const home = repoRoot()
  const data = absolute(env['WH_DATA'], home) ?? join(home, 'data')
  return {
    home,
    app: home,
    data,
    graphs: absolute(env['WH_GRAPHS'], home) ?? join(home, 'graphs'),
    installed: false,
  }
}
