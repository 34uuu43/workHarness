import { isToolName } from '@wh/contracts'
import { asArray, asRecord, asString } from '../types.ts'
import type { Ctx } from '../types.ts'
import { FROM_KINDS, GATE_KINDS, SHARE_VALUES } from '../schema/v1.ts'

interface Known {
  readonly graphInputs: Set<string>
  readonly outputs: Map<string, Set<string>>
  readonly needs: Map<string, Set<string>>
}

function collect(ctx: Ctx): Known {
  const graph = asRecord(ctx.raw)
  const graphInputs = new Set<string>()
  asArray(graph?.['inputs']).forEach((raw) => {
    const name = asString(asRecord(raw)?.['name'])
    if (name !== undefined) graphInputs.add(name)
  })

  const outputs = new Map<string, Set<string>>()
  const needs = new Map<string, Set<string>>()
  asArray(graph?.['nodes']).forEach((raw) => {
    const node = asRecord(raw)
    const id = asString(node?.['id'])
    if (node === undefined || id === undefined) return
    const declared = new Set<string>()
    asArray(node['outputs']).forEach((o) => {
      const path = asString(asRecord(o)?.['path'])
      if (path !== undefined) declared.add(path)
    })
    outputs.set(id, declared)
    needs.set(
      id,
      new Set(
        asArray(node['needs']).flatMap((n) => (asString(n) === undefined ? [] : [asString(n)!])),
      ),
    )
  })

  return { graphInputs, outputs, needs }
}

function sourceOf(
  ctx: Ctx,
  index: number,
  inputIndex: number,
  input: Record<string, unknown>,
  known: Known,
): void {
  const base = ['nodes', index, 'inputs', inputIndex]
  const from = asRecord(input['from'])
  if (from === undefined) {
    ctx.report('edge/input', 'error', 'no-from', [...base, 'from'], 'inputs 条目必须有 from')
    return
  }

  const kind = asString(from['kind'])
  if (kind === 'graph') {
    const name = asString(from['name'])
    if (name === undefined || !known.graphInputs.has(name)) {
      ctx.report(
        'edge/input',
        'error',
        'unknown-graph-input',
        [...base, 'from', 'name'],
        `图入参 \`${name ?? '(缺)'}\` 未在 inputs 里声明`,
      )
    }
    return
  }

  if (kind !== 'node') {
    ctx.report(
      'edge/input',
      'error',
      'bad-from-kind',
      [...base, 'from', 'kind'],
      `from.kind 只能是 ${FROM_KINDS.join(' 或 ')}`,
    )
    return
  }

  const node = asString(from['node'])
  if (node === undefined || !known.outputs.has(node)) {
    ctx.report(
      'edge/input',
      'error',
      'unknown-node',
      [...base, 'from', 'node'],
      `上游节点 \`${node ?? '(缺)'}\` 不存在`,
    )
    return
  }

  const path = asString(from['path'])
  if (path === undefined) {
    ctx.report('edge/input', 'error', 'no-path', [...base, 'from', 'path'], 'node 来源必须写 path')
  } else if (!(known.outputs.get(node)?.has(path) ?? false)) {
    ctx.report(
      'edge/input',
      'error',
      'undeclared-path',
      [...base, 'from', 'path'],
      `\`${node}\` 没有声明产物 \`${path}\``,
      '只能在对方 outputs 里挑，不能凭空引用',
    )
  }

  const owner = asArray(asRecord(ctx.raw)?.['nodes'])[index]
  const selfId = asString(asRecord(owner)?.['id'])
  if (selfId !== undefined && !known.needs.get(selfId)?.has(node)) {
    ctx.report(
      'edge/input',
      'error',
      'not-needed',
      [...base, 'from', 'node'],
      `从 \`${node}\` 取输入，但 needs 里没点名它`,
      `把 \`${node}\` 加进 needs`,
    )
  }
}

function aliasOf(
  ctx: Ctx,
  index: number,
  inputIndex: number,
  input: Record<string, unknown>,
): void {
  const alias = input['as']
  if (alias === undefined) return
  const value = asString(alias)
  if (
    value === undefined ||
    value.length === 0 ||
    value.startsWith('/') ||
    value.split(/[\\/]/).includes('..')
  ) {
    ctx.report(
      'edge/input',
      'error',
      'bad-alias',
      ['nodes', index, 'inputs', inputIndex, 'as'],
      'as 必须是 inbox 内的相对路径',
    )
  }
}

