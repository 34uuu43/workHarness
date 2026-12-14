import { nodeId, type Budget, type ContextPack, type Node } from '@wh/contracts'
import { describe, expect, it } from 'vitest'

import { briefOf } from '../src/brief.ts'

const budget: Budget = { tokens: 1000, wallMs: 1000, diskBytes: 1024 }

const node = (tools?: readonly string[]): Node => ({
  id: nodeId('child'),
  kind: 'agent',
  contract: {
    objective: '整理输入',
    format: 'markdown',
    boundaries: ['只读 inbox'],
    ...(tools === undefined ? {} : { tools }),
  },
  outputs: [{ path: 'summary.md', mediaType: 'text/markdown' }],
})

const pack: ContextPack = {
  node: nodeId('child'),
  depth: 1,
  createdAt: 1,
  entries: [],
  totalBytes: 0,
  manifestSha: 'a'.repeat(64),
}

describe('契约简报的工具小节', () => {
  it('没声明工具就写明没有', () => {
    expect(briefOf(node(), pack, budget)).toContain('## 工具\n\n无（只能用 shell 与本目录）')
  })

  it('装上的工具带说明，没装上的如实标出来', () => {
    const brief = briefOf(node(['echo.a', 'ghost.z']), pack, budget, [
      { name: 'echo.a', description: '原样返回', parameters: { type: 'object' } },
    ])
    expect(brief).toContain('- `echo.a` — 原样返回')
    expect(brief).toContain('- `ghost.z`（未装机）')
  })

  it('声明的顺序就是列出的顺序', () => {
    const brief = briefOf(node(['b.b', 'a.a']), pack, budget, [
      { name: 'a.a', description: '甲', parameters: { type: 'object' } },
      { name: 'b.b', description: '乙', parameters: { type: 'object' } },
    ])
    expect(brief.indexOf('`b.b`')).toBeLessThan(brief.indexOf('`a.a`'))
  })
})
