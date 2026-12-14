import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { treeHash } from '../src/hash.ts'
import { install, list, remove } from '../src/install.ts'
import { extensionRoot } from '../src/layout.ts'
import { parseLock, readLock, writeLock } from '../src/lock.ts'
import { resolveSkills } from '../src/resolve.ts'
import { parseNpmSpec } from '../src/source.ts'

let root: string
let data: string

const codeOf = async (fn: () => Promise<unknown>): Promise<string> => {
  try {
    await fn()
    return 'ok'
  } catch (error) {
    return (error as { code?: string }).code ?? 'unknown'
  }
}

const plugin = async (
  parent: string,
  name: string,
  over: Record<string, unknown> = {},
): Promise<string> => {
  const dir = join(parent, name)
  await mkdir(dir, { recursive: true })
  await writeFile(
    join(dir, 'plugin.json'),
    JSON.stringify({
      api: 1,
      name,
      version: '1.0.0',
      description: '探针',
      main: 'index.mjs',
      ...over,
    }),
  )
  await writeFile(join(dir, 'index.mjs'), 'export default () => {}\n')
  return dir
}

const skill = async (
  parent: string,
  name: string,
  front: { name?: string; description?: string } = {},
): Promise<string> => {
  const dir = join(parent, name)
  await mkdir(dir, { recursive: true })
  await writeFile(
    join(dir, 'skill.json'),
    JSON.stringify({ name, version: '1.0.0', description: '写发布说明', entry: 'SKILL.md' }),
  )
  await writeFile(
    join(dir, 'SKILL.md'),
    `---\nname: ${front.name ?? name}\ndescription: ${front.description ?? '写发布说明'}\n---\n\n正文\n`,
  )
  return dir
}

const tarHeader = (name: string, size: number): Buffer => {
  const header = Buffer.alloc(512)
  header.write(name, 0, 100, 'utf8')
  header.write('0000644\0', 100)
  header.write('0000000\0', 108)
  header.write('0000000\0', 116)
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124)
  header.write('00000000000\0', 136)
  header.write('        ', 148)
  header.write('0', 156)
  header.write('ustar\0', 257)
  header.write('00', 263)
  let sum = 0
  for (const byte of header) sum += byte
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148)
  return header
}

const tarball = (files: Record<string, string>): Buffer =>
  gzipSync(
    Buffer.concat([
      ...Object.entries(files).map(([name, body]) => {
        const data = Buffer.from(body)
        return Buffer.concat([
          tarHeader(`package/${name}`, data.length),
          data,
          Buffer.alloc((512 - (data.length % 512)) % 512),
        ])
      }),
      Buffer.alloc(1024),
    ]),
  )

interface Registry {
  readonly server: Server
  readonly url: string
  readonly packages: Map<string, { files: Record<string, string>; integrity?: string }>
}

const registry = async (): Promise<Registry> => {
  const packages = new Map<string, { files: Record<string, string>; integrity?: string }>()
  const server = createServer((req, res) => {
    const url = decodeURIComponent(req.url ?? '/')
    const meta = /^\/([^/]+)\/(\d+\.\d+\.\d+)$/.exec(url)
    if (meta?.[1] !== undefined && meta[1] !== undefined) {
      const found = packages.get(`${meta[1]}@${meta[2]}`)
      if (found === undefined) {
        res.writeHead(404).end()
        return
      }
      const bytes = tarball(found.files)
      const integrity =
        found.integrity ?? `sha512-${createHash('sha512').update(bytes).digest('base64')}`
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          version: meta[2],
          dist: { tarball: `http://127.0.0.1:${port}/-/pkg.tgz`, integrity },
        }),
      )
      latest = bytes
      return
    }
    if (url === '/-/pkg.tgz' && latest !== undefined) {
      res.writeHead(200).end(latest)
      return
    }
    res.writeHead(404).end()
  })
  let latest: Buffer | undefined
  let port = 0
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  port = typeof address === 'object' && address !== null ? address.port : 0
  return { server, url: `http://127.0.0.1:${port}`, packages }
}

