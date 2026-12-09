import type { Finding } from './types.ts'

/** 人读格式：位置在最前，编辑器能直接跳。 */
export function formatFinding(f: Finding): string {
  const head = `${f.file}:${f.line}:${f.column}  ${f.level === 'error' ? '错误' : '警告'}  ${f.message}`
  const tail = [`  规则 ${f.rule}`, f.hint === undefined ? '' : `  提示 ${f.hint}`].join('')
  return head + tail
}

export function formatReport(file: string, findings: readonly Finding[]): string {
  if (findings.length === 0) return `${file}: 0 处问题`
  const errors = findings.filter((f) => f.level === 'error').length
  const warns = findings.length - errors
  return [...findings.map(formatFinding), '', `${file}: ${errors} 处错误、${warns} 处警告`].join(
    '\n',
  )
}
