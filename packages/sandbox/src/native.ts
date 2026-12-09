import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

/** 原生 job 绑定。没编出来就返回 null，由调用方降级。 */
export interface NativeJob {
  create(memoryBytes: number, maxProcesses: number): unknown
  assign(job: unknown, pid: number): void
  terminate(job: unknown): void
  close(job: unknown): void
}

let cached: NativeJob | null | undefined

export function nativeJob(): NativeJob | null {
  if (cached !== undefined) return cached
  if (process.platform !== 'win32') {
    cached = null
    return cached
  }
  try {
    const require = createRequire(import.meta.url)
    const path = fileURLToPath(new URL('../build/Release/wh_job.node', import.meta.url))
    cached = require(path) as NativeJob
  } catch {
    cached = null
  }
  return cached
}
