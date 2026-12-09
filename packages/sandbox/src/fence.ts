import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { nativeJob } from './native.ts'

const run = promisify(execFile)

/**
 * 进程围栏。持有它就有围栏，归还就整树杀掉。
 *
 * Windows 优先 job object（`kill` = `TerminateJobObject`，`killOnClose` 保证句柄一关就收尸）。
 * 没有原生绑定时降级成 `taskkill /T`；POSIX 用进程组。降级会 `kind !== 'job'`，自检能看出来。
 */
export type FenceKind = 'job' | 'taskkill' | 'process-group'

export interface Fence {
  readonly kind: FenceKind
  /** acp 进程一 spawn 就交进来，越早越好；迟了它的子进程可能已经跑掉。 */
  assign(pid: number): void
  /** 整树杀掉，幂等。 */
  kill(): Promise<void>
  /** kill + 释放句柄。 */
  close(): Promise<void>
  readonly alive: boolean
}

export interface FenceOptions {
  /** 节点内存硬顶；0 = 不限。 */
  readonly memoryBytes?: number
  /** 同 job 内进程数上限；0 = 不限。 */
  readonly maxProcesses?: number
}

export const fenceCapability = (): FenceKind => {
  if (process.platform === 'win32') return nativeJob() === null ? 'taskkill' : 'job'
  return 'process-group'
}

class JobFence implements Fence {
  readonly kind = 'job' as const
  #native = nativeJob()
  #job: unknown
  #done = false

  constructor(options: FenceOptions) {
    if (this.#native === null) throw new Error('原生 job 绑定没编出来')
    this.#job = this.#native.create(options.memoryBytes ?? 0, options.maxProcesses ?? 0)
  }

  get alive(): boolean {
    return !this.#done
  }

  assign(pid: number): void {
    this.#native!.assign(this.#job, pid)
  }

  async kill(): Promise<void> {
    if (this.#done) return
    this.#done = true
    try {
      this.#native!.terminate(this.#job)
    } catch {
      // 已经空了就没什么好杀的
    }
  }

  async close(): Promise<void> {
    await this.kill()
    this.#native!.close(this.#job)
  }
}

/** 兜底：按 pid 逐个整树杀。没有内存上限，只有"不留孤儿"这一条。 */
class PidFence implements Fence {
  readonly kind: FenceKind = process.platform === 'win32' ? 'taskkill' : 'process-group'
  #pids = new Set<number>()
  #done = false

  get alive(): boolean {
    return !this.#done
  }

  assign(pid: number): void {
    if (this.#done) return
    this.#pids.add(pid)
  }

  async kill(): Promise<void> {
    if (this.#done) return
    this.#done = true
    const pids = [...this.#pids]
    await Promise.all(
      pids.map(async (pid) => {
        try {
          if (this.kind === 'taskkill') {
            await run('taskkill', ['/T', '/F', '/PID', String(pid)], { windowsHide: true })
          } else {
            process.kill(-pid, 'SIGKILL')
          }
        } catch {
          // 进程可能已经退出
        }
      }),
    )
  }

  async close(): Promise<void> {
    await this.kill()
  }
}

export function openFence(options: FenceOptions = {}): Fence {
  return nativeJob() === null ? new PidFence() : new JobFence(options)
}

/**
 * spawn 时必须带的选项：POSIX 要 `detached` 才有进程组可杀；Windows 要 `windowsHide`。
 * Windows 上 `detached` 会另开控制台，反而让 acp 的 stdio 管道变脆，所以不设。
 */
export const fenceSpawnOptions = (): { windowsHide: boolean; detached: boolean } => ({
  windowsHide: true,
  detached: process.platform !== 'win32',
})
