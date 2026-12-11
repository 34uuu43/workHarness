import { graphId, runId, type GraphId } from '@wh/contracts'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { isEntryId, newEntryId } from '../src/ids.ts'
import { ENTRY_FILE, entryDir, seenRoot, stateRoot } from '../src/layout.ts'
import { DEDUPE_TTL_MS, Queue, QueueError } from '../src/store.ts'
import type { EnqueueInput } from '../src/types.ts'

const GRAPH = { id: graphId('demo'), version: 3 }

let root: string
let queue: Queue

const input = (over: Partial<EnqueueInput> = {}): EnqueueInput => ({
  graph: GRAPH,
  source: 'manual',
  dedupeKey: 'manual#1',
  ...over,
})

const stateOf = (id: string): Promise<string | undefined> => queue.stateOf(id)

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'wh-queue-'))
  queue = new Queue(root)
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('条目 id', () => {
  it('是 26 位且同毫秒内自增', () => {
    const first = newEntryId(1_700_000_000_000)
    const second = newEntryId(1_700_000_000_000)
    expect(isEntryId(first)).toBe(true)
    expect(first).toHaveLength(26)
    expect(second > first).toBe(true)
  })
})

describe('入队', () => {
  it('落到 pending，entry.json 与 enqueued 事件都在', async () => {
    const { id, state, duplicate } = await queue.enqueue(
      input({
        slot: 'cron#slot',
        inputs: { a: { sha256: 'a'.repeat(64), bytes: 1, from: 'text' } },
      }),
    )
    expect(state).toBe('pending')
    expect(duplicate).toBe(false)
    expect(await stateOf(id)).toBe('pending')

    const entry = JSON.parse(
      await readFile(join(entryDir(root, 'pending', id), ENTRY_FILE), 'utf8'),
    )
    expect(entry).toMatchObject({
      id,
      graph: { id: 'demo', version: 3 },
      source: 'manual',
      slot: 'cron#slot',
      inputs: { a: { sha256: 'a'.repeat(64), bytes: 1, from: 'text' } },
      dedupeKey: 'manual#1',
    })
    expect((await queue.events(id)).map((event) => event.kind)).toEqual(['enqueued'])
  })

  it('按 id 顺序列出，坏的记进 broken 不阻塞', async () => {
    const a = await queue.enqueue(input({ dedupeKey: 'a' }))
    const b = await queue.enqueue(input({ dedupeKey: 'b' }))
    const bad = entryDir(root, 'pending', 'ZZZZZZZZZZZZZZZZZZZZZZZZZZ')
    await mkdir(bad, { recursive: true })
    await writeFile(join(bad, ENTRY_FILE), 'xx')

    const { entries, broken } = await queue.list()
    expect(entries.map((entry) => entry.id)).toEqual([a.id, b.id])
    expect(broken).toEqual(['pending/ZZZZZZZZZZZZZZZZZZZZZZZZZZ'])
  })

  it('空去重键与坏图引用都拒', async () => {
    await expect(queue.enqueue(input({ dedupeKey: '  ' }))).rejects.toMatchObject({
      code: 'queue-bad-input',
    })
    await expect(
      queue.enqueue(input({ graph: { id: 'Bad Id' as GraphId, version: 1 } })),
    ).rejects.toMatchObject({ code: 'queue-bad-input' })
    await expect(
      queue.enqueue(input({ graph: { id: graphId('demo'), version: 0 } })),
    ).rejects.toMatchObject({
      code: 'queue-bad-input',
    })
  })

  it('入参快照形状不对就拒', async () => {
    const bad = async (ref: unknown): Promise<unknown> =>
      queue.enqueue(input({ inputs: { a: ref as never } }))
    await expect(bad({ sha256: 'xy', bytes: 1, from: 'text' })).rejects.toMatchObject({
      code: 'queue-bad-input',
    })
    await expect(bad({ sha256: 'a'.repeat(64), bytes: -1, from: 'text' })).rejects.toMatchObject({
      code: 'queue-bad-input',
    })
    await expect(bad({ sha256: 'a'.repeat(64), bytes: 1, from: 'nowhere' })).rejects.toMatchObject({
      code: 'queue-bad-input',
    })
  })

  it('skippedSlots 只收非负整数', async () => {
    const entry = await queue.enqueue(input({ skippedSlots: 3 }))
    expect((await queue.get(entry.id)).entry.skippedSlots).toBe(3)
    expect((await queue.get(entry.id)).entry.slot).toBeUndefined()
    for (const value of [-1, 1.5]) {
      await expect(queue.enqueue(input({ skippedSlots: value }))).rejects.toMatchObject({
        code: 'queue-bad-input',
      })
    }
  })
})

