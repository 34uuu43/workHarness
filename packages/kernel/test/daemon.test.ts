import { graphId } from '@wh/contracts'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { daemonLock, Queue } from '@wh/queue'

let root = ''

function cli(data: string, ...args: string[]) {
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'packages/kernel/src/cli.ts', 'daemon', '--data', data, ...args],
    {
      cwd: process.cwd(),
      env: { ...process.env, WH_GRAPHS: join(root, 'graphs') },
      encoding: 'utf8',
    },
  )
  return { code: result.status, out: `${result.stdout}${result.stderr}` }
}

afterEach(async () => {
  if (root !== '') await rm(root, { recursive: true, force: true })
  root = ''
})

describe('daemon', () => {
  it('空队列 --once 直接退出 0', async () => {
    root = await mkdtemp(join(tmpdir(), 'wh-daemon-'))
    const run = cli(join(root, 'data'), '--once')
    expect(run.code).toBe(0)
    expect(run.out).toContain('daemon 退出')
    await expect(readFile(daemonLock(join(root, 'data')), 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })

  it('图文件不在就落死信并退出 1', async () => {
    root = await mkdtemp(join(tmpdir(), 'wh-daemon-'))
    const data = join(root, 'data')
    const queue = new Queue(data)
    const { id } = await queue.enqueue({
      graph: { id: graphId('ghost'), version: 1 },
      source: 'manual',
      dedupeKey: 'ghost#1',
    })

    const run = cli(data, '--once')
    expect(run.code).toBe(1)
    expect(run.out).toContain('图文件不在')

    const file = await queue.get(id)
    expect(file.state).toBe('dead')
    expect(file.events.at(-1)).toMatchObject({ kind: 'interrupted', reason: '图文件不在' })
  })

  it('陈旧锁（pid 不在）会被接管', async () => {
    root = await mkdtemp(join(tmpdir(), 'wh-daemon-'))
    const data = join(root, 'data')
    const queue = new Queue(data)
    await queue.init()
    await writeFile(
      daemonLock(data),
      JSON.stringify({ pid: 999_999_999, startedAt: Date.now(), host: 'gone' }),
      'utf8',
    )

    const run = cli(data, '--once')
    expect(run.code).toBe(0)
    expect(run.out).toContain('接管')
    expect(run.out).toContain('daemon 退出')
  })
})
