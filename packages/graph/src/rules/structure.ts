import {
  DEFAULT_CONCURRENT_SESSIONS,
  isSlug,
  MAX_CONCURRENT_SESSIONS,
  MAX_DEPTH,
  MAX_NODES,
  MAX_NODES_WARN,
} from '@wh/contracts'
import { asArray, asRecord, asString } from '../types.ts'
import type { Ctx } from '../types.ts'
import { NODE_KINDS, ON_FAILURES, SHARED_LEVELS, TRIGGER_KINDS } from '../schema/v1.ts'

const POSITIVE = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0

interface Entry {
  readonly id: string
  readonly parent?: string
  readonly index: number
}

function entries(ctx: Ctx): Entry[] {
  const nodes = asArray(asRecord(ctx.raw)?.['nodes'])
  const out: Entry[] = []
  nodes.forEach((raw, index) => {
    const node = asRecord(raw)
    if (node === undefined) return
    const id = asString(node['id'])
    if (!isSlug(id)) return
    const parent = asString(node['parent'])
    out.push(parent === undefined ? { id, index } : { id, parent, index })
  })
  return out
}

function requireText(ctx: Ctx, value: unknown, path: (string | number)[], label: string): boolean {
  if (typeof value === 'string' && value.trim().length > 0) return true
  ctx.report('structure/required', 'error', 'missing-field', path, `${label} 必填且不能为空`)
  return false
}

/** 图头：标识、版本、触发器、并发、失败策略、预算。 */
function header(ctx: Ctx): void {
  const graph = asRecord(ctx.raw)
  if (graph === undefined) {
    ctx.report('structure/required', 'error', 'not-object', [], '图根节点必须是映射')
    return
  }

  if (asString(graph['id']) === undefined) {
    ctx.report('structure/required', 'error', 'missing-field', ['id'], '图 id 必填')
  } else if (!isSlug(graph['id'])) {
    ctx.report(
      'structure/id',
      'error',
      'bad-id',
      ['id'],
      '图 id 必须是 slug（小写字母数字与 ._-，≤64）',
    )
  }

  if (!POSITIVE(graph['version'])) {
    ctx.report(
      'structure/required',
      'error',
      'bad-version',
      ['version'],
      'version 必须是 ≥1 的整数',
    )
  }

  if (!POSITIVE(graph['schemaVersion'])) {
    ctx.report(
      'structure/required',
      'error',
      'missing-field',
      ['schemaVersion'],
      'schemaVersion 必填，且是 ≥1 的整数',
    )
  }

  requireText(ctx, graph['title'], ['title'], 'title')

  const trigger = asRecord(graph['trigger'])
  if (trigger === undefined) {
    ctx.report('structure/required', 'error', 'missing-field', ['trigger'], 'trigger 必填')
  } else {
    const kind = asString(trigger['kind'])
    if (kind === undefined || !TRIGGER_KINDS.includes(kind as never)) {
      ctx.report(
        'structure/trigger',
        'error',
        'bad-trigger',
        ['trigger', 'kind'],
        'trigger.kind 非法',
        [...TRIGGER_KINDS].join('、'),
      )
    } else {
      // 必填字段与取值由 `trigger` 规则管，这里只判 kind 本身。
    }
  }

  const concurrency = asRecord(graph['concurrency'])
  if (concurrency === undefined) {
    ctx.report('structure/required', 'error', 'missing-field', ['concurrency'], 'concurrency 必填')
  } else {
    const sessions = concurrency['maxConcurrentSessions']
    if (!POSITIVE(sessions)) {
      ctx.report(
        'structure/concurrency',
        'error',
        'bad-concurrency',
        ['concurrency', 'maxConcurrentSessions'],
        'maxConcurrentSessions 必须是正整数（只算 agent 节点占的会话）',
      )
    } else if (sessions > MAX_CONCURRENT_SESSIONS) {
      ctx.report(
        'structure/concurrency',
        'error',
        'bad-concurrency',
        ['concurrency', 'maxConcurrentSessions'],
        `maxConcurrentSessions 超过硬顶 ${MAX_CONCURRENT_SESSIONS}`,
        '硬顶之上并发几乎线性劣化，只有远端 API 才值得放开',
      )
    } else if (sessions > DEFAULT_CONCURRENT_SESSIONS) {
      ctx.report(
        'structure/concurrency',
        'warn',
        'session-budget-high',
        ['concurrency', 'maxConcurrentSessions'],
        `maxConcurrentSessions=${sessions} 超过本机默认 ${DEFAULT_CONCURRENT_SESSIONS}`,
        '本机模型并发几乎线性劣化；换远端 API 再放开',
      )
    }
    const shared = asString(concurrency['sharedLevel'])
    if (shared === undefined || !SHARED_LEVELS.includes(shared as never)) {
      ctx.report(
        'structure/concurrency',
        'error',
        'bad-concurrency',
        ['concurrency', 'sharedLevel'],
        'sharedLevel 只能是 serial 或 parallel',
      )
    }
  }

  const onFailure = asString(graph['onFailure'])
  if (onFailure === undefined || !ON_FAILURES.includes(onFailure as never)) {
    ctx.report(
      'structure/required',
      'error',
      'bad-on-failure',
      ['onFailure'],
      'onFailure 必填',
      [...ON_FAILURES].join('、'),
    )
  }

  const budget = asRecord(graph['budget'])
  if (budget === undefined) {
    ctx.report('structure/required', 'error', 'missing-field', ['budget'], '图级 budget 必填')
  } else {
    for (const key of ['tokens', 'wallMs', 'diskBytes']) {
      if (!POSITIVE(budget[key])) {
        ctx.report(
          'structure/required',
          'error',
          'bad-budget',
          ['budget', key],
          `budget.${key} 必须是正整数`,
        )
      }
    }
  }

  const declared = asArray(graph['inputs'])
  const names = new Set<string>()
  declared.forEach((raw, index) => {
    const input = asRecord(raw)
    if (input === undefined) {
      ctx.report(
        'structure/input',
        'error',
        'bad-input',
        ['inputs', index],
        'inputs 条目必须是映射',
      )
      return
    }
    const name = asString(input['name'])
    if (!isSlug(name)) {
      ctx.report(
        'structure/input',
        'error',
        'bad-input',
        ['inputs', index, 'name'],
        'inputs.name 必须是 slug',
      )
    } else if (names.has(name)) {
      ctx.report(
        'structure/input',
        'error',
        'dup-input',
        ['inputs', index, 'name'],
        `重复的图入参 \`${name}\``,
      )
    } else {
      names.add(name)
    }
  })
}

