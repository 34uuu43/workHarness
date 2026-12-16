import { asArray, asRecord, asString } from '../types.ts'
import type { Ctx } from '../types.ts'
import { RETRY_BACKOFFS } from '../schema/v1.ts'

const POSITIVE = (v: unknown): boolean => typeof v === 'number' && Number.isInteger(v) && v > 0

/** 产物路径必须是 `out/` 内的相对路径，不能逃出去。 */
function safePath(path: string): boolean {
  if (path.length === 0 || path.startsWith('/') || path.startsWith('\\')) return false
  if (/^[a-zA-Z]:/.test(path)) return false
  return !path.split(/[\\/]/).includes('..')
}

function contractOf(ctx: Ctx, index: number, node: Record<string, unknown>): void {
  const base = ['nodes', index, 'contract']
  const contract = asRecord(node['contract'])
  if (contract === undefined) {
    ctx.report(
      'contract/required',
      'error',
      'missing-contract',
      base,
      '节点必须有 contract',
      '四段：objective / format / boundaries',
    )
    return
  }

  for (const field of ['objective', 'format'] as const) {
    const value = contract[field]
    if (typeof value !== 'string' || value.trim().length === 0) {
      ctx.report(
        'contract/required',
        'error',
        'empty-field',
        [...base, field],
        `contract.${field} 必须是非空字符串`,
      )
    }
  }

  const boundaries = contract['boundaries']
  if (!Array.isArray(boundaries) || boundaries.length === 0) {
    ctx.report(
      'contract/required',
      'error',
      'empty-boundaries',
      [...base, 'boundaries'],
      'contract.boundaries 至少一条，写清不许做什么',
    )
  } else {
    boundaries.forEach((b, i) => {
      if (typeof b !== 'string' || b.trim().length === 0) {
        ctx.report(
          'contract/required',
          'error',
          'empty-boundary',
          [...base, 'boundaries', i],
          '边界条目必须是非空字符串',
        )
      }
    })
  }

  const tools = contract['tools']
  if (tools !== undefined) {
    if (!Array.isArray(tools)) {
      ctx.report(
        'contract/required',
        'error',
        'bad-tools',
        [...base, 'tools'],
        'contract.tools 必须是字符串数组',
      )
    } else {
      tools.forEach((t, i) => {
        if (typeof t !== 'string' || !/^[a-z][a-z0-9._-]*$/.test(t)) {
          ctx.report(
            'contract/required',
            'error',
            'bad-tool',
            [...base, 'tools', i],
            '工具名必须是 slug',
          )
        }
      })
    }
  }
}

function outputsOf(ctx: Ctx, index: number, node: Record<string, unknown>): void {
  const base = ['nodes', index, 'outputs']
  const outputs = node['outputs']
  if (!Array.isArray(outputs) || outputs.length === 0) {
    ctx.report('contract/output', 'error', 'no-outputs', base, '节点必须声明 outputs')
    return
  }

  const paths = new Set<string>()
  outputs.forEach((raw, i) => {
    const output = asRecord(raw)
    if (output === undefined) {
      ctx.report('contract/output', 'error', 'bad-output', [...base, i], 'outputs 条目必须是映射')
      return
    }
    const path = asString(output['path'])
    if (path === undefined || !safePath(path)) {
      ctx.report(
        'contract/output',
        'error',
        'bad-path',
        [...base, i, 'path'],
        'path 必须是 out/ 内的相对路径',
      )
    } else if (paths.has(path)) {
      ctx.report(
        'contract/output',
        'error',
        'dup-path',
        [...base, i, 'path'],
        `重复的产物路径 \`${path}\``,
      )
    } else {
      paths.add(path)
    }

    if (asString(output['mediaType']) === undefined) {
      ctx.report(
        'contract/output',
        'error',
        'bad-media-type',
        [...base, i, 'mediaType'],
        'mediaType 必填',
      )
    }
    if (output['maxBytes'] !== undefined && !POSITIVE(output['maxBytes'])) {
      ctx.report(
        'contract/output',
        'error',
        'bad-max-bytes',
        [...base, i, 'maxBytes'],
        'maxBytes 必须是正整数',
      )
    }
  })

  if (!paths.has('summary.md')) {
    ctx.report(
      'contract/output',
      'error',
      'no-summary',
      base,
      '每个节点必须产出 summary.md',
      '上游只被摘要喂，没有摘要节点算失败',
    )
  }
}

function budgetOf(ctx: Ctx, index: number, node: Record<string, unknown>): void {
  const budget = node['budget']
  if (budget === undefined) return
  const record = asRecord(budget)
  if (record === undefined) {
    ctx.report(
      'contract/budget',
      'error',
      'bad-budget',
      ['nodes', index, 'budget'],
      'budget 必须是映射',
    )
    return
  }
  for (const key of ['tokens', 'wallMs', 'diskBytes']) {
    if (record[key] !== undefined && !POSITIVE(record[key])) {
      ctx.report(
        'contract/budget',
        'error',
        'bad-budget',
        ['nodes', index, 'budget', key],
        `budget.${key} 必须是正整数`,
      )
    }
  }
}

function retryOf(ctx: Ctx, index: number, node: Record<string, unknown>): void {
  const retry = node['retry']
  if (retry === undefined) return
  const record = asRecord(retry)
  if (record === undefined) {
    ctx.report(
      'contract/retry',
      'error',
      'bad-retry',
      ['nodes', index, 'retry'],
      'retry 必须是映射',
    )
    return
  }
  const max = record['max']
  if (typeof max !== 'number' || !Number.isInteger(max) || max < 0) {
    ctx.report(
      'contract/retry',
      'error',
      'bad-retry',
      ['nodes', index, 'retry', 'max'],
      'retry.max 必须是 ≥0 的整数',
    )
  }
  const backoff = asString(record['backoff'])
  if (backoff === undefined || !RETRY_BACKOFFS.includes(backoff as never)) {
    ctx.report(
      'contract/retry',
      'error',
      'bad-retry',
      ['nodes', index, 'retry', 'backoff'],
      `retry.backoff 只能是 ${RETRY_BACKOFFS.join(' / ')}`,
    )
  }
  // 形状照校验（将来接上时不用改图），但调度器没有 attempt / 重跑：给一条 warn，别让人以为它在起作用。
  ctx.report(
    'contract/retry',
    'warn',
    'retry-unwired',
    ['nodes', index, 'retry'],
    'retry 还没接：调度器没有 attempt，写了不生效',
  )
}

export function contract(ctx: Ctx): void {
  asArray(asRecord(ctx.raw)?.['nodes']).forEach((raw, index) => {
    const node = asRecord(raw)
    if (node === undefined) return
    contractOf(ctx, index, node)
    outputsOf(ctx, index, node)
    budgetOf(ctx, index, node)
    retryOf(ctx, index, node)
  })
}