const npmFiles = (name: string, over: Record<string, unknown> = {}): Record<string, string> => ({
  'package.json': JSON.stringify({ name, version: '1.0.0' }),
  'plugin.json': JSON.stringify({
    api: 1,
    name,
    version: '1.0.0',
    description: '探针',
    main: 'index.mjs',
    ...over,
  }),
  'index.mjs': 'export default () => {}\n',
})

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'wh-ext-'))
  data = join(root, 'data')
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('目录哈希', () => {
  it('同内容同哈希，改内容和改名都会变', async () => {
    const dir = await plugin(root, 'echo')
    const first = await treeHash(dir)
    expect((await treeHash(dir)).sha256).toBe(first.sha256)
    await writeFile(join(dir, 'index.mjs'), 'export default () => 1\n')
    expect((await treeHash(dir)).sha256).not.toBe(first.sha256)
    await writeFile(join(dir, 'extra.txt'), 'x')
    expect(await treeHash(dir)).toMatchObject({ files: expect.any(Number) })
    expect((await treeHash(dir)).files).toBe(3)
  })
})

describe('本地安装', () => {
  it('安装、列状态、同源重复不产生第二份、卸载', async () => {
    const source = await plugin(root, 'echo')
    const result = await install({ dataRoot: data, kind: 'plugin', name: 'echo', path: source })
    expect(result.duplicate).toBe(false)
    expect(await readFile(join(extensionRoot(data, 'plugin', 'echo'), 'index.mjs'), 'utf8')).toBe(
      'export default () => {}\n',
    )
    expect((await list(data, 'plugin')).map((entry) => entry.state)).toEqual(['installed'])

    const again = await install({ dataRoot: data, kind: 'plugin', name: 'echo', path: source })
    expect(again.duplicate).toBe(true)
    expect(
      (await readdir(join(data, 'plugins'))).filter(
        (name) => !name.startsWith('.') && name !== 'lock.json',
      ),
    ).toEqual(['echo'])

    const removed = await remove(data, 'plugin', 'echo')
    expect(removed.version).toBe('1.0.0')
    expect(await readLock(data, 'plugin')).toEqual({})
  })

  it('内容变了拒装，allowDrift 重钉', async () => {
    const source = await plugin(root, 'echo')
    await install({ dataRoot: data, kind: 'plugin', name: 'echo', path: source })
    await writeFile(join(source, 'index.mjs'), 'export default () => 2\n')
    expect(
      await codeOf(() => install({ dataRoot: data, kind: 'plugin', name: 'echo', path: source })),
    ).toBe('extension-drift')
    const repinned = await install({
      dataRoot: data,
      kind: 'plugin',
      name: 'echo',
      path: source,
      allowDrift: true,
    })
    expect(repinned.repinned).toBe(true)
    const entry = (await readLock(data, 'plugin'))['echo']
    expect(entry?.treeSha).toBe(repinned.treeSha)
  })

  it('换来源要 allowDrift，否则冲突', async () => {
    await install({
      dataRoot: data,
      kind: 'plugin',
      name: 'echo',
      path: await plugin(root, 'echo'),
    })
    const other = await plugin(join(root, 'other'), 'echo')
    expect(
      await codeOf(() => install({ dataRoot: data, kind: 'plugin', name: 'echo', path: other })),
    ).toBe('extension-conflict')
    await install({ dataRoot: data, kind: 'plugin', name: 'echo', path: other, allowDrift: true })
  })

  it('目录不在时 list 报 residue，remove 仍能清 lock', async () => {
    const source = await plugin(root, 'echo')
    await install({ dataRoot: data, kind: 'plugin', name: 'echo', path: source })
    await rm(extensionRoot(data, 'plugin', 'echo'), { recursive: true })
    expect((await list(data, 'plugin'))[0]?.state).toBe('residue')
    const removed = await remove(data, 'plugin', 'echo')
    expect(removed.notes).toHaveLength(1)
  })

  it('没装过 remove 报 missing', async () => {
    expect(await codeOf(() => remove(data, 'plugin', 'nope'))).toBe('extension-missing')
  })

  it('来源必须且只能一个', async () => {
    expect(await codeOf(() => install({ dataRoot: data, kind: 'plugin', name: 'echo' }))).toBe(
      'extension-source',
    )
    expect(
      await codeOf(() =>
        install({ dataRoot: data, kind: 'plugin', name: 'echo', path: root, npm: 'x@1.0.0' }),
      ),
    ).toBe('extension-source')
  })

  it('本地来源要绝对路径', async () => {
    await plugin(root, 'echo')
    expect(
      await codeOf(() =>
        install({ dataRoot: data, kind: 'plugin', name: 'echo', path: '.tmp/nowhere' }),
      ),
    ).toBe('extension-source')
  })

  it('wh 前缀与坏名字拒装', async () => {
    const source = await plugin(root, 'echo')
    expect(
      await codeOf(() =>
        install({ dataRoot: data, kind: 'plugin', name: 'wh-echo', path: source }),
      ),
    ).toBe('extension-bad-name')
    expect(
      await codeOf(() => install({ dataRoot: data, kind: 'plugin', name: 'Echo', path: source })),
    ).toBe('extension-bad-name')
  })
})