/** 节点自身字段与父子关系。 */
function nodes(ctx: Ctx): void {
  const raw = asArray(asRecord(ctx.raw)?.['nodes'])
  if (raw.length === 0) {
    ctx.report('structure/node', 'error', 'no-nodes', ['nodes'], '图至少要有一个节点')
    return
  }
  if (raw.length > MAX_NODES) {
    ctx.report(
      'structure/size',
      'error',
      'too-many-nodes',
      ['nodes'],
      `静态节点数 ${raw.length} 已超过上限 ${MAX_NODES}`,
      '拆成子图',
    )
  } else if (raw.length > MAX_NODES_WARN) {
    ctx.report(
      'structure/size',
      'warn',
      'node-budget-tight',
      ['nodes'],
      `静态节点数 ${raw.length} 超过 ${MAX_NODES_WARN}，审阅与遍历开始变贵`,
      '节点很便宜，但运行期 wh_spawn 的节点也算这份额度，留点余量',
    )
  }

  const seen = new Map<string, number>()
  raw.forEach((item, index) => {
    const node = asRecord(item)
    if (node === undefined) {
      ctx.report('structure/node', 'error', 'not-object', ['nodes', index], '节点必须是映射')
      return
    }

    const id = node['id']
    if (asString(id) === undefined) {
      ctx.report(
        'structure/required',
        'error',
        'missing-field',
        ['nodes', index, 'id'],
        'node.id 必填',
      )
    } else if (!isSlug(id)) {
      ctx.report('structure/id', 'error', 'bad-id', ['nodes', index, 'id'], 'node.id 必须是 slug')
    } else if (seen.has(id)) {
      ctx.report(
        'structure/id',
        'error',
        'dup-id',
        ['nodes', index, 'id'],
        `重复的节点 id \`${id}\``,
        `首次出现在第 ${seen.get(id)! + 1} 个节点`,
      )
    } else {
      seen.set(id, index)
    }

    const kind = asString(node['kind'])
    if (kind === undefined || !NODE_KINDS.includes(kind as never)) {
      ctx.report(
        'structure/node',
        'error',
        'bad-kind',
        ['nodes', index, 'kind'],
        'kind 只能是 agent / tool / join',
      )
    }

    if (node['parent'] !== undefined && !isSlug(node['parent'])) {
      ctx.report(
        'structure/node',
        'error',
        'bad-parent',
        ['nodes', index, 'parent'],
        'parent 必须是节点 id',
      )
    }
    if (node['parent'] === id && id !== undefined) {
      ctx.report(
        'structure/node',
        'error',
        'self-parent',
        ['nodes', index, 'parent'],
        '节点不能把自己作为父节点',
      )
    }
  })

  const known = new Set(seen.keys())
  const list = entries(ctx)

  for (const entry of list) {
    if (entry.parent !== undefined && !known.has(entry.parent)) {
      ctx.report(
        'structure/node',
        'error',
        'unknown-parent',
        ['nodes', entry.index, 'parent'],
        `父节点 \`${entry.parent}\` 不存在`,
      )
    }
  }

  orphanParents(ctx, list)
  depth(ctx, list)
  needs(ctx, raw, list)
  needsAcyclic(ctx, raw, list)
}

