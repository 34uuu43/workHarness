import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { report } from '@wh/platform'
import type { PlatformInfo } from '@wh/platform'
import { detect, resolveHome } from '@wh/platform'

export interface DoctorReport {
  readonly ok: boolean
  readonly lines: readonly string[]
  readonly problems: readonly string[]
}

/** 只读诊断：内核版本、平台矩阵、安装根、已注册执行器、锁定的 dsh 包。 */
export async function doctor(
  info: PlatformInfo = detect(process.platform, process.arch),
): Promise<DoctorReport> {
  const problems: string[] = []
  const lines: string[] = []

  lines.push(`node ${process.version}`)
  lines.push(`平台 ${info.key}`)

  try {
    lines.push(report(info))
  } catch (error) {
    problems.push((error as Error).message)
  }

  // dsh-native 还没实现（M5）；arm64 上矩阵是 needs-verify / no，先明确说关着。
  if (info.key === 'linux-arm64' || info.key === 'win32-arm64') {
    lines.push('dsh-native：关闭（arm64 未验，M5 再谈）')
  }

  try {
    const home = resolveHome()
    lines.push(`安装根 ${home.home}${home.installed ? '' : '（源码直跑）'}`)
    lines.push(`数据根 ${home.data}`)
    lines.push(`图目录 ${home.graphs}`)
  } catch (error) {
    problems.push((error as Error).message)
  }

  if (Number(process.versions.node.split('.')[0]) < 22) {
    problems.push('需要 Node >= 22')
  }

  try {
    const pkg = JSON.parse(await readFile(join(resolveHome().app, 'package.json'), 'utf8')) as {
      version?: string
      dependencies?: Record<string, string>
    }
    lines.push(`harness ${pkg.version ?? '0.0.0'}`)
    const locked = Object.entries(pkg.dependencies ?? {})
      .filter(([name]) => name.startsWith('@deepseek-ai/'))
      .map(([name, spec]) => `${name}@${spec}`)
    lines.push(locked.length > 0 ? `锁定 dsh 包：${locked.join('、')}` : '锁定 dsh 包：无')
  } catch (error) {
    problems.push(`读不到 package.json：${(error as Error).message}`)
  }

  lines.push('执行器：未接入（M1）')

  return { ok: problems.length === 0, lines, problems }
}
