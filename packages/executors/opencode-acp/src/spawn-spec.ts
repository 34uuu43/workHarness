import { accessSync, constants, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

/**
 * 在 Windows 上把命令解析成能直接 spawn 的形式。
 *
 * 两个坑，缺一不可：
 * 1. `spawn('opencode', ...)` 找不到 `.CMD` 垫片（EINVAL/ENOENT），必须自己按
 *    `PATH` × `PATHEXT` 找到真实文件。
 * 2. `.cmd`/`.bat` 不能直接 spawn，要经 `cmd.exe /d /s /c`；命令串必须整段
 *    透传（`windowsVerbatimArguments`），否则 Node 会给整段再加一层引号，
 *    cmd 会把含空格的路径劈开。
 *
 * 非 Windows 原样返回，不做任何改写。
 */
export interface SpawnSpec {
  readonly file: string
  readonly args: readonly string[]
  /** 命令串已自行拼好引号，spawn 时不再转义。 */
  readonly verbatim: boolean
}

const COMSPEC = process.env['ComSpec'] ?? 'C:\\Windows\\System32\\cmd.exe'
const isWin = process.platform === 'win32'

const quote = (text: string): string => `"${text.replace(/"/g, '""')}"`

const usable = (file: string): boolean => {
  try {
    if (!statSync(file).isFile()) return false
    accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** 按 `PATH` × `PATHEXT` 找可执行文件；调用方已给出扩展名时不再补。 */
function search(command: string): string | null {
  if (command.includes('/') || command.includes('\\')) {
    return usable(command) ? command : null
  }
  const exts = (process.env['PATHEXT'] ?? '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .filter((ext) => ext.length > 0)
  const dirs = (process.env['PATH'] ?? '').split(';').filter((dir) => dir.length > 0)

  for (const dir of dirs) {
    for (const ext of exts) {
      const file = join(dir, `${command}${ext}`)
      if (usable(file)) return file
    }
  }
  return null
}

export function spawnSpec(command: string, args: readonly string[]): SpawnSpec {
  if (!isWin) return { file: command, args, verbatim: false }

  const found = search(command)
  if (found === null) return { file: command, args, verbatim: false }

  if (/\.(cmd|bat)$/i.test(found)) {
    const line = `"${quote(found)} ${args.map(quote).join(' ')}"`
    return { file: COMSPEC, args: ['/d', '/s', '/c', line], verbatim: true }
  }
  return { file: isAbsolute(found) ? found : command, args, verbatim: false }
}