describe('清单校验', () => {
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ['api 不是 1', { api: 2 }, 'extension-bad-manifest'],
    ['main 逃出目录', { main: '../index.mjs' }, 'extension-bad-manifest'],
    ['main 不存在', { main: 'nope.mjs' }, 'extension-bad-manifest'],
    ['main 后缀不对', { main: 'index.txt' }, 'extension-bad-manifest'],
    ['权限不认识', { permissions: ['root'] }, 'extension-bad-manifest'],
    ['超时超硬顶', { timeoutMs: 400_000 }, 'extension-bad-manifest'],
    [
      '工具名带点',
      { tools: [{ name: 'a.b', description: 'x', parameters: { type: 'object' } }] },
      'extension-bad-manifest',
    ],
    [
      '工具参数不是 object',
      { tools: [{ name: 'a', description: 'x', parameters: { type: 'array' } }] },
      'extension-bad-manifest',
    ],
    ['版本是范围', { version: '^1.0.0' }, 'extension-bad-manifest'],
  ]

  it.each(cases)('%s', async (_label, over, code) => {
    const source = await plugin(root, 'echo', over)
    expect(
      await codeOf(() => install({ dataRoot: data, kind: 'plugin', name: 'echo', path: source })),
    ).toBe(code)
  })

  it('清单名字与安装名不一致', async () => {
    const source = await plugin(root, 'other')
    expect(
      await codeOf(() => install({ dataRoot: data, kind: 'plugin', name: 'echo', path: source })),
    ).toBe('extension-bad-manifest')
  })
})

describe('skill', () => {
  it('装、列、卸', async () => {
    const source = await skill(root, 'release-notes')
    await install({ dataRoot: data, kind: 'skill', name: 'release-notes', path: source })
    expect((await list(data, 'skill'))[0]?.state).toBe('installed')
    await remove(data, 'skill', 'release-notes')
    expect(await readLock(data, 'skill')).toEqual({})
  })

  it('frontmatter 名字不一致', async () => {
    const source = await skill(root, 'release-notes', { name: 'other' })
    expect(
      await codeOf(() =>
        install({ dataRoot: data, kind: 'skill', name: 'release-notes', path: source }),
      ),
    ).toBe('extension-bad-manifest')
  })

  it('缺 description', async () => {
    const source = await skill(root, 'release-notes', { description: '' })
    expect(
      await codeOf(() =>
        install({ dataRoot: data, kind: 'skill', name: 'release-notes', path: source }),
      ),
    ).toBe('extension-bad-manifest')
  })

  it('entry 不是 SKILL.md', async () => {
    const source = await skill(root, 'release-notes')
    await writeFile(
      join(source, 'skill.json'),
      JSON.stringify({
        name: 'release-notes',
        version: '1.0.0',
        description: 'x',
        entry: 'README.md',
      }),
    )
    expect(
      await codeOf(() =>
        install({ dataRoot: data, kind: 'skill', name: 'release-notes', path: source }),
      ),
    ).toBe('extension-bad-manifest')
  })
})

