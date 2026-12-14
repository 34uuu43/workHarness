/**
 * DSL v1 的**唯一字段表**。
 *
 * 所有"图里能写什么"都从这里取：未知字段、枚举、类型、必填都靠它，
 * `graph schema` 与 `docs/graph-schema.md` 也由它生成。规则里不许再抄一份字段名或枚举值。
 *
 * 每条字段必须标 `owner`：
 * - 填规则 id 的，表示**必填性/取值**由那条规则负责，覆盖率测试会真的删掉该字段/塞错值，
 *   断言那条规则报错。改了规则没改表、或加了字段没写规则，测试都会红。
 * - 只有 `owner: 'schema/type'` 的，表示仅由通用类型检查兜住。
 * - `owner: 'passthrough'` 必须写 `why`，说明为什么现在不校验（将来收紧就删掉 why）。
 *
 * 本里程碑**不升** `schemaVersion`；升版要往 `MIGRATIONS` 里加一条迁移器。
 */

import { RUN_FINISHED_MODES, TRIGGER_EVENTS } from '@wh/contracts'

export type FieldKind =
  | 'slug'
  | 'text'
  | 'string'
  | 'model'
  | 'positive-int'
  | 'non-negative-int'
  | 'boolean'
  | 'out-path'
  | 'capability'
  | 'object'
  | 'array'

export type Owner =
  | 'schema/type'
  | 'passthrough'
  | 'structure/required'
  | 'structure/id'
  | 'structure/node'
  | 'structure/needs'
  | 'structure/input'
  | 'structure/trigger'
  | 'structure/concurrency'
  | 'structure/budget'
  | 'contract/required'
  | 'contract/output'
  | 'contract/budget'
  | 'contract/retry'
  | 'edge/input'
  | 'edge/node'
  | 'edge/join'
  | 'pack/alias'
  | 'pack/size'
  | 'text/mention'
  | 'model/shape'
  | 'model/missing'
  | 'model/not-agent'
  | 'skill/shape'
  | 'skill/not-agent'
  | 'skill/duplicate'
  | 'skill/capability'
  | 'trigger/cron'
  | 'trigger/at'
  | 'trigger/glob'
  | 'trigger/path'
  | 'trigger/event'
  | 'trigger/tz'
  | 'trigger/extra'
  | 'version/extends'
  | 'version/removed'

/** 只有在 `field` 取值 `equals` 时该字段才有意义（`cron` 只在 `trigger.kind: cron` 下）。 */
export interface Condition {
  readonly field: string
  readonly equals: string
}

export interface FieldSpec {
  readonly name: string
  readonly kind: FieldKind
  readonly required?: boolean
  readonly enum?: readonly (string | number)[]
  /** `kind: 'array'` 的元素规格。 */
  readonly items?: FieldSpec
  /** `kind: 'object'` 的字段。 */
  readonly fields?: readonly FieldSpec[]
  readonly when?: Condition
  readonly owner: Owner
  /** `owner: 'passthrough'` 必填。 */
  readonly why?: string
  readonly doc: string
}

const obj = (
  name: string,
  doc: string,
  owner: Owner,
  fields: readonly FieldSpec[],
  extra: Partial<FieldSpec> = {},
): FieldSpec => ({ name, kind: 'object', doc, owner, fields, ...extra })

const arr = (name: string, doc: string, owner: Owner, items: FieldSpec, extra = {}): FieldSpec => ({
  name,
  kind: 'array',
  doc,
  owner,
  items,
  ...extra,
})

const f = (spec: FieldSpec): FieldSpec => spec

/** 数字三件套：图级与节点级 budget 用同一份。 */
const BUDGET_FIELDS: readonly FieldSpec[] = [
  f({
    name: 'tokens',
    kind: 'positive-int',
    owner: 'structure/budget',
    doc: 'token 上限；一轮结束才拿到用量，只能事后判死',
  }),
  f({
    name: 'wallMs',
    kind: 'positive-int',
    owner: 'structure/budget',
    doc: '墙钟上限，到点硬 cancel',
  }),
  f({
    name: 'diskBytes',
    kind: 'positive-int',
    owner: 'structure/budget',
    doc: '磁盘上限；目前只在 lint 校验，运行期还没量',
  }),
]

const NODE_BUDGET_FIELDS: readonly FieldSpec[] = BUDGET_FIELDS.map((item) => ({
  ...item,
  owner: 'contract/budget' as const,
}))

