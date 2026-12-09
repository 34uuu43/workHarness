import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { report } from '@wh/platform'
import type { PlatformInfo } from '@wh/platform'
import { detect } from '@wh/platform'

const ROOT_PKG = new URL('../../../package.json', import.meta.url)

export interface DoctorReport {
  readonly ok: boolean
  readonly lines: readonly string[]
  readonly problems: readonly string[]
}

/** 只读诊断：内核版本、平台矩阵、已注册执行器、锁定的 dsh 包。 */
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

  if (Number(process.versions.node.split('.')[0]) < 22) {
    problems.push('需要 Node >= 22')
  }

  try {
    const pkg = JSON.parse(await readFile(fileURLToPath(ROOT_PKG), 'utf8')) as {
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
