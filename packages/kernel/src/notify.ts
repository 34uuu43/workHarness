import { execFile } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { RunId } from '@wh/contracts'
import type { QueueEntry } from '@wh/queue'
import { boardPath } from '@wh/runs'

export type Verdict = 'done' | 'dead' | 'budget-exceeded' | 'interrupted'

export interface NotifyDeps {
  /** 测试替身；缺省在本机 Windows 发 toast。 */
  readonly desktop?: (title: string, body: string) => Promise<void>
  readonly fetch?: typeof fetch
  readonly sleep?: (ms: number) => Promise<void>
  readonly log?: (line: string) => void
}

interface Config {
  readonly url: string
  readonly secret: string
}

export const NOTIFY_FILE = 'notify.json'
export const notifyConfig = (dataRoot: string): string => join(dataRoot, 'queue', NOTIFY_FILE)

const TIMEOUT_MS = 5_000
const RETRY_MS = 300

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

const escapeXml = (text: string): string =>
  text.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`)

/** 本机 toast 走 WinRT；失败静默，绝不挡队列。 */
async function toast(title: string, body: string): Promise<void> {
  if (process.platform !== 'win32' || process.env['WH_NO_TOAST'] === '1') return
  const app = 'workHarness'
  const xml = escapeXml(
    `<toast><visual><binding template="ToastGeneric"><text>${title}</text><text>${body}</text></binding></visual></toast>`,
  )
  const script = [
    '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime] > $null',
    '$doc = New-Object Windows.Data.Xml.Dom.XmlDocument',
    `$doc.LoadXml('${xml.replace(/'/g, "''")}')`,
    `$toast = New-Object Windows.UI.Notifications.ToastNotification $doc`,
    `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${app}').Show($toast)`,
  ].join('; ')
  await new Promise<void>((done) => {
    execFile(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: TIMEOUT_MS, windowsHide: true },
      () => done(),
    )
  })
}

async function readConfig(file: string): Promise<Config | undefined> {
  let raw: unknown
  try {
    raw = JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return undefined
  }
  if (typeof raw !== 'object' || raw === null) return undefined
  const record = raw as Record<string, unknown>
  const url = record['url']
  const secret = record['secret']
  if (typeof url !== 'string' || url === '' || typeof secret !== 'string' || secret === '') {
    return undefined
  }
  return { url, secret }
}

/**
 * 终态通知：桌面 + 一个 IM webhook。
 *
 * 两个出口各自失败各自吞；同一份载荷最多重试一次。返回值永远是 `Promise<void>`，
 * 调用方不用 try。载荷只有图、判定、runId、原因与 board 路径，不含连接表与 key。
 */
export function createNotifier(
  dataRoot: string,
  deps: NotifyDeps = {},
): (entry: QueueEntry, verdict: Verdict, reason: string, runId?: RunId) => Promise<void> {
  const desktop = deps.desktop ?? toast
  const request = deps.fetch ?? fetch
  const wait = deps.sleep ?? sleep
  const log = deps.log ?? ((line: string) => console.error(line))
  const file = notifyConfig(dataRoot)

  const post = async (config: Config, body: string): Promise<void> => {
    const signature = createHmac('sha256', config.secret).update(body).digest('hex')
    const once = (): Promise<Response> =>
      request(config.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-wh-signature': `sha256=${signature}`,
        },
        body,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
    try {
      const first = await once()
      if (first.ok) return
      throw new Error(`HTTP ${first.status}`)
    } catch (error) {
      log(`通知首次失败：${(error as Error).message}，重试一次`)
      await wait(RETRY_MS)
      const second = await once()
      if (!second.ok) throw new Error(`HTTP ${second.status}`)
    }
  }

  return async (entry, verdict, reason, runId) => {
    const graph = `${entry.graph.id}@${entry.graph.version}`
    const title = `[workHarness] ${verdict}  ${graph}`
    const body = [
      `判定: ${verdict}`,
      `图: ${graph}`,
      ...(runId === undefined ? [] : [`run: ${runId}`]),
      ...(reason === '' ? [] : [`原因: ${reason}`]),
      ...(runId === undefined ? [] : [`board: ${boardPath(dataRoot, runId)}`]),
    ].join('\n')

    const config = await readConfig(file)
    if (config === undefined) {
      log(`没有可用的 ${file}，只发桌面通知`)
    }

    await Promise.allSettled([
      desktop(title, body).catch((error: Error) => log(`桌面通知失败：${error.message}`)),
      config === undefined
        ? Promise.resolve()
        : post(
            config,
            JSON.stringify({
              verdict,
              graph: entry.graph.id,
              version: entry.graph.version,
              ...(runId === undefined ? {} : { runId }),
              ...(reason === '' ? {} : { reason }),
              ...(runId === undefined ? {} : { board: boardPath(dataRoot, runId) }),
            }),
          ).catch((error: Error) => log(`IM 通知失败：${error.message}`)),
    ])
  }
}