describe('去重', () => {
  it('同键在途命中，只留一个条目', async () => {
    const first = await queue.enqueue(input())
    const second = await queue.enqueue(input())
    expect(second).toEqual({ id: first.id, state: 'pending', duplicate: true })
    expect((await queue.list()).entries).toHaveLength(1)
  })

  it('并发同键也只放行一个', async () => {
    const results = await Promise.all(Array.from({ length: 12 }, () => queue.enqueue(input())))
    expect(results.filter((result) => !result.duplicate)).toHaveLength(1)
    expect(new Set(results.map((result) => result.id)).size).toBe(1)
  })

  it('终态在 TTL 内命中，过了 TTL 放行', async () => {
    const first = await queue.enqueue(input())
    await queue.claim(first.id)
    await queue.start(first.id, runId('run-1'))
    await queue.finish(first.id, 'done')

    expect(await queue.enqueue(input())).toEqual({ id: first.id, state: 'done', duplicate: true })

    const tight = new Queue(root, { dedupeTtlMs: 0 })
    const fresh = await tight.enqueue(input())
    expect(fresh.duplicate).toBe(false)
    expect(fresh.id).not.toBe(first.id)
  })

  it('TTL 默认 7 天', () => {
    expect(DEDUPE_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000)
  })

  it('索引空着时按 dedupeKey 找回在途条目', async () => {
    const first = await queue.enqueue(input())
    // 模拟：占位写完、id 还没落盘就崩了。
    const [name] = await readdir(seenRoot(root))
    await writeFile(join(seenRoot(root), name as string), '')

    expect(await queue.enqueue(input())).toEqual({
      id: first.id,
      state: 'pending',
      duplicate: true,
    })
  })
})

