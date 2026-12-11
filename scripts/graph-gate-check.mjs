#!/usr/bin/env node
/**
 * 自证「CI 拦得住」：拿 `graphs/` 的副本做三处坏改动，断言 `graph lint` 变红。
 *
 * 只证三条最容易被写松的：未知字段要拒、迁移条目少一条要拒、坏模型名要拒。
 * 副本跑，原树不动。任何一条没红就退出 1 —— 让"拦得住"是被证明的，不是承诺。
 */
import { spawnSync } from 'node:child_process'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const CLI = ['--import', 'tsx', 'packages/kernel/src/cli.ts', 'graph', 'lint']

/** @param {string} dir */
const lint = (dir) => spawnSync(process.execPath, [...CLI, dir], { encoding: 'utf8', shell: false })

/** @param {string} message */
const fail = (message) => {
  console.error(`✗ ${message}`)
  process.exitCode = 1
}

const graphs = process.argv[2] ?? 'graphs'
const root = await mkdtemp(join(tmpdir(), 'wh-gate-'))

try {
  await cp(graphs, join(root, 'graphs'), { recursive: true })

  const clean = lint(join(root, 'graphs'))
  if (clean.status !== 0) {
    fail(`原树就不干净：\n${clean.stdout}${clean.stderr}`)
  } else {
    console.log('✓ 原树干净')
  }

  const target = join(root, 'graphs', '_reference', 'v2.yaml')
  const original = await readFile(target, 'utf8')

  // 1. 未知字段
  await writeFile(target, `${original.trimEnd()}\nbogusField: 1\n`, 'utf8')
  const unknown = lint(join(root, 'graphs'))
  if (unknown.status === 0) fail('塞了未知字段还是绿的')
  else if (!/bogusField/.test(`${unknown.stdout}${unknown.stderr}`)) fail('红了但没点名 bogusField')
  else console.log('✓ 未知字段被拒')

  // 2. 迁移条目少一条：只剩第一条
  await writeFile(target, original, 'utf8')
  const migration = join(root, 'graphs', '_reference', 'v2.migration.yaml')
  const text = await readFile(migration, 'utf8')
  const cut = text.replace(/\n {2}- path: nodes\[0\]\.outputs\[0\]\.maxBytes[\s\S]*$/, '\n')
  if (cut === text) fail('迁移文件里找不到 maxBytes 条目，删不了')
  await writeFile(migration, cut, 'utf8')
  const missing = lint(join(root, 'graphs'))
  if (missing.status === 0) fail('删了迁移条目还是绿的')
  else if (!/migration\/coverage/.test(`${missing.stdout}${missing.stderr}`))
    fail('红了但不是 coverage 规则')
  else console.log('✓ 漏写迁移条目被拒')

  // 3. 坏模型名：连接名以空格开头的样子
  await writeFile(migration, text, 'utf8')
  await writeFile(
    target,
    original.replace('executor: opencode-acp', 'executor: opencode-acp\n    model: Bad Name/m'),
    'utf8',
  )
  const model = lint(join(root, 'graphs'))
  if (model.status === 0) fail('写了坏连接名还是绿的')
  else if (!/model\/shape/.test(`${model.stdout}${model.stderr}`)) fail('红了但不是模型形状规则')
  else console.log('✓ 坏模型名被拒')
} finally {
  await rm(root, { recursive: true, force: true })
}
