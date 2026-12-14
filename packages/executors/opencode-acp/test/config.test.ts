import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { writeAgentConfig } from '../src/config.ts'

const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

const dir = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'wh-cfg-'))
  roots.push(root)
  return root
}

const TABLE = new Map([
  ['deep', { baseURL: 'http://deep/v1', models: ['a', 'b'] }],
  ['fast', { baseURL: 'http://fast/v1', models: ['cheap'] }],
])

describe('节点配置里的 provider 块', () => {
  it('只写当前模型的那一条，别的连接的地址不外溢', async () => {
    const root = await dir()
    await writeAgentConfig({ dir: root, model: 'deep/a', providers: TABLE }, 0)
    const raw = await readFile(join(root, 'opencode.json'), 'utf8')
    const config = JSON.parse(raw) as { provider: Record<string, unknown> }
    expect(Object.keys(config.provider)).toEqual(['deep'])
    expect(raw).toContain('http://deep/v1')
    expect(raw).not.toContain('http://fast/v1')
  })

  it('baseURL 与 options 同给时合并，地址别被 options 顶掉', async () => {
    const root = await dir()
    await writeAgentConfig(
      {
        dir: root,
        model: 'deep/a',
        providers: new Map([
          [
            'deep',
            {
              baseURL: 'http://deep/v1',
              options: { apiKey: '{env:WH_KEY}' },
              models: ['a'],
            },
          ],
        ]),
      },
      0,
    )
    const config = JSON.parse(await readFile(join(root, 'opencode.json'), 'utf8')) as {
      provider: { deep: { options: Record<string, unknown> } }
    }
    expect(config.provider.deep.options).toEqual({
      baseURL: 'http://deep/v1',
      apiKey: '{env:WH_KEY}',
    })
  })

  it('连接表里没有这个连接就拒', async () => {
    await expect(
      writeAgentConfig({ dir: await dir(), model: 'nope/a', providers: TABLE }, 0),
    ).rejects.toThrow('连接表里没有 nope')
  })

  it('连接没提供这个模型就拒，别让会话建出来没模型', async () => {
    await expect(
      writeAgentConfig({ dir: await dir(), model: 'deep/zzz', providers: TABLE }, 0),
    ).rejects.toThrow('没提供模型 zzz')
  })

  it('没有连接表就不写 provider 块', async () => {
    const root = await dir()
    await writeAgentConfig({ dir: root, model: 'unused/unused' }, 0)
    const config = JSON.parse(await readFile(join(root, 'opencode.json'), 'utf8')) as {
      provider?: unknown
    }
    expect(config.provider).toBeUndefined()
  })
})

describe('节点配置里的 skills', () => {
  it('按给定顺序写进数组', async () => {
    const root = await dir()
    await writeAgentConfig(
      { dir: root, model: 'unused/unused', skills: ['C:/skills/a', 'C:/skills/b'] },
      0,
    )
    const config = JSON.parse(await readFile(join(root, 'opencode.json'), 'utf8')) as {
      skills?: unknown
    }
    expect(config.skills).toEqual(['C:/skills/a', 'C:/skills/b'])
  })

  it('空数组不写这个键', async () => {
    const root = await dir()
    await writeAgentConfig({ dir: root, model: 'unused/unused', skills: [] }, 0)
    const config = JSON.parse(await readFile(join(root, 'opencode.json'), 'utf8')) as {
      skills?: unknown
    }
    expect(config.skills).toBeUndefined()
  })
})
