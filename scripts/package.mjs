#!/usr/bin/env node
/**
 * 出一个平台的安装件。
 *
 * 布局按 ADR-0002：`app/` 只读、整版替换；`data/` 可写、升级不碰。
 * 产物在 `out/<platform>/`，脚本自己先跑一遍 `harness doctor` 当冒烟。
 *
 * 用法：node scripts/package.mjs --platform win32-x64 [--no-install] [--keep]
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const NODE_VERSION = '22.24.0'
const OPENCODE_VERSION = '1.18.31'

/** 只做这三条线；别的平台直接报错，不猜。 */
const PLATFORMS = {
  'win32-x64': {
    nodeArtifact: `node-v${NODE_VERSION}-win-x64.zip`,
    nodeBinary: 'node-v%s-win-x64/node.exe',
    opencodeOs: 'win32',
    opencodeCpu: 'x64',
    opencodePackage: 'opencode-windows-x64',
    opencodeBinary: 'bin/opencode.exe',
    execMagic: 'MZ',
    launchers: ['harness.cmd'],
  },
  'linux-x64': {
    nodeArtifact: `node-v${NODE_VERSION}-linux-x64.tar.gz`,
    nodeBinary: 'node-v%s-linux-x64/bin/node',
    opencodeOs: 'linux',
    opencodeCpu: 'x64',
    opencodePackage: 'opencode-linux-x64',
    opencodeBinary: 'bin/opencode',
    execMagic: '\u007fELF',
    launchers: ['harness'],
  },
  'linux-arm64': {
    nodeArtifact: `node-v${NODE_VERSION}-linux-arm64.tar.gz`,
    nodeBinary: 'node-v%s-linux-arm64/bin/node',
    opencodeOs: 'linux',
    opencodeCpu: 'arm64',
    opencodePackage: 'opencode-linux-arm64',
    opencodeBinary: 'bin/opencode',
    execMagic: '\u007fELF',
    launchers: ['harness'],
  },
}

const args = process.argv.slice(2)
const flag = (name) => args.includes(`--${name}`)
const option = (name) => {
  const index = args.indexOf(`--${name}`)
  return index < 0 ? undefined : args[index + 1]
}

const platform = option('platform')
const spec = PLATFORMS[platform]
if (spec === undefined) {
  console.error(`--platform 必填，可选：${Object.keys(PLATFORMS).join(' / ')}`)
  process.exit(1)
}

const root = resolve(import.meta.dirname, '..')
const out = join(root, 'out', platform)
const app = join(out, 'app')
const data = join(out, 'data')
const staging = join(out, '.staging')

/** `shell: true` 时 node 不会替参数加引号，路径带空格（如 NSIS）会散架，自己拼。 */
const run = (command, argv = [], cwd = root) => {
  const quote = (value) => (/\s/.test(value) ? `"${value}"` : value)
  const line = [quote(command), ...argv.map(quote)].join(' ')
  execFileSync(line, { cwd, stdio: 'inherit', shell: true })
}

const sha256 = async (file) => {
  const hash = createHash('sha256')
  hash.update(await readFile(file))
  return hash.digest('hex')
}

