import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

/**
 * 用真 `opencode debug skill` 核对注入形状，零 token、不连网。
 * 没装 opencode 就整组跳过（托管 runner 上通常没有）。
 */
const available = (() => {
  const probe = spawnSync('opencode', ['--version'], { shell: true, encoding: 'utf8' })
  return probe.status === 0 && `${probe.stdout}`.trim() !== ''
})()

const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

const temp = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'wh-skill-'))
  roots.push(root)
  return root
}

const skillDir = async (root: string, name: string): Promise<string> => {
  const dir = join(root, 'skills', name)
  await mkdir(dir, { recursive: true })
  await writeFile(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: 探针 skill\n---\n\n正文\n`,
    'utf8',
  )
  return dir
}

/** 按执行器的写法铺一份节点配置：`skills` 是绝对目录数组。 */
const debug = async (dirs: readonly string[]): Promise<string> => {
  const agent = await temp()
  await writeFile(
    join(agent, 'opencode.json'),
    JSON.stringify({ $schema: 'https://opencode.ai/config.json', skills: dirs }),
    'utf8',
  )
  const run = spawnSync('opencode', ['debug', 'skill'], {
    shell: true,
    encoding: 'utf8',
    env: { ...process.env, OPENCODE_CONFIG_DIR: agent },
  })
  expect(run.status, `${run.stderr}`).toBe(0)
  return `${run.stdout}`
}

describe.skipIf(!available)('真 opencode 认这份注入', () => {
  it('挂上的 skill 会被列出来', async () => {
    const root = await temp()
    const dir = await skillDir(root, 'probe-skill')
    expect(await debug([dir])).toContain('probe-skill')
  }, 60_000)

  it('路径写错就只剩内建的，探针名字不出现', async () => {
    const root = await temp()
    await skillDir(root, 'probe-skill')
    expect(await debug([join(root, 'skills', 'nope')])).not.toContain('probe-skill')
  }, 60_000)
})