describe('状态机', () => {
  it('pending → claimed → running → done', async () => {
    const { id } = await queue.enqueue(input())
    const entry = await queue.claim(id)
    expect(entry.id).toBe(id)
    await queue.start(id, runId('run-1'))
    await queue.finish(id, 'done')

    expect(await stateOf(id)).toBe('done')
    expect((await queue.events(id)).map((event) => event.kind)).toEqual([
      'enqueued',
      'claimed',
      'started',
      'finished',
    ])
    const started = (await queue.events(id)).find((event) => event.kind === 'started')
    expect(started?.runId).toBe('run-1')
  })

  it('跳步与重复都报冲突', async () => {
    const { id } = await queue.enqueue(input())
    await expect(queue.start(id, runId('run-1'))).rejects.toMatchObject({ code: 'queue-missing' })
    await queue.claim(id)
    await expect(queue.claim(id)).rejects.toMatchObject({ code: 'queue-missing' })
    await expect(queue.finish(id, 'done')).rejects.toMatchObject({ code: 'queue-missing' })
  })

  it('失败落 dead，手工 retry 拉回 pending 并清零自动重试计数', async () => {
    const { id } = await queue.enqueue(input())
    await queue.claim(id)
    await queue.start(id, runId('run-1'))
    await queue.finish(id, 'dead', 'executor 起不来')

    expect(await stateOf(id)).toBe('dead')
    expect((await queue.events(id)).at(-1)).toMatchObject({
      kind: 'dead',
      reason: 'executor 起不来',
    })

    await queue.retry(id, '手工重试')
    expect(await stateOf(id)).toBe('pending')
    expect(await queue.attempts(id)).toBe(0)
    expect((await queue.events(id)).at(-1)).toMatchObject({ kind: 'reset', reason: '手工重试' })
  })

  it('自动退避回 pending、落 retry-at，认领时清掉标记', async () => {
    const { id } = await queue.enqueue(input())
    await queue.claim(id)
    await queue.start(id, runId('run-1'))

    const at = await queue.scheduleRetry(id, 60_000, 'agent-error：断了')
    expect(await stateOf(id)).toBe('pending')
    expect(at).toBeGreaterThan(Date.now())
    expect(await queue.attempts(id)).toBe(1)
    expect(await queue.retryAt(id)).toBe(at)
    expect((await queue.events(id)).at(-1)).toMatchObject({
      kind: 'retried',
      reason: 'agent-error：断了',
      retryAt: at,
    })

    // 到点后 `retryAt` 返回 undefined，认领把标记删掉。
    expect(await queue.retryAt(id, at + 1)).toBeUndefined()
    await queue.claim(id)
    const pendingFile = join(entryDir(root, 'claimed', id), 'retry-at')
    await expect(readFile(pendingFile, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await queue.attempts(id)).toBe(1)
  })

  it('退避为负直接拒', async () => {
    const { id } = await queue.enqueue(input())
    await queue.claim(id)
    await queue.start(id, runId('run-1'))
    await expect(queue.scheduleRetry(id, -1, 'x')).rejects.toMatchObject({
      code: 'queue-bad-input',
    })
  })

  it('interrupt 只接在途，落 dead 带原因', async () => {
    const pending = await queue.enqueue(input({ dedupeKey: 'p' }))
    await expect(queue.interrupt(pending.id, 'x')).rejects.toMatchObject({ code: 'queue-conflict' })

    const { id } = await queue.enqueue(input({ dedupeKey: 'r' }))
    await queue.claim(id)
    await queue.start(id, runId('run-1'))
    await queue.interrupt(id, 'daemon 被杀')
    expect(await stateOf(id)).toBe('dead')
    expect((await queue.events(id)).at(-1)).toMatchObject({
      kind: 'interrupted',
      reason: 'daemon 被杀',
    })
  })

  it('不存在的条目报 queue-missing', async () => {
    await expect(queue.get('00000000000000000000000000')).rejects.toBeInstanceOf(QueueError)
    await expect(queue.get('nope')).rejects.toMatchObject({ code: 'queue-missing' })
  })

  it('recover 可带回退重投，也可直接落死信', async () => {
    const { id } = await queue.enqueue(input())
    await queue.claim(id)
    await queue.start(id, runId('run-1'))

    const at = await queue.recover(id, 'daemon 被 kill -9', 1000)
    expect(at).toBe('pending')
    expect(await stateOf(id)).toBe('pending')
    expect(await queue.attempts(id)).toBe(1)
    expect(await queue.retryAt(id)).toBeGreaterThan(Date.now())
    expect((await queue.events(id)).slice(-2)).toMatchObject([
      { kind: 'interrupted', reason: 'daemon 被 kill -9' },
      { kind: 'retried', reason: 'daemon 被 kill -9' },
    ])

    await queue.claim(id)
    await queue.start(id, runId('run-2'))
    expect(await queue.recover(id, '又断了')).toBe('dead')
    expect(await stateOf(id)).toBe('dead')
    expect((await queue.events(id)).at(-1)).toMatchObject({
      kind: 'interrupted',
      reason: '又断了',
    })
  })

  it('recover 只接在途', async () => {
    const { id } = await queue.enqueue(input())
    await expect(queue.recover(id, 'x')).rejects.toMatchObject({ code: 'queue-conflict' })
    await expect(queue.recover(id, 'x', -1)).rejects.toMatchObject({ code: 'queue-bad-input' })
  })

  it('sweepSeen 只清过期的终态索引，在途留着', async () => {
    const quick = new Queue(root, { dedupeTtlMs: 0 })
    const done = await quick.enqueue(input({ dedupeKey: 'done#1' }))
    await quick.claim(done.id)
    await quick.start(done.id, runId('run-1'))
    await quick.finish(done.id, 'done')
    const pending = await quick.enqueue(input({ dedupeKey: 'pending#1' }))

    // mtime 还得真的过期：把终态索引往过去拨。
    const goneIndex = join(seenRoot(root), createHash('sha256').update('done#1').digest('hex'))
    await utimes(goneIndex, 1, 1)

    expect(await quick.sweepSeen()).toBe(1)
    await expect(readFile(goneIndex, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await quick.stateOf(pending.id)).toBe('pending')
  })
  it('entry.json 被写坏报 queue-corrupt', async () => {
    const { id } = await queue.enqueue(input())
    await writeFile(join(entryDir(root, 'pending', id), ENTRY_FILE), '{')
    await expect(queue.get(id)).rejects.toMatchObject({ code: 'queue-corrupt' })
  })

  it('事件文件按行损坏时报 queue-corrupt', async () => {
    const { id } = await queue.enqueue(input())
    await writeFile(join(entryDir(root, 'pending', id), 'events.jsonl'), 'oops\n')
    await expect(queue.events(id)).rejects.toMatchObject({ code: 'queue-corrupt' })
  })
})

describe('目录即状态', () => {
  it('init 会建齐所有状态目录', async () => {
    await queue.init()
    const { readdir } = await import('node:fs/promises')
    expect((await readdir(stateRoot(root, 'pending'))).length).toBe(0)
    expect((await readdir(join(root, 'queue'))).sort()).toEqual([
      'claimed',
      'dead',
      'done',
      'inbox',
      'pending',
      'running',
      'seen',
      'tmp',
    ])
  })
})
