import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { stringify } from 'yaml'
import { diffGraphs } from '../src/diff.ts'
import { loadGraph } from '../src/load.ts'
import { resolveExtends } from '../src/merge.ts'
import { graphPath } from '../src/version.ts'

/** 一份最小可用图；`extra` 接在文件末尾。 */
export const GRAPH = (id: string, version: number, extra = ''): string => `
id: ${id}
version: ${version}
schemaVersion: 1
defaultModel: deep/m
title: 标题 ${id} v${version}
trigger:
  kind: manual
concurrency:
  maxConcurrentSessions: 1
  sharedLevel: serial
onFailure: abort
budget:
  tokens: 1000
  wallMs: 1000
  diskBytes: 100000
nodes:
  - id: root
    kind: agent
    executor: opencode-acp
    outputs:
      - path: summary.md
        mediaType: text/markdown
    contract:
      objective: 写
      format: markdown
      boundaries: [别编]
${extra}`

/**
 * 写一版图。第二版起顺手写一份与内容对齐的迁移文件（`migration` 传 `null`
 * 表示故意不写，传字符串表示用给定的那份）。
 */
export async function put(
  root: string,
  id: string,
  version: number,
  text: string,
  migration?: string | null,
): Promise<string> {
  const dir = join(root, id)
  await mkdir(dir, { recursive: true })
  const file = join(dir, `v${version}.yaml`)
  await writeFile(file, text, 'utf8')
  if (version > 1 && migration !== null) {
    const target = join(dir, `v${version}.migration.yaml`)
    if (migration !== undefined) {
      await writeFile(target, migration, 'utf8')
    } else {
      const changes: { path: string; kind: string; reason: string }[] = []
      try {
        const parentFile = graphPath(root, id, version - 1)
        const before = resolveExtends(
          loadGraph(await readFile(parentFile, 'utf8'), parentFile).raw as Record<string, unknown>,
          parentFile,
          root,
          () => undefined,
        ).raw
        const here = resolveExtends(
          loadGraph(text, file).raw as Record<string, unknown>,
          file,
          root,
          () => undefined,
        ).raw
        for (const item of diffGraphs(before as never, here as never)) {
          if (item.path === 'version' || item.path === 'extends') continue
          changes.push({ path: item.path, kind: item.kind, reason: '测试' })
        }
      } catch {
        // 父版还没写好时留空，相关用例自己会报。
      }
      await writeFile(target, stringify({ from: version - 1, to: version, changes }), 'utf8')
    }
  }
  return file
}
