import { readdir, readFile, stat } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { assertSummary } from '@wh/contracts'
import type { Node, OutputSpec, RunId } from '@wh/contracts'
import { Cas, type Blob } from './cas.ts'
import { casRoot, outDir } from './layout.ts'

export class OutputMissingError extends Error {
  readonly code = 'output-missing'

  constructor(readonly path: string) {
    super(`必需产物缺失：out/${path}`)
    this.name = 'OutputMissingError'
  }
}

export class OutputTooLargeError extends Error {
  readonly code = 'output-too-large'

  constructor(
    readonly path: string,
    readonly bytes: number,
    readonly limit: number,
  ) {
    super(`产物过大：out/${path} 为 ${bytes} 字节，上限 ${limit}`)
    this.name = 'OutputTooLargeError'
  }
}

export class OutputEscapesError extends Error {
  readonly code = 'output-escapes'

  constructor(readonly path: string) {
    super(`产物路径逃出 out/：${path}`)
    this.name = 'OutputEscapesError'
  }
}

export interface CommittedOutput {
  readonly path: string
  readonly mediaType: string
  readonly sha256: string
  readonly size: number
}

export interface CommitResult {
  readonly outputs: readonly CommittedOutput[]
  /** out/ 里没声明的文件，不算失败，但要说一声。 */
  readonly extra: readonly string[]
}

async function walk(dir: string, base = dir): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  const files: string[] = []
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...(await walk(full, base)))
    else files.push(relative(base, full).split('\\').join('/'))
  }
  return files
}

/**
 * 只收声明过的产物，收进 CAS，按内容寻址。
 * 缺 summary.md 或超限直接判节点失败 —— 上游只被摘要喂。
 */
export async function commitOutputs(options: {
  readonly dataRoot: string
  readonly runId: RunId
  readonly node: Node
}): Promise<CommitResult> {
  const { dataRoot, runId, node } = options
  const base = outDir(dataRoot, runId, node.id)
  const cas = new Cas(casRoot(dataRoot))

  const summary = await stat(join(base, 'summary.md')).catch(() => null)
  assertSummary(node.id, summary === null ? null : summary.size)

  const outputs: CommittedOutput[] = []
  for (const spec of node.outputs) {
    const path = resolve(base, spec.path)
    const back = relative(base, path)
    if (back.startsWith('..')) throw new OutputEscapesError(spec.path)

    const info = await stat(path).catch(() => null)
    if (info === null) {
      if (spec.required === false) continue
      throw new OutputMissingError(spec.path)
    }
    if (spec.maxBytes !== undefined && info.size > spec.maxBytes) {
      throw new OutputTooLargeError(spec.path, info.size, spec.maxBytes)
    }

    const blob = await cas.put(await readFile(path))
    outputs.push({
      path: spec.path,
      mediaType: spec.mediaType,
      sha256: blob.sha256,
      size: blob.size,
    })
  }

  const declared = new Set(node.outputs.map((o) => o.path))
  const extra = (await walk(base)).filter((file) => !declared.has(file))

  return { outputs, extra }
}

/** 上游取数用：从 CAS 读回某个产物的字节。 */
export async function readOutput(dataRoot: string, blob: Blob): Promise<Buffer> {
  return new Cas(casRoot(dataRoot)).get(blob)
}

export const requiredOutputs = (node: Node): OutputSpec[] =>
  node.outputs.filter((o) => o.required !== false)