export const TRIGGER_KINDS = ['manual', 'cron', 'at', 'watch', 'webhook', 'event'] as const
export const NODE_KINDS = ['agent', 'tool', 'join'] as const
export const ON_FAILURES = ['abort', 'keep-work', 'notify'] as const
export const GATE_KINDS = ['human', 'assert', 'budget'] as const
export const FROM_KINDS = ['graph', 'node'] as const
export const RETRY_BACKOFFS = ['fixed', 'exp'] as const
export const SHARED_LEVELS = ['serial', 'parallel'] as const
export const SHARE_VALUES = ['level'] as const

export const GRAPH_FIELDS: readonly FieldSpec[] = [
  f({
    name: 'id',
    kind: 'slug',
    required: true,
    owner: 'structure/required',
    doc: '图 id，slug，≤64',
  }),
  f({
    name: 'version',
    kind: 'positive-int',
    required: true,
    owner: 'structure/required',
    doc: '版本号，从 1 起，只增不改',
  }),
  f({
    name: 'extends',
    kind: 'string',
    owner: 'version/extends',
    doc: '父版引用 `<id>@<N>#<sha12>`，sha 取父版编译后规范化 JSON 的前 12 位',
  }),
  f({
    name: 'schemaVersion',
    kind: 'positive-int',
    required: true,
    owner: 'structure/required',
    doc: 'DSL 版本，当前只能是 1；升版必须配迁移器',
  }),
  f({
    name: 'title',
    kind: 'text',
    required: true,
    owner: 'structure/required',
    doc: '一句话标题',
  }),
  f({
    name: 'description',
    kind: 'text',
    owner: 'schema/type',
    doc: '补充说明，纯给人看',
  }),
  f({
    name: 'defaultModel',
    kind: 'model',
    owner: 'model/shape',
    doc: '全图默认模型 `<连接名>/<模型>`；agent 节点可用 model 覆写',
  }),
  obj(
    'trigger',
    '怎么启动：manual / cron / at / watch / webhook / event',
    'structure/required',
    [
      f({
        name: 'kind',
        kind: 'string',
        required: true,
        enum: TRIGGER_KINDS,
        owner: 'structure/trigger',
        doc: '触发方式',
      }),
      f({
        name: 'cron',
        kind: 'string',
        required: true,
        when: { field: 'kind', equals: 'cron' },
        owner: 'trigger/cron',
        doc: 'cron 表达式（kind: cron 时必填）',
      }),
      f({
        name: 'at',
        kind: 'string',
        required: true,
        when: { field: 'kind', equals: 'at' },
        owner: 'trigger/at',
        doc: '一次性时间点（kind: at 时必填）',
      }),
      f({
        name: 'glob',
        kind: 'string',
        required: true,
        when: { field: 'kind', equals: 'watch' },
        owner: 'trigger/glob',
        doc: '监视的 glob（kind: watch 时必填）',
      }),
      f({
        name: 'path',
        kind: 'string',
        required: true,
        when: { field: 'kind', equals: 'webhook' },
        owner: 'trigger/path',
        doc: 'webhook 路径（kind: webhook 时必填）',
      }),
      f({
        name: 'event',
        kind: 'string',
        required: true,
        when: { field: 'kind', equals: 'event' },
        enum: TRIGGER_EVENTS,
        owner: 'trigger/event',
        doc: '内部事件名（kind: event 时必填），目前只有 run-finished',
      }),
      f({
        name: 'graph',
        kind: 'string',
        when: { field: 'kind', equals: 'event' },
        owner: 'trigger/event',
        doc: '只关心这张图的完成 `<id>@<N>`；省略即任何图',
      }),
      f({
        name: 'on',
        kind: 'string',
        when: { field: 'kind', equals: 'event' },
        enum: RUN_FINISHED_MODES,
        owner: 'trigger/event',
        doc: '完成判定：success / failure / any，缺省 any',
      }),
      f({
        name: 'tz',
        kind: 'string',
        owner: 'trigger/tz',
        doc: 'cron 的时区，IANA 名；缺省本机时区',
      }),
    ],
    { required: true },
  ),
  obj(
    'concurrency',
    '并发策略',
    'structure/required',
    [
      f({
        name: 'maxConcurrentSessions',
        kind: 'positive-int',
        required: true,
        owner: 'structure/concurrency',
        doc: '同时在跑的会话数，硬顶 16；只有 agent 节点占会话',
      }),
      f({
        name: 'sharedLevel',
        kind: 'string',
        required: true,
        enum: SHARED_LEVELS,
        owner: 'structure/concurrency',
        doc: '同层 share 节点是否可并行',
      }),
    ],
    { required: true },
  ),
  arr(
    'inputs',
    '图级入参：run 启动时由人给',
    'structure/input',
    obj('inputs[]', '一条图入参', 'structure/input', [
      f({ name: 'name', kind: 'slug', required: true, owner: 'structure/input', doc: '入参名' }),
      f({ name: 'description', kind: 'text', owner: 'schema/type', doc: '给人看的说明' }),
      f({
        name: 'required',
        kind: 'boolean',
        owner: 'passthrough',
        why: 'false 才可选；缺省即必填，运行期读的是这个字段本身',
        doc: '是否必填，缺省 true',
      }),
    ]),
  ),
  arr(
    'nodes',
    '节点，至少一个',
    'structure/node',
    f({
      name: 'nodes[]',
      kind: 'object',
      owner: 'structure/node',
      doc: '一个节点',
      fields: [
        f({
          name: 'id',
          kind: 'slug',
          required: true,
          owner: 'structure/required',
          doc: '节点 id，同图唯一',
        }),
        f({
          name: 'kind',
          kind: 'string',
          required: true,
          enum: NODE_KINDS,
          owner: 'structure/node',
          doc: 'agent 跑会话，tool 跑工具，join 归并',
        }),
        f({
          name: 'parent',
          kind: 'slug',
          owner: 'structure/node',
          doc: '父节点 id，根节点省略；深度据此算',
        }),
        f({
          name: 'spawnedBy',
          kind: 'slug',
          owner: 'passthrough',
          why: '手写图不写它，运行期 spawn 的节点才补',
          doc: '谁 spawn 的',
        }),
        f({
          name: 'removed',
          kind: 'boolean',
          owner: 'version/removed',
          doc: '删掉父版这个节点（只能出现在带 extends 的版本，为真时只认 id）',
        }),
        obj(
          'contract',
          '节点契约：四段必填',
          'contract/required',
          [
            f({
              name: 'objective',
              kind: 'text',
              required: true,
              owner: 'contract/required',
              doc: '一句话目标',
            }),
            f({
              name: 'format',
              kind: 'text',
              required: true,
              owner: 'contract/required',
              doc: '产出格式要求',
            }),
            arr(
              'boundaries',
              '边界，至少一条',
              'contract/required',
              f({
                name: 'boundaries[]',
                kind: 'text',
                owner: 'contract/required',
                doc: '一条边界',
              }),
              { required: true },
            ),
            arr(
              'tools',
              '工具白名单；空数组 = 没有插件工具（自装工具常开）',
              'contract/required',
              f({ name: 'tools[]', kind: 'slug', owner: 'contract/required', doc: '工具名' }),
            ),
          ],
          { required: true },
        ),
        arr(
          'inputs',
          '静态输入边：父节点递什么',
          'edge/input',
          obj('inputs[]', '一条输入边', 'edge/input', [
            obj(
              'from',
              '来源',
              'edge/input',
              [
                f({
                  name: 'kind',
                  kind: 'string',
                  required: true,
                  enum: FROM_KINDS,
                  owner: 'edge/input',
                  doc: 'graph 取图入参，node 取上游产物',
                }),
                f({
                  name: 'name',
                  kind: 'slug',
                  required: true,
                  when: { field: 'kind', equals: 'graph' },
                  owner: 'edge/input',
                  doc: '图入参名（kind: graph 时必填）',
                }),
                f({
                  name: 'node',
                  kind: 'slug',
                  required: true,
                  when: { field: 'kind', equals: 'node' },
                  owner: 'edge/input',
                  doc: '上游节点 id（kind: node 时必填）',
                }),
                f({
                  name: 'path',
                  kind: 'out-path',
                  required: true,
                  when: { field: 'kind', equals: 'node' },
                  owner: 'edge/input',
                  doc: '上游产物路径（kind: node 时必填）',
                }),
              ],
              { required: true },
            ),
            f({
              name: 'as',
              kind: 'string',
              owner: 'edge/input',
              doc: 'inbox 内落点名，缺省按源文件名推导',
            }),
            f({
              name: 'required',
              kind: 'boolean',
              owner: 'passthrough',
              why: '缺省即必需，运行期在 pack 里读这个字段',
              doc: '是否必需，缺省 true',
            }),
          ]),
        ),
        arr(
          'outputs',
          '产物，必须含 summary.md',
          'contract/output',
          obj('outputs[]', '一条产物', 'contract/output', [
            f({
              name: 'path',
              kind: 'out-path',
              required: true,
              owner: 'contract/output',
              doc: '相对 out/ 的路径',
            }),
            f({
              name: 'mediaType',
              kind: 'string',
              required: true,
              owner: 'contract/output',
              doc: '媒体类型',
            }),
            f({
              name: 'maxBytes',
              kind: 'positive-int',
              owner: 'contract/output',
              doc: '该产物字节上限',
            }),
            f({
              name: 'required',
              kind: 'boolean',
              owner: 'passthrough',
              why: '缺省即必需，运行期在 commit 里读这个字段',
              doc: '是否必需，缺省 true',
            }),
          ]),
          { required: true },
        ),
        f({
          name: 'share',
          kind: 'string',
          enum: SHARE_VALUES,
          owner: 'edge/node',
          doc: '加入本层共享区，只能写 level',
        }),
        arr(
          'needs',
          '依赖；有 parent 时必须含 parent',
          'structure/needs',
          f({ name: 'needs[]', kind: 'slug', owner: 'structure/needs', doc: '节点 id' }),
        ),
        obj('gate', '闸门', 'edge/node', [
          f({
            name: 'kind',
            kind: 'string',
            required: true,
            enum: GATE_KINDS,
            owner: 'edge/node',
            doc: 'human 问人，assert 跑命令，budget 卡预算',
          }),
          f({
            name: 'summary',
            kind: 'text',
            required: true,
            when: { field: 'kind', equals: 'human' },
            owner: 'edge/node',
            doc: '给看的人一句说明（kind: human 时必填）',
          }),
          f({
            name: 'command',
            kind: 'string',
            required: true,
            when: { field: 'kind', equals: 'assert' },
            owner: 'edge/node',
            doc: '断言命令（kind: assert 时必填）',
          }),
          f({
            name: 'timeoutMs',
            kind: 'positive-int',
            owner: 'passthrough',
            why: '闸门运行期统一超时，命令级超时未接',
            doc: '命令超时',
          }),
          f({ name: 'tokens', kind: 'positive-int', owner: 'schema/type', doc: 'token 门槛' }),
          f({ name: 'wallMs', kind: 'positive-int', owner: 'schema/type', doc: '墙钟门槛' }),
        ]),
        obj('budget', '节点级预算，覆盖图级', 'contract/budget', NODE_BUDGET_FIELDS),
        obj('retry', '失败重试', 'contract/retry', [
          f({
            name: 'max',
            kind: 'non-negative-int',
            required: true,
            owner: 'contract/retry',
            doc: '重试次数，0 表示不重试',
          }),
          f({
            name: 'backoff',
            kind: 'string',
            required: true,
            enum: RETRY_BACKOFFS,
            owner: 'contract/retry',
            doc: '退避方式',
          }),
        ]),
        f({
          name: 'executor',
          kind: 'string',
          required: true,
          when: { field: 'kind', equals: 'agent' },
          owner: 'edge/node',
          doc: '执行器名（agent 节点必填）',
        }),
        f({
          name: 'model',
          kind: 'model',
          owner: 'model/shape',
          doc: '这一跑用哪条连接与模型 `<连接名>/<模型>`（只许 agent 节点）',
        }),
        arr(
          'skills',
          '本节点要用的 skill 名（只许 agent 节点，见 ADR-0011 §3.8）',
          'skill/shape',
          f({
            name: 'skills[]',
            kind: 'slug',
            owner: 'skill/shape',
            doc: '安装名',
          }),
          { when: { field: 'kind', equals: 'agent' } },
        ),
        arr(
          'requires',
          '需要的平台能力',
          'passthrough',
          f({
            name: 'requires[]',
            kind: 'capability',
            owner: 'passthrough',
            why: '能力名只有运行期比对，静态不判合法值',
            doc: '能力名',
          }),
          { why: '能力表在 platform 里，lint 只当字符串透传' },
        ),
        f({
          name: 'tool',
          kind: 'string',
          required: true,
          when: { field: 'kind', equals: 'tool' },
          owner: 'edge/node',
          doc: '工具名（tool 节点必填）',
        }),
      ],
    }),
    { required: true },
  ),
  f({
    name: 'onFailure',
    kind: 'string',
    required: true,
    enum: ON_FAILURES,
    owner: 'structure/required',
    doc: '失败策略',
  }),
  obj('budget', '图级预算', 'structure/required', BUDGET_FIELDS, { required: true }),
]

/** 顶层字段名集合，供未知字段检查用。 */
export const GRAPH_FIELD_NAMES: ReadonlySet<string> = new Set(GRAPH_FIELDS.map((x) => x.name))
export const NODE_FIELD_NAMES: ReadonlySet<string> = new Set(
  GRAPH_FIELDS.find((x) => x.name === 'nodes')?.items?.fields?.map((x) => x.name) ?? [],
)

/** 当前支持的最高 schemaVersion。 */
export const LATEST_SCHEMA = 1

/**
 * `schemaVersion` 升版钩子：key 是**目标**版本，值是把它前一版转过来的函数。
 * 有版本没有迁移器 → `bad-schema`。
 */
export const MIGRATIONS: Readonly<
  Record<number, (raw: Record<string, unknown>) => Record<string, unknown>>
> = {}