/** 包里的 @wh/* 指向 dist 产物，删掉部署时带出来的源码与测试。 */
async function pruneApp() {
  const pkgFile = join(app, 'package.json')
  const pkg = JSON.parse(await readFile(pkgFile, 'utf8'))
  const version = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version

  const fixExports = async (dir) => {
    const file = join(dir, 'package.json')
    if (!existsSync(file)) return
    const manifest = JSON.parse(await readFile(file, 'utf8'))
    if (typeof manifest.exports === 'object' && manifest.exports !== null) {
      manifest.exports = Object.fromEntries(
        Object.entries(manifest.exports).map(([key, value]) => [
          key,
          typeof value === 'string' && value.startsWith('./src/')
            ? value.replace(/^\.\/src\//, './dist/src/').replace(/\.ts$/, '.js')
            : value,
        ]),
      )
    }
    if (typeof manifest.types === 'string' && manifest.types.startsWith('./src/')) {
      manifest.types = manifest.types.replace(/^\.\/src\//, './dist/src/').replace(/\.ts$/, '.d.ts')
    }
    delete manifest.files
    delete manifest.private
    await writeFile(file, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  }

  const whDir = join(app, 'node_modules', '@wh')
  for (const name of await readdir(whDir)) {
    const dir = join(whDir, name)
    await fixExports(dir)
    await rm(join(dir, 'src'), { recursive: true, force: true })
    await rm(join(dir, 'test'), { recursive: true, force: true })
    await rm(join(dir, 'dist', 'test'), { recursive: true, force: true })
    await rm(join(dir, 'tsconfig.json'), { force: true })
    await rm(join(dir, 'pnpm-lock.yaml'), { force: true })
    await rm(join(dir, 'pnpm-workspace.yaml'), { force: true })
    const release = join(dir, 'build', 'Release')
    if (existsSync(release)) {
      for (const entry of await readdir(release)) {
        if (entry === 'wh_job.node') continue
        await rm(join(release, entry), { recursive: true, force: true })
      }
      await chmod(join(release, 'wh_job.node'), 0o755).catch(() => {})
    }
  }

  pkg.name = 'workHarness'
  pkg.version = version
  pkg.description = '上下文包工作流执行器'
  pkg.bin = { harness: 'bin/harness.cmd' }
  delete pkg.devDependencies
  delete pkg.private
  await writeFile(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')
  await rm(join(app, 'pnpm-lock.yaml'), { force: true })
  await rm(join(app, 'pnpm-workspace.yaml'), { force: true })
  await rm(join(app, 'src'), { recursive: true, force: true })
  await rm(join(app, 'dist', 'test'), { recursive: true, force: true })
}

async function installRuntime() {
  const base = `https://nodejs.org/dist/v${NODE_VERSION}`
  const sums = await (await fetch(`${base}/SHASUMS256.txt`)).text()
  const line = sums.split('\n').find((row) => row.endsWith(` ${spec.nodeArtifact}`))
  if (line === undefined) throw new Error(`SHASUMS256.txt 里没有 ${spec.nodeArtifact}`)
  const expected = line.split(/\s+/)[0]

  const archive = join(staging, spec.nodeArtifact)
  const response = await fetch(`${base}/${spec.nodeArtifact}`)
  if (!response.ok) throw new Error(`下载 ${spec.nodeArtifact} 失败：${response.status}`)
  await writeFile(archive, Buffer.from(await response.arrayBuffer()))

  const actual = await sha256(archive)
  if (actual !== expected) throw new Error(`node 校验不符：${actual} != ${expected}`)

  // 只取 `bin/node`：整包解在 Windows 上会因 npm/npx 的软链报错（权限不够建不了）。
  const member = spec.nodeBinary.replace('%s', NODE_VERSION)
  run('tar', ['-xf', archive, '-C', staging, member])
  const binary = join(staging, member)
  if (!existsSync(binary)) throw new Error(`解包后没拿到 ${member}`)
  await mkdir(join(app, 'runtime'), { recursive: true })
  const target = join(app, 'runtime', spec.opencodeOs === 'win32' ? 'node.exe' : 'node')
  await cp(binary, target)
  await chmod(target, 0o755)
}

async function installOpencode() {
  const temp = join(staging, 'opencode')
  await mkdir(temp, { recursive: true })
  const installed = join(temp, 'node_modules')
  // 不带 scripts：postinstall 判断平台用的是宿主 os.arch，交叉打包时会把 linux 包塞成 windows 的。
  run('npm', [
    'install',
    `opencode-ai@${OPENCODE_VERSION}`,
    '--omit',
    'dev',
    '--ignore-scripts',
    '--no-package-lock',
    '--no-audit',
    '--no-fund',
    `--os=${spec.opencodeOs}`,
    `--cpu=${spec.opencodeCpu}`,
    '--prefix',
    temp,
  ])

  // opencode-ai 的 bin 固定叫 bin/opencode.exe（平台无关），二进制在平台包里。
  const source = join(installed, spec.opencodePackage, spec.opencodeBinary)
  if (!existsSync(source)) throw new Error(`npm 没装上 ${spec.opencodePackage}`)
  const head = (await readFile(source)).subarray(0, 4).toString('latin1')
  if (!head.startsWith(spec.execMagic)) {
    throw new Error(`${source} 不像 ${spec.opencodeOs} 可执行文件`)
  }

  const aiDir = join(installed, 'opencode-ai')
  await cp(source, join(aiDir, 'bin', 'opencode.exe'))
  await rm(join(aiDir, 'postinstall.mjs'), { force: true })
  await chmod(join(aiDir, 'bin', 'opencode.exe'), 0o755)

  await mkdir(join(app, 'node_modules'), { recursive: true })
  await cp(aiDir, join(app, 'node_modules', 'opencode-ai'), { recursive: true })
}

const LAUNCHERS = {
  'harness.cmd': `@echo off
setlocal
set "WH_HOME=%~dp0..\\.."
set "PATH=%WH_HOME%\\app\\runtime;%WH_HOME%\\app\\node_modules\\.bin;%PATH%"
"%WH_HOME%\\app\\runtime\\node.exe" "%WH_HOME%\\app\\dist\\src\\cli.js" %*
`,
  harness: `#!/bin/sh
set -e
# 入口是 ~/.local/bin/harness 软链，得先解出真实路径再往上两级。
self=$(readlink -f "$0")
WH_HOME=$(cd "$(dirname "$self")/../.." && pwd)
export WH_HOME
PATH="$WH_HOME/app/runtime:$WH_HOME/app/node_modules/.bin:$PATH"
export PATH
exec "$WH_HOME/app/runtime/node" "$WH_HOME/app/dist/src/cli.js" "$@"
`,
}

async function writeLaunchers() {
  await mkdir(join(app, 'bin'), { recursive: true })
  for (const name of spec.launchers) {
    const file = join(app, 'bin', name)
    await writeFile(file, LAUNCHERS[name], 'utf8')
    await chmod(file, 0o755)
  }
  if (spec.opencodeOs === 'win32') {
    await cp(join(root, 'docs', 'distribution', 'path-user.ps1'), join(app, 'bin', 'path-user.ps1'))
    await cp(
      join(root, 'docs', 'distribution', 'uninstall-app.ps1'),
      join(app, 'bin', 'uninstall-app.ps1'),
    )
  }
}

async function selfCheck() {
  const hostKey = `${process.platform}-${process.arch}`
  if (hostKey !== platform) {
    console.log(`跳过冒烟：本机 ${hostKey}，产物是 ${platform}`)
    return
  }
  const launcher =
    spec.opencodeOs === 'win32' ? join(app, 'bin', 'harness.cmd') : join(app, 'bin', 'harness')
  run(launcher, ['doctor'], out)
  run(launcher, ['graph', 'lint'], out)
}

async function archive(version) {
  const name = nameFor(version)
  if (spec.opencodeOs === 'win32') {
    run('tar', ['-a', '-c', '-f', join(out, `${name}.zip`), 'app', 'data'], out)
    return [`${name}.zip`]
  }
  await cp(join(root, 'docs', 'distribution', 'install.sh'), join(out, 'install.sh'))
  await chmod(join(out, 'install.sh'), 0o755)
  run('tar', ['-czf', join(out, `${name}.tar.gz`), 'app', 'data', 'install.sh'], out)
  return [`${name}.tar.gz`, 'install.sh']
}

/** Windows 另外出 NSIS 安装器；本机没有 makensis 就跳过并说清楚。 */
async function buildInstaller(version) {
  if (spec.opencodeOs !== 'win32') return []
  const file = `${nameFor(version)}-setup.exe`
  const template = await readFile(join(root, 'docs', 'distribution', 'installer.nsi'), 'utf8')
  // NSIS 靠 BOM 认 UTF-8，没有就在 ACP 下把中文读坏。
  await writeFile(
    join(out, 'installer.nsi'),
    `\uFEFF${template.replaceAll('__VERSION__', version)}`,
    'utf8',
  )

  const makensis = [
    'C:\\Program Files (x86)\\NSIS\\makensis.exe',
    'C:\\Program Files\\NSIS\\makensis.exe',
  ].find((path) => existsSync(path))
  let command = makensis
  if (command === undefined) {
    try {
      execFileSync('makensis', ['/VERSION'], { stdio: 'ignore' })
      command = 'makensis'
    } catch {
      console.warn('\n没有 makensis，跳过安装器（zip 仍然可用）')
      return []
    }
  }
  run(command, ['installer.nsi'], out)
  return [file]
}

const nameFor = (version) => `workHarness-${version}-${platform}`

async function main() {
  const version = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version
  await rm(out, { recursive: true, force: true })
  await mkdir(staging, { recursive: true })

  if (!flag('no-install')) {
    run('pnpm', ['install', '--frozen-lockfile'])
    run('pnpm', ['exec', 'tsc', '-b'])
  }

  run('pnpm', [
    'deploy',
    '--filter',
    '@wh/kernel',
    '--prod',
    '--config.ignore-scripts=true',
    '--config.node-linker=hoisted',
    app,
  ])

  await pruneApp()
  await installRuntime()
  await installOpencode()

  await cp(join(root, 'graphs', '_reference'), join(app, 'graphs', '_reference'), {
    recursive: true,
  })
  await writeLaunchers()

  for (const dir of ['runs', 'cas', 'graphs', 'providers', 'logs']) {
    await mkdir(join(data, dir), { recursive: true })
    await writeFile(join(data, dir, '.gitkeep'), '')
  }

  await selfCheck()

  const files = await archive(version)
  if (!flag('no-installer')) files.push(...(await buildInstaller(version)))
  const sums = []
  for (const file of files) sums.push(`${await sha256(join(out, file))}  ${file}`)
  await writeFile(join(out, 'SHA256SUMS'), `${sums.join('\n')}\n`, 'utf8')

  if (!flag('keep')) await rm(staging, { recursive: true, force: true })
  console.log(`\n产物在 ${out}`)
  for (const line of sums) console.log(`  ${line}`)
}

await main()
