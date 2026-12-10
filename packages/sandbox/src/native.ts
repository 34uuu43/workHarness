import { existsSync } from 'node:fs'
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
    // 开发态从 `src/` 跑，打包后从 `dist/src/` 跑，两处都要能找着。
    const candidates = ['../build/Release/wh_job.node', '../../build/Release/wh_job.node'].map(
      (rel) => fileURLToPath(new URL(rel, import.meta.url)),
    )
    const found = candidates.find((path) => existsSync(path))
    if (found === undefined) {
      cached = null
      return cached
    }
    cached = require(found) as NativeJob
  } catch {
    cached = null
  }
  return cached
}
