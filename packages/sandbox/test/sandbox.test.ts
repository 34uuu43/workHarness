import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { aclCapability, readOnly, resetTree, writable } from '../src/acl.ts'
import { fenceCapability, fenceSpawnOptions, openFence } from '../src/fence.ts'
import { nativeJob } from '../src/native.ts'

const win = process.platform === 'win32'
const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await resetTree(root).catch(() => {})
    await rm(root, { recursive: true, force: true }).catch(() => {})
  }
})

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const waitFor = async (check: () => boolean, ms = 8000): Promise<void> => {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error('等待超时')
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

const workspace = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'wh-sandbox-'))
  roots.push(root)
  return root
}

describe('围栏', () => {
  it('Windows 上有原生 job 绑定，能力自检报 job', () => {
    if (!win) return
    expect(nativeJob()).not.toBeNull()
    expect(fenceCapability()).toBe('job')
  })

  it('job 连同孙进程一起杀，不留孤儿', async () => {
    if (!win || nativeJob() === null) return
    const root = await workspace()
    const pidFile = join(root, 'grandchild.pid')
    const fence = openFence({ memoryBytes: 256 * 1024 * 1024, maxProcesses: 8 })
    const child = spawn(
      process.execPath,
      [
        '-e',
        `const {spawn}=require('node:child_process');const fs=require('node:fs');const c=spawn(process.execPath,['-e','setTimeout(()=>{},60000)'],{stdio:'ignore'});fs.writeFileSync(${JSON.stringify(pidFile)},String(c.pid));setTimeout(()=>{},60000)`,
      ],
      { ...fenceSpawnOptions(), stdio: 'ignore' },
    )
    fence.assign(child.pid!)
    await waitFor(() => existsSync(pidFile))
    const grandchild = Number(await readFile(pidFile, 'utf8'))
    expect(alive(grandchild)).toBe(true)

    await fence.kill()
    await waitFor(() => !alive(grandchild) && !alive(child.pid!))
    expect(fence.alive).toBe(false)
    await fence.close()
  })

  it('kill 幂等', async () => {
    if (!win || nativeJob() === null) return
    const fence = openFence()
    await fence.kill()
    await fence.kill()
    await fence.close()
    expect(fence.alive).toBe(false)
  })
})

describe('ACL 写保护', () => {
  it('只读目录写不进，reset 后恢复', async () => {
    if (!win || aclCapability() !== 'ntfs') return
    const root = await workspace()
    const file = join(root, 'a.txt')
    await writeFile(file, 'one', 'utf8')
    await readOnly(root)

    await expect(writeFile(file, 'two', 'utf8')).rejects.toMatchObject({
      code: expect.stringMatching(/EACCES|EPERM/),
    })
    await expect(writeFile(join(root, 'b.txt'), 'x', 'utf8')).rejects.toMatchObject({
      code: expect.stringMatching(/EACCES|EPERM/),
    })

    await resetTree(root)
    await writeFile(file, 'three', 'utf8')
    expect(await readFile(file, 'utf8')).toBe('three')
  })

  it('可写目录照常写', async () => {
    if (!win || aclCapability() !== 'ntfs') return
    const root = await workspace()
    const dir = join(root, 'out')
    await mkdir(dir)
    await writable(dir)
    await writeFile(join(dir, 'x.txt'), 'ok', 'utf8')
  })

  it('只读之后 writable 能把写权限还回来（同一 run 重跑 out 的前提）', async () => {
    if (!win || aclCapability() !== 'ntfs') return
    const root = await workspace()
    const dir = join(root, 'out')
    await mkdir(dir)
    const file = join(dir, 'summary.md')
    await writeFile(file, 'one', 'utf8')

    await readOnly(dir)
    await expect(writeFile(file, 'two', 'utf8')).rejects.toMatchObject({
      code: expect.stringMatching(/EACCES|EPERM/),
    })

    await writable(dir)
    await writeFile(file, 'two', 'utf8')
    await writeFile(join(dir, 'extra.md'), 'x', 'utf8')
    expect(await readFile(file, 'utf8')).toBe('two')
  })
})