/** 父链必须落在根节点上，且不能成环。 */
function orphanParents(ctx: Ctx, list: Entry[]): void {
  const byId = new Map(list.map((e) => [e.id, e]))
  for (const entry of list) {
    const seen = new Set<string>()
    let current: Entry | undefined = entry
    while (current?.parent !== undefined) {
      if (seen.has(current.id)) {
        ctx.report(
          'structure/node',
          'error',
          'cycle',
          ['nodes', entry.index, 'parent'],
          `父子关系成环：${entry.id} → …`,
        )
        break
      }
      seen.add(current.id)
      current = byId.get(current.parent)
      if (current === undefined) break
    }
  }
}

/** 深度按父链算，超过 MAX_DEPTH 拦住。 */
function depth(ctx: Ctx, list: Entry[]): void {
  const byId = new Map(list.map((e) => [e.id, e]))
  for (const entry of list) {
    let depth = 0
    let current = byId.get(entry.id)
    const seen = new Set<string>()
    while (current?.parent !== undefined && !seen.has(current.id)) {
      seen.add(current.id)
      depth += 1
      current = byId.get(current.parent)
    }
    if (depth > MAX_DEPTH) {
      ctx.report(
        'structure/depth',
        'error',
        'too-deep',
        ['nodes', entry.index],
        `节点 \`${entry.id}\` 深度 ${depth} 超过上限 ${MAX_DEPTH}`,
        '链式图请拆子图或提升节点',
      )
    }
  }
}

/**
 * needs 不能成环：环上的节点互相等，谁也不会被放行，调度器就永远等不到状态变化。
 * 成环时从每个环的起点报一条（按节点集合去重），并指出路径，别让读者自己找。
 */
function needsAcyclic(ctx: Ctx, raw: unknown[], list: Entry[]): void {
  const byId = new Map(list.map((e) => [e.id, e]))
  const deps = new Map<string, string[]>()
  for (const entry of list) {
    const node = asRecord(raw[entry.index])
    const declared = asArray(node?.['needs'])
    deps.set(
      entry.id,
      declared.flatMap((need) => {
        const name = asString(need)
        return name !== undefined && byId.has(name) ? [name] : []
      }),
    )
  }

  const state = new Map<string, 'visiting' | 'done'>()
  const path: string[] = []
  const reported = new Set<string>()
  const visit = (id: string): void => {
    const mark = state.get(id)
    if (mark === 'done') return
    if (mark === 'visiting') {
      const at = path.indexOf(id)
      const ring = [...path.slice(at), id]
      const key = [...new Set(ring)].sort().join('|')
      if (reported.has(key)) return
      reported.add(key)
      ctx.report(
        'structure/needs',
        'error',
        'needs-cycle',
        ['nodes', byId.get(id)?.index ?? 0, 'needs'],
        `needs 成环：${ring.join(' → ')}`,
        '环上的节点互相等，永远放行不了；去掉一条边或拆节点',
      )
      return
    }
    state.set(id, 'visiting')
    path.push(id)
    for (const next of deps.get(id) ?? []) visit(next)
    path.pop()
    state.set(id, 'done')
  }
  for (const entry of list) visit(entry.id)
}

/** needs 必须含直系父节点：包只能从伸手可及的地方物化。 */
function needs(ctx: Ctx, raw: unknown[], list: Entry[]): void {
  const known = new Set(list.map((e) => e.id))
  raw.forEach((item, index) => {
    const node = asRecord(item)
    if (node === undefined) return
    const id = asString(node['id'])
    const parent = asString(node['parent'])
    const declared = asArray(node['needs'])

    declared.forEach((need, needIndex) => {
      const name = asString(need)
      if (name === undefined) {
        ctx.report(
          'structure/needs',
          'error',
          'bad-need',
          ['nodes', index, 'needs', needIndex],
          'needs 条目必须是节点 id',
        )
      } else if (!known.has(name)) {
        ctx.report(
          'structure/needs',
          'error',
          'unknown-need',
          ['nodes', index, 'needs', needIndex],
          `needs 引用了不存在的节点 \`${name}\``,
        )
      } else if (name === id) {
        ctx.report(
          'structure/needs',
          'error',
          'self-need',
          ['nodes', index, 'needs', needIndex],
          '节点不能 needs 自己',
        )
      }
    })

    if (parent !== undefined && !declared.some((n) => n === parent)) {
      ctx.report(
        'structure/needs',
        'error',
        'need-parent',
        ['nodes', index, 'parent'],
        `有父节点 \`${parent}\` 却没写进 needs`,
        `改成 needs: [${parent}, …]，包才能从父节点物化`,
      )
    }
  })
}

export function structure(ctx: Ctx): void {
  header(ctx)
  nodes(ctx)
}
