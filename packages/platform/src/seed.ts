import { existsSync } from 'node:fs'
import { cp } from 'node:fs/promises'
import { join } from 'node:path'
import type { Home } from './home.ts'

/**
 * 安装后首次启动把随包参考图铺到 `data/graphs/_reference`。
 * 只在安装态做；已存在就不动（用户改过的不覆盖）。
 */
export async function seedGraphs(home: Home, log?: (line: string) => void): Promise<void> {
  if (!home.installed) return
  const from = join(home.app, 'graphs', '_reference')
  const to = join(home.graphs, '_reference')
  if (!existsSync(from) || existsSync(to)) return
  await cp(from, to, { recursive: true })
  log?.(`已把参考图铺到 ${to}`)
}
