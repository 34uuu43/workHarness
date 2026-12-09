#!/usr/bin/env node
import { Command } from 'commander'
import { boot } from './app.ts'
import { doctor } from './doctor.ts'

const program = new Command('harness').description('作用域图工作流执行器').version('0.0.0')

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
    const profile = opts.profile
      ? JSON.parse(await (await import('node:fs/promises')).readFile(opts.profile, 'utf8'))
      : undefined
    const kernel = await boot(profile === undefined ? {} : { profile })
    console.log(`已装载 profile=${kernel.profile.name} platform=${kernel.info.key}`)
    await kernel.dispose()
  })

await program.parseAsync(process.argv)
