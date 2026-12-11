import { MAX_INBOX_BYTES, MAX_INBOX_FILES, type GraphDef } from '@wh/contracts'
import { Cas, casRoot } from '@wh/runs'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EnqueueInvalid, PackOverflow, snapshotInputs, type InputValue } from '../src/snapshot.ts'

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')

/** 只用到 `inputs`，其余字段给足形状即可。 */
function graph(inputs: readonly { name: string; required?: boolean }[]): GraphDef {
  return { inputs } as unknown as GraphDef
}

let root = ''
let inbox = ''
let cas: Cas

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'wh-snapshot-'))
  inbox = join(root, 'inbox')
  await mkdir(inbox, { recursive: true })
  cas = new Cas(casRoot(root))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('入队快照', () => {
  it('文本与字节都落进 CAS，只返回哈希与来路', async () => {
    const out = await snapshotInputs(
      graph([{ name: 'a' }, { name: 'b' }]),
      { a: { text: '你好', from: 'webhook' }, b: { bytes: Buffer.from('x'), from: 'watch' } },
      cas,
    )
    expect(out['a']).toEqual({ sha256: sha256('你好'), bytes: 6, from: 'webhook' })
    expect(out['b']).toEqual({ sha256: sha256('x'), bytes: 1, from: 'watch' })
    expect(await cas.get({ sha256: out['a']!.sha256, size: 6 })).toEqual(Buffer.from('你好'))
  })

  it('没声明的、必填缺的都拒；可选的缺就跳过', async () => {
    const spec = graph([{ name: 'must' }, { name: 'may', required: false }])
    await expect(
      snapshotInputs(spec, { must: { text: 'x' }, nope: { text: 'y' } }, cas),
    ).rejects.toThrow(EnqueueInvalid)
    await expect(snapshotInputs(spec, {}, cas)).rejects.toThrow(/缺图入参 must/)
    expect(await snapshotInputs(spec, { must: { text: 'x' } }, cas)).toEqual({
      must: { sha256: sha256('x'), bytes: 1, from: 'text' },
    })
  })

  it('文件必须落在 inbox 里', async () => {
    const spec = graph([{ name: 'a' }])
    const good = join(inbox, 'a.txt')
    await writeFile(good, 'hi', 'utf8')
    expect((await snapshotInputs(spec, { a: { path: good } }, cas, { inbox }))['a']).toMatchObject({
      bytes: 2,
      from: 'path',
    })

    const outside = join(root, 'out.txt')
    await writeFile(outside, 'hi', 'utf8')
    await expect(snapshotInputs(spec, { a: { path: outside } }, cas, { inbox })).rejects.toThrow(
      /不在 inbox 里/,
    )
    await expect(
      snapshotInputs(spec, { a: { path: join(inbox, 'nope.txt') } }, cas, { inbox }),
    ).rejects.toThrow(/读不到/)
  })

  it('单包与总量超限报 pack-overflow', async () => {
    const spec = graph([{ name: 'a' }])
    const big = join(inbox, 'big.bin')
    await writeFile(big, Buffer.alloc(MAX_INBOX_BYTES + 1))
    await expect(snapshotInputs(spec, { a: { path: big } }, cas, { inbox })).rejects.toThrow(
      PackOverflow,
    )

    const chunk = Buffer.alloc(64 * 1024)
    const values: Record<string, InputValue> = {}
    const many = Array.from({ length: MAX_INBOX_FILES }, (_, index) => ({ name: `f${index}` }))
    for (const each of many) values[each.name] = { bytes: chunk }
    await expect(snapshotInputs(graph(many), values, cas)).rejects.toThrow(/合计超过上限/)
  })

  it('入参个数超过文件上限也拒', async () => {
    const many = Array.from({ length: MAX_INBOX_FILES + 1 }, (_, index) => ({ name: `f${index}` }))
    const values: Record<string, InputValue> = {}
    for (const each of many) values[each.name] = { text: '' }
    await expect(snapshotInputs(graph(many), values, cas)).rejects.toThrow(PackOverflow)
  })
})
