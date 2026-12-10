import { describe, expect, it } from 'vitest'
import { Rpc } from '../src/rpc.ts'

/** 故意不存在的执行器：两台平台都只能落到 `ENOENT`。 */
const command = 'wh-no-such-executor-xyz'

const options = {
  args: [],
  cwd: process.cwd(),
  env: process.env,
  log: () => {},
}

describe('Rpc', () => {
  it('起不了进程时请求干净拒绝，不抛 unhandled error', async () => {
    const rpc = new Rpc({ ...options, command })
    await expect(rpc.request('initialize', {})).rejects.toMatchObject({ code: 'rpc-spawn' })
    expect(rpc.closed).toBe(true)
  })

  it('已经关掉的 Rpc 直接拒绝，不再写 stdin', async () => {
    const rpc = new Rpc({ ...options, command })
    await expect(rpc.request('initialize', {})).rejects.toMatchObject({ code: 'rpc-spawn' })
    await expect(rpc.request('session/new', {})).rejects.toMatchObject({ code: 'rpc-spawn' })
  })
})
