// 从 schema 表生成 `docs/graph-schema.md`；`--check` 只比对不写，CI 用。
import { readFile, writeFile } from 'node:fs/promises'
import { renderMarkdown } from '@wh/graph'

const target = 'docs/graph-schema.md'
const text = renderMarkdown()

if (process.argv.includes('--check')) {
  const current = await readFile(target, 'utf8').catch(() => '')
  if (current !== text) {
    console.error(`${target} 与 schema 表不一致，跑 \`pnpm schema:doc\` 重新生成`)
    process.exitCode = 1
  } else {
    console.log('schema 文档与表一致')
  }
} else {
  await writeFile(target, text, 'utf8')
  console.log(`已写 ${target}`)
}
