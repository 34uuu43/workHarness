import { parseModel } from '@wh/contracts'
import { asArray, asRecord, asString } from '../types.ts'
import type { Ctx } from '../types.ts'

/** `{ removed: true }` 只在没合并的图上还看得见。 */
const marker = (value: unknown): boolean => asRecord(value)?.['removed'] === true

/** `provider/model` 的形状；连接存不存在 lint 看不到，归运行期。 */
const shape = (value: unknown): boolean => typeof value === 'string' && parseModel(value) !== null

/**
 * 模型绑定只验形状与归属：
 * - agent 节点要有 `node.model` 或图级 `graph.defaultModel`，否则一跑就没模型。
 * - 只允许 agent：host 节点不上会话，写在这里是误会。
 * - 前缀是否在连接表里、后缀是否可用，lint 看不到表，运行期一次列全拒绝。
 */
export function model(ctx: Ctx): void {
  const graph = asRecord(ctx.raw)
  if (graph === undefined) return
  // 没给 graphs 根时父版看不见：带 extends 就先信父版，别报假缺失。
  const canKnow = ctx.resolved || graph['extends'] === undefined

  const fallback = graph['defaultModel']
  if (fallback !== undefined && !marker(fallback) && !shape(fallback)) {
    ctx.report(
      'model/shape',
      'error',
      'bad-model',
      ['defaultModel'],
      'defaultModel 必须是 `<连接名>/<模型>`',
      '连接名与模型都只用字母数字开头的 [a-z0-9._-]',
    )
  }

  asArray(graph['nodes']).forEach((item, index) => {
    const node = asRecord(item)
    if (node === undefined) return
    const bound = node['model']
    const isAgent = node['kind'] === 'agent'

    if (!isAgent) {
      if (bound !== undefined) {
        ctx.report(
          'model/not-agent',
          'error',
          'model-not-agent',
          ['nodes', index, 'model'],
          '只有 agent 节点能写 model；join / tool 不上会话',
        )
      }
      return
    }

    // 写了又不是 marker，就只管形状；marker 当没写，落回 defaultModel。
    if (bound !== undefined && !marker(bound)) {
      if (!shape(bound)) {
        ctx.report(
          'model/shape',
          'error',
          'bad-model',
          ['nodes', index, 'model'],
          'node.model 必须是 `<连接名>/<模型>`',
          '连接名与模型都只用字母数字开头的 [a-z0-9._-]',
        )
      }
      return
    }

    if (canKnow && (fallback === undefined || marker(fallback))) {
      ctx.report(
        'model/missing',
        'error',
        'model-missing',
        ['nodes', index],
        `agent 节点 \`${asString(node['id']) ?? index}\` 没绑定模型`,
        '给它写 node.model，或在图头写 defaultModel',
      )
    }
  })
}
