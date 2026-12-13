import { graphId, runId } from '@wh/contracts'
import { createHmac } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { QueueEntry } from '@wh/queue'
import { createNotifier, notifyConfig } from '../src/notify.ts'

let root = ''
let server: Server | undefined

const ENTRY: QueueEntry = {
  id: '01M00000000000000000000000',
  graph: { id: graphId('demo'), version: 2 },
  source: 'manual',
  inputs: {},
  dedupeKey: 'demo#1',
  enqueuedAt: 1,
}

const RUN = runId('20261211000000-abcdef')

afterEach(async () => {
  if (server !== undefined) {
    await new Promise<void>((done) => server!.close(() => done()))
    server = undefined
  }
  if (root !== '') await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  root = ''
})

async function listen(
  handler: (body: string, signature: string) => number,
): Promise<{ url: string; bodies: string[]; signatures: string[] }> {
  const bodies: string[] = []
  const signatures: string[] = []
  server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8')
    })
    req.on('end', () => {
      bodies.push(body)
      signatures.push(String(req.headers['x-wh-signature']))
      res.statusCode = handler(body, String(req.headers['x-wh-signature']))
      res.end()
    })
  })
  await new Promise<void>((done) => server!.listen(0, '127.0.0.1', () => done()))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('拿不到端口')
  return { url: `http://127.0.0.1:${address.port}/notify`, bodies, signatures }
}

async function config(url: string, secret = 's3cret'): Promise<void> {
  root = await mkdtemp(join(tmpdir(), 'wh-notify-'))
  await mkdir(join(root, 'queue'), { recursive: true })
  await writeFile(notifyConfig(root), JSON.stringify({ url, secret }), 'utf8')
}

describe('终态通知', () => {
  it('桌面照发，IM 带签名；首次 500 重试一次', async () => {
    const hook = await listen((_body, _sig) => (hook.bodies.length === 1 ? 500 : 200))
    await config(hook.url)
    const seen: string[] = []
    const notify = createNotifier(root, {
      desktop: async (title, body) => {
        seen.push(`${title}\n${body}`)
      },
      sleep: async () => undefined,
      log: () => undefined,
    })

    await notify(ENTRY, 'dead', 'assert-failed：挂了', RUN)

    expect(seen).toHaveLength(1)
    expect(seen[0]).toContain('dead  demo@2')
    expect(seen[0]).toContain('assert-failed：挂了')
    expect(hook.bodies).toHaveLength(2)
    const expected = createHmac('sha256', 's3cret').update(hook.bodies[1]!).digest('hex')
    expect(hook.signatures[1]).toBe(`sha256=${expected}`)
    expect(JSON.parse(hook.bodies[1]!)).toMatchObject({
      verdict: 'dead',
      graph: 'demo',
      version: 2,
      runId: RUN,
      reason: 'assert-failed：挂了',
    })
  })

  it('IM 连不上也不抛，桌面通知仍到', async () => {
    await config('http://127.0.0.1:1/none')
    const lines: string[] = []
    let desktop = 0
    const notify = createNotifier(root, {
      desktop: async () => {
        desktop += 1
      },
      sleep: async () => undefined,
      log: (line) => lines.push(line),
    })

    await expect(notify(ENTRY, 'done', '', RUN)).resolves.toBeUndefined()
    expect(desktop).toBe(1)
    expect(lines.some((line) => line.includes('IM 通知失败'))).toBe(true)
  })

  it('没有 notify.json 就只发桌面并说明', async () => {
    root = await mkdtemp(join(tmpdir(), 'wh-notify-'))
    const lines: string[] = []
    let desktop = 0
    const notify = createNotifier(root, {
      desktop: async () => {
        desktop += 1
      },
      log: (line) => lines.push(line),
    })

    await notify(ENTRY, 'interrupted', '接管')
    expect(desktop).toBe(1)
    expect(lines.some((line) => line.includes('只发桌面通知'))).toBe(true)
  })
})
