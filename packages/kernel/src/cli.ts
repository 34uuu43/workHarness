#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Command } from 'commander'
import { compileFile, formatReport, lintDir, lintFile } from '@wh/graph'
import { boot } from './app.ts'
import { doctor } from './doctor.ts'

const program = new Command('harness').description('上下文包工作流执行器').version('0.0.0')

program
  .command('doctor')
  .description('只读自检：平台、运行时、锁定依赖')
  .action(async () => {
    const result = await doctor()
    for (const line of result.lines) console.log(line)
    if (!result.ok) {
      for (const problem of result.problems) console.error(`✗ ${problem}`)
      process.exitCode = 1
    }
  })

program
  .command('boot')
  .description('起一棵空插件树并立即退出（装配冒烟）')
  .option('--profile <file>', 'profile JSON 路径')
  .action(async (opts: { profile?: string }) => {
    const profile = opts.profile ? JSON.parse(await readFile(opts.profile, 'utf8')) : undefined
    const kernel = await boot(profile === undefined ? {} : { profile })
    console.log(`已装载 profile=${kernel.profile.name} platform=${kernel.info.key}`)
    await kernel.dispose()
  })

const graph = program.command('graph').description('图定义：脚手架与静态检查')

graph
  .command('new <id>')
  .description('在 graphs/<id>/v1.yaml 生成一张空图')
  .option('--force', '已存在时覆盖')
  .action(async (id: string, opts: { force?: boolean }) => {
    const dir = resolve('graphs', id)
    const file = join(dir, 'v1.yaml')
    if (existsSync(file) && opts.force !== true) {
      console.error(`已存在：${file}（加 --force 覆盖）`)
      process.exitCode = 1
      return
    }
    await mkdir(dir, { recursive: true })
    await writeFile(file, template(id), 'utf8')
    console.log(`已生成 ${file}`)
    console.log('接着做：补齐每个节点的 contract 四段，然后跑 `harness graph lint`。')
  })

graph
  .command('lint [paths...]')
  .description('静态检查图：契约、包限额、输入边、深度与规模')
  .option('--json', '输出 JSON，便于 CI 消费')
  .action(async (paths: string[], opts: { json?: boolean }) => {
    const targets = paths.length > 0 ? paths : ['graphs']
    const all = []
    let ok = true

    for (const target of targets) {
      if (target.endsWith('.yaml') || target.endsWith('.yml')) {
        const result = await lintFile(target)
        all.push({ file: target, findings: result.findings })
        if (!result.ok) ok = false
      } else {
        const result = await lintDir(target)
        all.push({ file: target, report: result.report })
        if (!result.ok) ok = false
      }
    }

    if (opts.json === true) {
      console.log(JSON.stringify({ ok, results: all }, null, 2))
    } else {
      for (const entry of all) {
        console.log('report' in entry ? entry.report : formatReport(entry.file, entry.findings))
      }
    }

    if (!ok) process.exitCode = 1
  })

graph
  .command('check <file>')
  .description('确认一张图可编译（lint 无 error），打印节点清单')
  .action(async (file: string) => {
    try {
      const definition = await compileFile(file)
      console.log(
        `${definition.id}@${definition.version} 可编译，${definition.nodes.length} 个节点`,
      )
      for (const node of definition.nodes) {
        console.log(
          `  ${node.id}  ${node.kind}${node.parent === undefined ? '' : `  ← ${node.parent}`}`,
        )
      }
    } catch (error) {
      console.error((error as Error).message)
      process.exitCode = 1
    }
  })

function template(id: string): string {
  return `id: ${id}
version: 1
schemaVersion: 1
title: 待补标题
trigger:
  kind: manual
concurrency:
  maxConcurrentSessions: 2
  sharedLevel: serial
onFailure: abort
budget:
  tokens: 200000
  wallMs: 900000
  diskBytes: 20971520
nodes:
  - id: first
    kind: agent
    executor: opencode-acp
    contract:
      objective: 待补：这个节点只干这一件事
      format: 待补：产出格式，必须落到 out/summary.md
      boundaries:
        - 只读 inbox
    inputs: []
    outputs:
      - path: summary.md
        mediaType: text/markdown
        maxBytes: 8192
`
}

await program.parseAsync(process.argv)
