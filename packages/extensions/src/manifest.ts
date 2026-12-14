import { isExtensionName, isCapability, type Capability } from '@wh/contracts'
import { readFile, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

import { ExtensionError } from './errors.ts'
import { SKILL_ENTRY, manifestName, type ExtensionKind } from './layout.ts'
import {
  DEFAULT_TOOL_TIMEOUT_MS,
  MAX_DESCRIPTION_CHARS,
  MAX_MANIFEST_BYTES,
  MAX_TOOL_TIMEOUT_MS,
  MAX_TOOLS,
  isPluginPermission,
  type PluginManifest,
  type PluginToolDecl,
  type SkillFile,
} from './types.ts'

/** 严格 semver（含预发布/构建元数据），版本号不许写范围符。 */
export const STRICT_VERSION =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

const TOOL_NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/

function bad(why: string): never {
  throw new ExtensionError('extension-bad-manifest', why)
}

const record = (raw: unknown, where: string): Record<string, unknown> =>
  typeof raw === 'object' && raw !== null && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : bad(`${where} 必须是对象`)

const text = (raw: unknown, where: string, max = MAX_DESCRIPTION_CHARS): string => {
  if (typeof raw !== 'string' || raw.trim() === '') bad(`${where} 必须是非空字符串`)
  const value = raw.trim()
  if (value.length > max) bad(`${where} 超过 ${max} 字符`)
  return value
}

const version = (raw: unknown, where: string): string => {
  const value = text(raw, where, 128)
  if (!STRICT_VERSION.test(value)) bad(`${where} 不是精确版本：${value}`)
  return value
}

const stringList = (raw: unknown, where: string, max: number): string[] => {
  if (!Array.isArray(raw)) bad(`${where} 必须是数组`)
  if (raw.length > max) bad(`${where} 最多 ${max} 项`)
  return raw.map((item, index) => text(item, `${where}[${index}]`, 128))
}

/** 读清单文件；体积先卡住，坏 JSON 与字段错误都归 `extension-bad-manifest`。 */
async function readManifestFile(
  dir: string,
  kind: ExtensionKind,
): Promise<Record<string, unknown>> {
  const file = join(dir, manifestName(kind))
  const info = await stat(file).catch(() => bad(`缺清单文件 ${manifestName(kind)}`))
  if (!info.isFile()) bad(`${manifestName(kind)} 不是文件`)
  if (info.size > MAX_MANIFEST_BYTES) bad(`${manifestName(kind)} 超过 ${MAX_MANIFEST_BYTES} 字节`)
  const raw = await readFile(file, 'utf8')
  try {
    return record(JSON.parse(raw), manifestName(kind))
  } catch (error) {
    if (error instanceof ExtensionError) throw error
    bad(`${manifestName(kind)} 不是合法 JSON：${(error as Error).message}`)
  }
}

const common = (
  raw: Record<string, unknown>,
  expectedName: string,
): { name: string; version: string; description: string } => {
  if (!isExtensionName(expectedName) || expectedName === 'wh' || expectedName.startsWith('wh-')) {
    throw new ExtensionError(
      'extension-bad-name',
      `安装名 \`${expectedName}\` 不合法（小写字母/数字/短横线，≤40；\`wh\` 前缀保留）`,
    )
  }
  const name = text(raw['name'], 'name', 40)
  if (name !== expectedName) {
    bad(`清单里的 name 是 \`${name}\`，与安装名 \`${expectedName}\` 不一致`)
  }
  return {
    name,
    version: version(raw['version'], 'version'),
    description: text(raw['description'], 'description'),
  }
}

const checkRelative = (raw: unknown, where: string): string => {
  const value = text(raw, where, 200)
  if (isAbsolute(value) || value.includes('\\')) bad(`${where} 必须是正斜杠相对路径：${value}`)
  const segments = value.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    bad(`${where} 不能含空段、\`.\` 或 \`..\`：${value}`)
  }
  return value
}

function tools(raw: unknown): PluginToolDecl[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) bad('tools 必须是数组')
  if (raw.length > MAX_TOOLS) bad(`tools 最多 ${MAX_TOOLS} 项`)
  const seen = new Set<string>()
  return raw.map((item, index) => {
    const where = `tools[${index}]`
    const tool = record(item, where)
    const name = text(tool['name'], `${where}.name`, 40)
    if (!TOOL_NAME.test(name)) bad(`${where}.name 不合法：${name}`)
    if (seen.has(name)) bad(`${where}.name 重复：${name}`)
    seen.add(name)
    const description = text(tool['description'], `${where}.description`)
    const parameters = record(tool['parameters'], `${where}.parameters`)
    if (parameters['type'] !== 'object') bad(`${where}.parameters.type 必须是 "object"`)
    return { name, description, parameters }
  })
}

