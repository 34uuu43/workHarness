import { skillName, type SkillRef } from '@wh/contracts'
import { stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { ExtensionError, type ExtensionCode } from './errors.ts'
import { list } from './install.ts'
import { SKILL_MANIFEST, extensionRoot } from './layout.ts'

const exists = async (path: string): Promise<boolean> =>
  stat(path).then(
    (info) => info.isFile() || info.isDirectory(),
    () => false,
  )

interface Problem {
  readonly code: ExtensionCode
  readonly message: string
}

/**
 * 把节点声明的 skill 名解析成 `SkillRef`。**全部在起会话之前**跑完：
 * 缺件、停用、隔离、漂移都在这里失败，不烧 token。
 *
 * 一次把问题收全再抛，别让人修一个再跑一次。状态判定直接复用 `list`
 * （目录在不在、哈希对不对、是否停用都由它算），这里只补一条清单文件。
 */
export async function resolveSkills(
  dataRoot: string,
  names: readonly string[],
): Promise<readonly SkillRef[]> {
  if (names.length === 0) return []
  const installed = new Map((await list(dataRoot, 'skill')).map((item) => [item.name, item]))

  const problems: Problem[] = []
  const refs: SkillRef[] = []
  const seen = new Set<string>()

  for (const name of names) {
    if (seen.has(name)) continue
    seen.add(name)

    const hit = installed.get(name)
    if (hit === undefined) {
      problems.push({ code: 'skill-not-found', message: `没有装 skill \`${name}\`` })
      continue
    }
    if (hit.state === 'disabled') {
      problems.push({ code: 'skill-not-found', message: `skill \`${name}\` 已停用` })
      continue
    }
    if (hit.state === 'quarantined') {
      problems.push({ code: 'skill-not-found', message: `skill \`${name}\` 在隔离中` })
      continue
    }
    if (hit.state === 'residue') {
      problems.push({ code: 'skill-drift', message: `skill \`${name}\` 的目录已不在` })
      continue
    }
    if (hit.state === 'drift') {
      problems.push({ code: 'skill-drift', message: `skill \`${name}\` 的内容与 lock 不符` })
      continue
    }

    const root = resolve(extensionRoot(dataRoot, 'skill', name))
    if (!(await exists(join(root, SKILL_MANIFEST)))) {
      problems.push({ code: 'skill-drift', message: `skill \`${name}\` 缺 ${SKILL_MANIFEST}` })
      continue
    }

    refs.push({ name: skillName(name), sha256: hit.entry.treeSha, root })
  }

  if (problems.length > 0) {
    // 漂移更能说明"装了但坏了"，有它就优先报它。
    const code = problems.find((item) => item.code === 'skill-drift')?.code ?? 'skill-not-found'
    throw new ExtensionError(code, problems.map((item) => item.message).join('；'))
  }
  return refs
}

export { skillSetSha } from '@wh/contracts'
