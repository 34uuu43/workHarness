#!/usr/bin/env node
/**
 * 按改动面跑图回归：`origin/main...HEAD`（或 push 的 before）改到哪张图就查哪张。
 *
 * 确定性部分（`fixtures check`）永远跑；真模型部分（`regression --require-all`）
 * 要有 `WH_CONNECTIONS_JSON`（整张连接表），缺了就 `::warning::` 降级，不红。
 * 回归不传 `--model`：跑的就是图里的绑定，表把同样的名字映到当前环境。
 */
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const CLI = ['--import', 'tsx', 'packages/kernel/src/cli.ts']

const warn = (text) => console.log(`::warning::${text}`)
const run = (args, env = {}) =>
  spawnSync(process.execPath, [...CLI, ...args], {
    encoding: 'utf8',
    shell: false,
    env: { ...process.env, ...env },
  })

/** `<base>...HEAD` 改到的图 id，去重。 */
const changedGraphs = (base) => {
  const diff = spawnSync('git', ['diff', '--name-only', `${base}...HEAD`, '--', 'graphs'], {
    encoding: 'utf8',
    shell: false,
  })
  if (diff.status !== 0) {
    warn(`git diff ${base}...HEAD 失败，按全量跑：${diff.stderr.trim()}`)
    return null
  }
  const ids = new Set()
  for (const line of diff.stdout.split('\n')) {
    const match = /^graphs\/([^/]+)\//.exec(line)
    if (match === null) continue
    ids.add(match[1].startsWith('_') ? match[1].slice(1) : match[1])
  }
  return [...ids].sort()
}

/**
 * 真模型部分的前置探测。任何一道不通都只告警 —— 托管 runner 连不到内网，
 * 不能把环境问题算成代码问题。返回缺什么，齐了就返回 `null`。
 */
const missingForModel = async (connectionsJson) => {
  if (connectionsJson === '') return '缺 WH_CONNECTIONS_JSON'
  let table
  try {
    table = JSON.parse(connectionsJson)
  } catch {
    return 'WH_CONNECTIONS_JSON 不是合法 JSON'
  }
  if (typeof table !== 'object' || table === null || Array.isArray(table)) {
    return 'WH_CONNECTIONS_JSON 不是对象'
  }
  const entries = Object.values(table).filter(
    (entry) => typeof entry === 'object' && entry !== null,
  )
  if (entries.length === 0) return 'WH_CONNECTIONS_JSON 是空表'
  const baseURL = entries
    .map((entry) => entry.baseURL ?? (entry.options && entry.options.baseURL))
    .find((base) => typeof base === 'string' && base !== '')
  if (baseURL === undefined) return 'WH_CONNECTIONS_JSON 里没有任何 baseURL'

  // `opencode` 在 Windows 上是个 `.cmd` 垫片，探测得走 shell。
  const probe = spawnSync('opencode', ['--version'], {
    encoding: 'utf8',
    shell: process.platform === 'win32',
    timeout: 20_000,
  })
  if (probe.status !== 0) return 'runner 没装 opencode 执行器'

  try {
    const response = await fetch(`${baseURL.replace(/\/+$/, '')}/models`, {
      signal: AbortSignal.timeout(8000),
    })
    return response.ok ? null : `provider 返回 HTTP ${response.status}`
  } catch (error) {
    return `provider 连不上（${error.message}）`
  }
}

let failed = false
const report = (result, label) => {
  const out = `${result.stdout}${result.stderr}`.trim()
  if (result.status === 0) {
    console.log(`✓ ${label}`)
    return
  }
  console.error(`✗ ${label}\n${out}`)
  failed = true
}

const graphs = 'graphs'
const base = (process.env['BASE_SHA'] ?? '').trim()
const changed = base === '' ? null : changedGraphs(base)
if (changed === null && base === '') warn('没有 BASE_SHA，只跑确定性全量')

const check = await run(['fixtures', 'check'], { WH_GRAPHS: graphs })
report(check, 'fixtures check（全量）')

const targets = changed ?? []
if (changed !== null) {
  if (targets.length === 0) {
    console.log('没改到图，跳过回归')
  }
}

/** 缺件就跳过真模型部分，只告警；`why` 说清缺什么。 */
const skipModel = (why) => {
  if (targets.length > 0) warn(`${why}，跳过真模型回归（确定性部分已跑）`)
}

const connectionsJson = process.env['WH_CONNECTIONS_JSON'] ?? ''

/**
 * 真模型部分的三道前置：执行器在、连接表在、表里第一个端点在。
 */
const reason = await missingForModel(connectionsJson)
if (reason !== null) skipModel(reason)

const data = await mkdtemp(join(tmpdir(), 'wh-regression-'))
try {
  let connections
  if (reason === null) {
    connections = join(data, 'connections.json')
    await writeFile(connections, connectionsJson, 'utf8')
  }
  for (const id of targets) {
    report(await run(['fixtures', 'check', id], { WH_GRAPHS: graphs }), `fixtures check ${id}`)
    if (connections === undefined) continue
    report(
      await run(['regression', id, '--require-all', '--data', data, '--connections', connections], {
        WH_GRAPHS: graphs,
      }),
      `regression ${id}`,
    )
  }
} finally {
  await rm(data, { recursive: true, force: true })
}

if (failed) process.exitCode = 1