describe('skill 解析', () => {
  const installSkill = async (name: string): Promise<void> => {
    const source = await skill(root, name)
    await install({ dataRoot: data, kind: 'skill', name, path: source })
  }

  it('解析出绝对目录与 lock 的哈希', async () => {
    await installSkill('release-notes')
    const [ref] = await resolveSkills(data, ['release-notes'])
    expect(ref?.name).toBe('release-notes')
    expect(ref?.root).toBe(resolve(data, 'skills', 'release-notes'))
    expect(ref?.sha256).toBe((await readLock(data, 'skill'))['release-notes']?.treeSha)
  })

  it('空集合直接空，不读盘', async () => {
    expect(await resolveSkills(data, [])).toEqual([])
  })

  it('重复名只回一条', async () => {
    await installSkill('release-notes')
    expect(await resolveSkills(data, ['release-notes', 'release-notes'])).toHaveLength(1)
  })

  it('没装报 skill-not-found', async () => {
    expect(await codeOf(() => resolveSkills(data, ['nope']))).toBe('skill-not-found')
  })

  it('停用报 skill-not-found', async () => {
    await installSkill('release-notes')
    const lock = await readLock(data, 'skill')
    await writeLock(data, 'skill', {
      ...lock,
      'release-notes': { ...lock['release-notes']!, enabled: false },
    })
    expect(await codeOf(() => resolveSkills(data, ['release-notes']))).toBe('skill-not-found')
  })

  it('目录被删报 skill-drift', async () => {
    await installSkill('release-notes')
    await rm(join(data, 'skills', 'release-notes'), { recursive: true, force: true })
    expect(await codeOf(() => resolveSkills(data, ['release-notes']))).toBe('skill-drift')
  })

  it('内容被改报 skill-drift', async () => {
    await installSkill('release-notes')
    await writeFile(join(data, 'skills', 'release-notes', 'SKILL.md'), '改了\n')
    expect(await codeOf(() => resolveSkills(data, ['release-notes']))).toBe('skill-drift')
  })

  it('缺 skill.json 报 skill-drift', async () => {
    await installSkill('release-notes')
    const dir = join(data, 'skills', 'release-notes')
    await rm(join(dir, 'skill.json'))
    // 少一个文件哈希也对不上，先按新内容重钉，再只留缺清单这一条。
    const tree = await treeHash(dir)
    const lock = await readLock(data, 'skill')
    await writeLock(data, 'skill', {
      ...lock,
      'release-notes': { ...lock['release-notes']!, treeSha: tree.sha256 },
    })
    expect(await codeOf(() => resolveSkills(data, ['release-notes']))).toBe('skill-drift')
  })

  it('好坏混着报，一次收全且优先说漂移', async () => {
    await installSkill('release-notes')
    const dir = join(data, 'skills', 'release-notes')
    await rm(join(dir, 'SKILL.md'))
    const error = await resolveSkills(data, ['nope', 'release-notes']).catch((e: unknown) => e)
    expect((error as { code?: string }).code).toBe('skill-drift')
    expect((error as Error).message).toContain('nope')
    expect((error as Error).message).toContain('release-notes')
  })
})

