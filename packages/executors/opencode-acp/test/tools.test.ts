import { describe, expect, it } from 'vitest'

import { snapshotTools } from '../src/tools.ts'

const available = [
  { name: 'echo.a', description: '回声', parameters: { type: 'object' } },
  { name: 'echo.b', description: '另一个', parameters: { type: 'object' } },
]

describe('会话级工具快照', () => {
  it('只挑声明过的，名字拍平成 MCP 形式', () => {
    const snapshot = snapshotTools(['echo.a'], available)
    expect(snapshot.tools).toEqual([
      {
        name: 'wh_echo_a',
        full: 'echo.a',
        description: '回声',
        inputSchema: { type: 'object' },
      },
    ])
    expect(snapshot.missing).toEqual([])
  })

  it('契约点名但没装上的进 missing，不是错误', () => {
    const snapshot = snapshotTools(['echo.a', 'ghost.z'], available)
    expect(snapshot.tools.map((item) => item.full)).toEqual(['echo.a'])
    expect(snapshot.missing).toEqual(['ghost.z'])
  })

  it('没声明就是空面', () => {
    expect(snapshotTools([], available).tools).toEqual([])
  })
})
