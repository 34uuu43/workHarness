#!/usr/bin/env node
/**
 * 锁版本守卫：@deepseek-ai/* 与 opencode 必须精确版本，不允许 ^ / ~ / latest。
 * 依据 ADR-0001 §3 边界规则与 ADR-0002。
 */
import { readFile } from 'node:fs/promises'

const PINNED_PREFIXES = ['@deepseek-ai/', 'opencode-ai', '@opencode-ai/']
const EXACT = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/

const problems = []

async function scan(path) {
  const pkg = JSON.parse(await readFile(path, 'utf8'))
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    for (const [name, spec] of Object.entries(pkg[field] ?? {})) {
      if (!PINNED_PREFIXES.some((p) => name.startsWith(p))) continue
      if (typeof spec !== 'string' || !EXACT.test(spec)) {
        problems.push(`${path}: ${name}@${spec} 未精确锁定`)
      }
    }
  }
}

await scan('package.json')
const globs = await import('node:fs/promises').then((fs) =>
  fs.readdir('packages', { withFileTypes: true }),
)
for (const entry of globs) {
  if (!entry.isDirectory()) continue
  await scan(`packages/${entry.name}/package.json`).catch(() => {})
}

if (problems.length > 0) {
  console.error('锁版本检查失败：')
  for (const p of problems) console.error(`  ✗ ${p}`)
  process.exit(1)
}
console.log('锁版本检查通过')