/** 校验 `plugin.json`，并核对入口文件确实存在。 */
export async function readPluginManifest(
  dir: string,
  expectedName: string,
): Promise<PluginManifest> {
  const raw = await readManifestFile(dir, 'plugin')
  if (raw['api'] !== 1) bad(`api 只接受 1：${JSON.stringify(raw['api'])}`)
  const base = common(raw, expectedName)
  const main = checkRelative(raw['main'], 'main')
  if (!main.endsWith('.js') && !main.endsWith('.mjs')) bad(`main 必须以 .js 或 .mjs 结尾：${main}`)
  const entry = await stat(join(dir, main)).catch(() => bad(`入口文件不存在：${main}`))
  if (!entry.isFile()) bad(`入口不是文件：${main}`)

  let permissions: string[] = []
  if (raw['permissions'] !== undefined) {
    permissions = stringList(raw['permissions'], 'permissions', 5)
    for (const permission of permissions) {
      if (!isPluginPermission(permission)) bad(`未知权限：${permission}`)
    }
    if (new Set(permissions).size !== permissions.length) bad('permissions 有重复项')
  }

  const timeoutMs = raw['timeoutMs']
  if (timeoutMs !== undefined) {
    if (
      typeof timeoutMs !== 'number' ||
      !Number.isInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > MAX_TOOL_TIMEOUT_MS
    ) {
      bad(`timeoutMs 必须是 1..${MAX_TOOL_TIMEOUT_MS} 的整数`)
    }
  }

  return {
    api: 1,
    ...base,
    main,
    permissions: permissions.filter(isPluginPermission),
    timeoutMs: timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS,
    tools: tools(raw['tools']),
  }
}

/** 取 SKILL.md frontmatter 的顶层 `key: value`；只认 `name` 与 `description`。 */
const frontmatter = (text: string): Map<string, string> => {
  const lines = text.split(/\r?\n/)
  if (lines[0]?.trim() !== '---') bad('SKILL.md 必须以 frontmatter 开头')
  const fields = new Map<string, string>()
  let closed = false
  for (const line of lines.slice(1)) {
    if (line.trim() === '---') {
      closed = true
      break
    }
    const at = line.indexOf(':')
    if (at <= 0) continue
    const key = line.slice(0, at).trim()
    const value = line
      .slice(at + 1)
      .trim()
      .replace(/^(['"])(.*)\1$/, '$2')
    fields.set(key, value)
  }
  if (!closed) bad('SKILL.md 的 frontmatter 没有闭合的 ---')
  return fields
}

/** 校验 `skill.json` 与 `SKILL.md`；入口固定，frontmatter 的名字三处一致。 */
export async function readSkillManifest(dir: string, expectedName: string): Promise<SkillFile> {
  const raw = await readManifestFile(dir, 'skill')
  const base = common(raw, expectedName)
  const entry = checkRelative(raw['entry'], 'entry')
  if (entry !== SKILL_ENTRY) bad(`entry 必须是 ${SKILL_ENTRY}：${entry}`)

  let capabilities: Capability[] = []
  if (raw['capabilities'] !== undefined) {
    const list = stringList(raw['capabilities'], 'capabilities', 8)
    for (const capability of list) {
      if (!isCapability(capability)) bad(`未知能力：${capability}`)
    }
    capabilities = list.filter(isCapability)
  }
  const requires = raw['requires'] === undefined ? [] : stringList(raw['requires'], 'requires', 16)

  const file = join(dir, SKILL_ENTRY)
  const info = await stat(file).catch(() => bad(`缺入口文件 ${SKILL_ENTRY}`))
  if (!info.isFile()) bad(`${SKILL_ENTRY} 不是文件`)
  if (info.size > MAX_MANIFEST_BYTES) bad(`${SKILL_ENTRY} 超过 ${MAX_MANIFEST_BYTES} 字节`)
  const fields = frontmatter(await readFile(file, 'utf8'))
  const frontName = fields.get('name')?.trim() ?? ''
  if (frontName !== expectedName) {
    bad(`SKILL.md frontmatter 的 name 是 \`${frontName}\`，与目录名 \`${expectedName}\` 不一致`)
  }
  if ((fields.get('description') ?? '').trim() === '') bad('SKILL.md frontmatter 缺 description')

  return { ...base, entry, capabilities, requires }
}

export const readManifest = async (
  kind: ExtensionKind,
  dir: string,
  expectedName: string,
): Promise<PluginManifest | SkillFile> =>
  kind === 'plugin' ? readPluginManifest(dir, expectedName) : readSkillManifest(dir, expectedName)
