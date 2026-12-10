import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BadHomeError, resolveHome, seedGraphs } from '../src/index.ts'

const dirs: string[] = []

async function temp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'wh-home-'))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe('安装根解析', () => {
  it('WH_HOME 指向带 app/ 的目录时按安装态解析', async () => {
    const home = await temp()
    await mkdir(join(home, 'app'), { recursive: true })
    const resolved = resolveHome({ WH_HOME: home })
    expect(resolved.installed).toBe(true)
    expect(resolved.app).toBe(join(home, 'app'))
    expect(resolved.data).toBe(join(home, 'data'))
    expect(resolved.graphs).toBe(join(home, 'data', 'graphs'))
  })

  it('WH_DATA / WH_GRAPHS 能覆盖默认位置', async () => {
    const home = await temp()
    const other = await temp()
    await mkdir(join(home, 'app'), { recursive: true })
    const resolved = resolveHome({ WH_HOME: home, WH_DATA: other, WH_GRAPHS: 'custom' })
    expect(resolved.data).toBe(other)
    expect(resolved.graphs).toBe(join(home, 'custom'))
  })

  it('WH_HOME 没有 app/ 就报 bad-home，不猜', async () => {
    const home = await temp()
    expect(() => resolveHome({ WH_HOME: home })).toThrow(BadHomeError)
  })

  it('没有 WH_HOME 时回落仓库根（开发态）', () => {
    const resolved = resolveHome({})
    expect(resolved.installed).toBe(false)
    expect(resolved.home.endsWith('workHarness')).toBe(true)
    expect(resolved.graphs).toBe(join(resolved.home, 'graphs'))
  })
})

describe('首跑 seed 参考图', () => {
  it('安装态把 app/graphs/_reference 铺到 data/graphs/_reference', async () => {
    const home = await temp()
    await mkdir(join(home, 'app', 'graphs', '_reference', 'demo'), { recursive: true })
    await writeFile(join(home, 'app', 'graphs', '_reference', 'demo', 'v1.yaml'), 'id: demo\n')
    const resolved = resolveHome({ WH_HOME: home })

    await seedGraphs(resolved)
    const seeded = join(resolved.data, 'graphs', '_reference', 'demo', 'v1.yaml')
    expect(await (await import('node:fs/promises')).readFile(seeded, 'utf8')).toBe('id: demo\n')

    // 再跑一次不覆盖：用户改过的保留。
    await writeFile(seeded, 'id: demo # 改过\n')
    await seedGraphs(resolved)
    expect(await (await import('node:fs/promises')).readFile(seeded, 'utf8')).toContain('改过')
  })

  it('源码直跑不 seed', async () => {
    const home = await temp()
    await mkdir(join(home, 'graphs'), { recursive: true })
    await seedGraphs({
      home,
      app: home,
      data: home,
      graphs: join(home, 'graphs'),
      installed: false,
    })
    expect(await (await import('node:fs/promises')).readdir(home)).toEqual(['graphs'])
  })
})