describe('npm 来源', () => {
  let reg: Registry

  beforeEach(async () => {
    reg = await registry()
  })

  afterEach(async () => {
    await new Promise<void>((resolve) => reg.server.close(() => resolve()))
  })

  it('精确版本、integrity 核对后安装', async () => {
    reg.packages.set('echo@1.0.0', { files: npmFiles('echo') })
    const result = await install({
      dataRoot: data,
      kind: 'plugin',
      name: 'echo',
      npm: 'echo@1.0.0',
      registry: reg.url,
    })
    expect(result.version).toBe('1.0.0')
    const entry = (await readLock(data, 'plugin'))['echo']
    expect(entry?.source.kind).toBe('npm')
  })

  it('latest、^、不带版本都拒', async () => {
    for (const spec of ['echo@latest', 'echo@^1.0.0', 'echo@~1.0.0', 'echo']) {
      expect(
        await codeOf(() => install({ dataRoot: data, kind: 'plugin', name: 'echo', npm: spec })),
      ).toBe('extension-latest')
    }
  })

  it('integrity 不符拒装且不留目录', async () => {
    reg.packages.set('echo@1.0.0', { files: npmFiles('echo'), integrity: 'sha512-AAAA' })
    expect(
      await codeOf(() =>
        install({
          dataRoot: data,
          kind: 'plugin',
          name: 'echo',
          npm: 'echo@1.0.0',
          registry: reg.url,
        }),
      ),
    ).toBe('extension-integrity')
    expect(
      (await readdir(join(data, 'plugins')).catch(() => [] as string[])).filter(
        (name) => !name.startsWith('.') && name !== 'lock.json',
      ),
    ).toEqual([])
  })

  it('清单版本与 npm 版本不一致', async () => {
    reg.packages.set('echo@1.0.0', { files: npmFiles('echo', { version: '2.0.0' }) })
    expect(
      await codeOf(() =>
        install({
          dataRoot: data,
          kind: 'plugin',
          name: 'echo',
          npm: 'echo@1.0.0',
          registry: reg.url,
        }),
      ),
    ).toBe('extension-bad-manifest')
  })

  it('包里没有 plugin.json', async () => {
    const files = npmFiles('echo')
    delete files['plugin.json']
    reg.packages.set('echo@1.0.0', { files })
    expect(
      await codeOf(() =>
        install({
          dataRoot: data,
          kind: 'plugin',
          name: 'echo',
          npm: 'echo@1.0.0',
          registry: reg.url,
        }),
      ),
    ).toBe('extension-bad-manifest')
  })
})

describe('lock', () => {
  it('坏 JSON、坏 treeSha 都报 corrupt', () => {
    expect(() => parseLock('{', 'plugin')).toThrowError(/合法 JSON/)
    expect(() =>
      parseLock(
        JSON.stringify({
          echo: {
            version: '1.0.0',
            treeSha: 'x',
            installedAt: 1,
            enabled: true,
            source: { kind: 'local', path: '/a' },
          },
        }),
        'plugin',
      ),
    ).toThrowError(/treeSha/)
  })

  it('并发装不同名字都留下，装同名只有一份', async () => {
    const names = ['a', 'b', 'c']
    await Promise.all(
      names.map(async (name) =>
        install({ dataRoot: data, kind: 'plugin', name, path: await plugin(root, name) }),
      ),
    )
    expect(Object.keys(await readLock(data, 'plugin')).sort()).toEqual(names)
    const same = await plugin(root, 'same')
    await Promise.all([
      install({ dataRoot: data, kind: 'plugin', name: 'same', path: same }),
      install({ dataRoot: data, kind: 'plugin', name: 'same', path: same }),
    ])
    expect((await list(data, 'plugin')).filter((entry) => entry.name === 'same')).toHaveLength(1)
  })
})

describe('npm spec', () => {
  it('scoped 包也认', () => {
    expect(parseNpmSpec('@scope/echo@1.2.3')).toEqual({ name: '@scope/echo', version: '1.2.3' })
  })
})