function shape(ctx: Ctx, index: number, node: Record<string, unknown>, known: Known): void {
  const kind = asString(node['kind'])
  if (kind === 'agent' && asString(node['executor']) === undefined) {
    ctx.report(
      'edge/node',
      'error',
      'no-executor',
      ['nodes', index, 'executor'],
      'agent 节点必须写 executor',
    )
  }
  if (kind === 'tool') {
    const tool = asString(node['tool'])
    if (tool === undefined) {
      ctx.report('edge/node', 'error', 'no-tool', ['nodes', index, 'tool'], 'tool 节点必须写 tool')
    } else if (!isToolName(tool)) {
      // 没有点的老写法还能跑，但只在一个插件都没装时走兜底，不能当常规用法。
      ctx.report(
        'edge/node',
        'warn',
        'tool-shape',
        ['nodes', index, 'tool'],
        `\`${tool}\` 不是 \`<plugin>.<tool>\`；本机装了插件就找不到它`,
      )
    }
  }

  const inputs = node['inputs']
  const declared = asArray(inputs)
  if (inputs !== undefined && !Array.isArray(inputs)) {
    ctx.report('edge/input', 'error', 'bad-inputs', ['nodes', index, 'inputs'], 'inputs 必须是数组')
    return
  }

  declared.forEach((raw, inputIndex) => {
    const input = asRecord(raw)
    if (input === undefined) {
      ctx.report(
        'edge/input',
        'error',
        'bad-input',
        ['nodes', index, 'inputs', inputIndex],
        'inputs 条目必须是映射',
      )
      return
    }
    sourceOf(ctx, index, inputIndex, input, known)
    aliasOf(ctx, index, inputIndex, input)
  })

  if (kind === 'join') {
    const fromNodes = declared.filter(
      (raw) => asString(asRecord(asRecord(raw)?.['from'])?.['kind']) === 'node',
    )
    if (fromNodes.length < 2) {
      ctx.report(
        'edge/join',
        'error',
        'join-too-few',
        ['nodes', index, 'inputs'],
        'join 至少要有两条节点输入',
      )
    }
  }

  if (node['share'] !== undefined && !SHARE_VALUES.includes(node['share'] as never)) {
    ctx.report('edge/node', 'error', 'bad-share', ['nodes', index, 'share'], 'share 只能是 level')
  } else if (node['share'] !== undefined) {
    ctx.report(
      'edge/node',
      'warn',
      'share-unwired',
      ['nodes', index, 'share'],
      'share 还没接：共享区未实现，写了不生效',
    )
  }

  if (node['requires'] !== undefined) {
    ctx.report(
      'edge/node',
      'warn',
      'requires-unwired',
      ['nodes', index, 'requires'],
      'requires 还没接：运行期不会比对任何能力，写了不生效',
    )
  }

  const gate = asRecord(node['gate'])
  if (node['gate'] !== undefined && gate === undefined) {
    ctx.report('edge/node', 'error', 'bad-gate', ['nodes', index, 'gate'], 'gate 必须是映射')
  } else if (gate !== undefined) {
    const gateKind = asString(gate['kind'])
    if (gateKind === 'human') {
      if (asString(gate['summary']) === undefined) {
        ctx.report(
          'edge/node',
          'error',
          'bad-gate',
          ['nodes', index, 'gate', 'summary'],
          'human 闸门必须有 summary，告诉人要看什么',
        )
      }
    } else if (gateKind === 'assert') {
      if (asString(gate['command']) === undefined) {
        ctx.report(
          'edge/node',
          'error',
          'bad-gate',
          ['nodes', index, 'gate', 'command'],
          'assert 闸门必须有 command',
        )
      }
    } else {
      ctx.report(
        'edge/node',
        'error',
        'bad-gate',
        ['nodes', index, 'gate', 'kind'],
        `gate.kind 只能是 ${GATE_KINDS.join(' / ')}`,
      )
    }
  }
}

export function edges(ctx: Ctx): void {
  const known = collect(ctx)
  asArray(asRecord(ctx.raw)?.['nodes']).forEach((raw, index) => {
    const node = asRecord(raw)
    if (node === undefined) return
    shape(ctx, index, node, known)
  })
}
