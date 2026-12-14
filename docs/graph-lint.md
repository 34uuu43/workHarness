# 图静态检查（`harness graph lint`）

先把"包可信"变成可静态验证的：`inbox` 里能出现的东西，必须先是声明出来的。
检查不联网、不执行，0.2 秒内跑完，CI 里是硬门槛。

## 规则

| 域          | code                                                                                                                                                                                           | 级别  | 拦什么                                                                                                                                   |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `shape`     | `unknown-field`                                                                                                                                                                                | error | 拼错字段名，嵌套层也查。宁可报错不静默丢字段                                                                                             |
| `schema`    | `bad-type` / `bad-enum`                                                                                                                                                                        | error | 字段类型或取值不在表里（表见 `docs/graph-schema.md`）                                                                                    |
| `schema`    | `bad-schema`                                                                                                                                                                                   | error | `schemaVersion` 高于本程序，或缺对应迁移器                                                                                               |
| `structure` | `missing-field` / `not-object` / `bad-version` / `bad-on-failure` / `bad-budget`                                                                                                               | error | 图头字段缺失或类型错                                                                                                                     |
| `structure` | `bad-id` / `dup-id` / `bad-kind` / `bad-parent` / `self-parent` / `unknown-parent` / `cycle`                                                                                                   | error | 节点 id 与父子关系坏                                                                                                                     |
| `structure` | `too-deep`                                                                                                                                                                                     | error | 超过深度 4                                                                                                                               |
| `structure` | `bad-trigger` / `bad-concurrency` / `bad-input` / `dup-input`                                                                                                                                  | error | 触发 kind、并发、图级入参非法                                                                                                            |
| `trigger`   | `cron`+`cron-bad` / `at`+`at-bad` / `glob`+`glob-bad` / `path`+`path-bad` / `tz`+`tz-bad` / `event`+`event-bad` / `event`+`event-on-bad` / `event`+`event-graph-bad` / `extra`+`trigger-extra` | error | cron 段数/越界/步长坏、at 不是带偏移的真实时间、glob 绝对或含 `..`、路径格式坏、时区不认识、事件名/`on`/目标图不对、当前 kind 带了别的键 |
| `trigger`   | `cron`/`at`/`glob`/`path`/`event`+`empty-trigger`                                                                                                                                              | error | cron / at / watch / webhook / event 缺各自的字段                                                                                         |
| `trigger`   | `at`+`at-past`                                                                                                                                                                                 | warn  | `at` 已经过去                                                                                                                            |
| `structure` | `no-nodes` / `too-many-nodes`                                                                                                                                                                  | error | 空图 / 静态节点已超 500                                                                                                                  |
| `structure` | `node-budget-tight`                                                                                                                                                                            | warn  | 静态节点超 100，审阅开始变贵                                                                                                             |
| `structure` | `session-budget-high`                                                                                                                                                                          | warn  | 并发会话超本机默认 4                                                                                                                     |
| `structure` | `bad-need` / `unknown-need` / `self-need` / `need-parent`                                                                                                                                      | error | needs 类型错、指向不存在、指向自己、漏直系父                                                                                             |
| `contract`  | `required`+`missing-contract` / `empty-field` / `empty-boundaries` / `empty-boundary` / `bad-tools` / `bad-tool`                                                                               | error | 契约四段缺失或工具非法                                                                                                                   |
| `contract`  | `output`+`no-outputs` / `bad-output` / `bad-path` / `dup-path` / `bad-media-type` / `bad-max-bytes` / `no-summary`                                                                             | error | 产物缺失、路径逃出 out/、没有 summary.md                                                                                                 |
| `contract`  | `budget`+`bad-budget` / `retry`+`bad-retry`                                                                                                                                                    | error | 节点预算、重试非法                                                                                                                       |
| `edge`      | `node`+`no-executor` / `no-tool` / `bad-gate` / `bad-share`                                                                                                                                    | error | 节点缺执行器或工具、闸门或共享档非法                                                                                                     |
| `edge`      | `input`+`no-from` / `bad-from-kind` / `unknown-graph-input` / `unknown-node` / `no-path` / `undeclared-path` / `not-needed` / `bad-alias` / `bad-inputs` / `bad-input`                         | error | 输入边指向不存在或没声明的东西，或没在 needs 点名                                                                                        |
| `edge`      | `join`+`join-too-few`                                                                                                                                                                          | error | join 少于两条节点输入                                                                                                                    |
| `pack`      | `alias`+`alias-collision` / `size`+`too-many-files` / `size`+`too-many-bytes`                                                                                                                  | error | 落点重名（含按源名推导出来的重名）、包超 24 文件或 256 KB                                                                                |
| `pack`      | `alias-derived`                                                                                                                                                                                | warn  | 多条输入没写 `as`，静态期无法查冲突                                                                                                      |
| `text`      | `mention`+`mention-not-packed` / `packed-not-mentioned`                                                                                                                                        | warn  | 正文提到没递进来，或递进来正文没提                                                                                                       |
| `model`     | `shape`+`bad-model` / `missing`+`model-missing` / `not-agent`+`model-not-agent`                                                                                                                | error | `provider/model` 形状坏、agent 节点没绑定模型、host 节点写了 `model`                                                                     |
| `skill`     | `shape`+`bad-skill` / `not-agent`+`skill-not-agent` / `duplicate`+`duplicate-skill` / `capability`+`skill-capability`                                                                          | error | skill 名不合安装名形状、host 节点挂 skill、同节点重复、执行器没有 skills 能力                                                            |
| `version`   | `extends`+`bad-extends` / `extends-version` / `extends-missing` / `extends-id-mismatch` / `extends-pin-drift` / `extends-cycle` / `extends-too-long`                                           | error | 父版引用写错、版本不接父版 +1、父版不在或被改、成环、超 8 层                                                                             |
| `version`   | `extends`+`extends-unresolved`                                                                                                                                                                 | warn  | 没给 graphs 根，`extends` 按未合并处理                                                                                                   |
| `version`   | `removed`+`removed-without-extends` / `removed-unknown` / `removed-extra`                                                                                                                      | error | 没继承就写删除、删父版没有的节点或字段、删除时还带别的键                                                                                 |
| `version`   | `removed`+`removed-not-true`                                                                                                                                                                   | warn  | `removed` 写的不是 `true`，不会真的删                                                                                                    |
| `version`   | `layout`+`dir-id-mismatch`                                                                                                                                                                     | error | 图 `id` 与 `graphs/<id>/` 目录名不一致（允许 `_` 前缀）                                                                                  |
| `migration` | `file`+`migration-missing` / `migration-bad` / `migration-from-to` / `migration-empty`                                                                                                         | error | 第二版起缺迁移文件、文件写坏、`from`/`to` 不接上下版、有改动却空着                                                                       |
| `migration` | `entry`+`migration-bad-path` / `migration-duplicate` / `migration-bad-kind` / `migration-no-reason` / `migration-kind-mismatch` / `migration-extra`                                            | error | 条目缺 `path`、重复、词表外的 `kind`、没写理由、`kind` 与 diff 分类不符、写了没变的路径                                                  |
| `migration` | `coverage`+`migration-uncovered`                                                                                                                                                               | error | 两版之间改了但迁移文件没逐条写（指回图文件那一行）                                                                                       |

error 阻塞合入；warn 只打印。

`trigger` 在这里**只校验形状**。真正执行归 daemon：cron / at / watch / webhook / event 都只往队列投递，执行仍只有 `runGraph` 一条路（[ADR-0010](adr/0010-triggers-and-queue.md)）。手工跑仍然用 `harness run`，不需要 daemon。

## 用法

```bash
harness graph new my-graph            # 生成 graphs/my-graph/v1.yaml
harness graph lint                    # 检查 graphs/ 下全部
harness graph lint some/v1.yaml       # 检查单文件
harness graph lint alpha@2            # 检查某一版（不给版本取最高版并说出来）
harness graph lint --json             # 给 CI 消费
harness graph diff alpha@1 alpha@2    # 三层比对，有差异退出码 1
harness graph diff alpha@1 alpha@2 --json  # 迁移对账吃这份条目
harness graph check alpha             # 可编译即打印节点树
harness graph show alpha              # 打印合并结果，每段标出来源文件与行号
harness graph show alpha --json       # 机器读的来源表
harness graph next alpha              # 写 v2 骨架（extends 带 pin）与迁移存根
harness graph next alpha --repin      # 父版改过之后只重算最新版那条 pin
harness graph schema                  # 打印字段表（markdown）；--json 给机器
```

### 版本与 pin

引用可以写 `<id>`、`<id>@<N>` 或文件路径。种子目录 `graphs/_<id>/` 用裸 `<id>` 也能寻址（目录名带一个 `_` 只表示"随包种子"）。`extends` 必须写成 `<id>@<N>#<sha12>`，`sha12` 是父版编译后规范化 JSON 的 sha256 前 12 位；父版一改，子版的 `extends-pin-drift` 立刻红。`graph next` 会把 pin 算好，改完父版用 `--repin` 重算，或干脆再升一版。

`extends` 按 key 深合并，数组整体替换；`nodes` 按 `id` 合并，子版只写要改的节点。要删父版节点就写一条 `- id: x` 加 `removed: true`，这时只认 `id`；要删父版字段就在该字段写 `{ removed: true }`，同样只认这一个键。两者都只能出现在带 `extends` 的版本里，删不到东西报 `removed-unknown`，编译产物里不留占位。合并后的图会把全部规则重跑一遍，所以 `needs`、深度、规模都按合成结果算。

finding 指回真正的来源文件：父版字段的问题落在父版那一行，子版自己的落在子版。`graph show` 把同样的来源表打给人看，别对着一处行号猜是谁写的。

### diff

`graph diff <a> <b>` 固定三层：图级（`trigger`、`concurrency`、`budget`、`onFailure`、`inputs`、`title`、`description`、`defaultModel`）、节点增删（`node-add` / `node-remove`）、节点内（契约归 `prompt`、输入边归 `input`/`edge`、产物归 `output`、模型归 `model`，其余按字段归类）。空差异退出码 0，有差异 1。

节点删除的路径是 `nodes[<下标>]`，节点新增是 `nodes[<下标>].id` —— 同一位置又删又加（改名）时两条路径不会撞，迁移文件能把两笔都记下。

`--json` 的 `items[].path` 就是迁移文件要写的规范化路径，迁移校验与这里共用同一个引擎，不会各说各话。键序不参与判等。

### 迁移文件

第二版起 `graphs/<id>/v<N>.migration.yaml` 必填，逐条写清这一版相对上一版改了什么：

```yaml
from: 1
to: 2
changes:
  - path: nodes[0].contract.objective
    kind: prompt
    reason: 收窄到只在近 3 天
  - path: nodes[2]
    kind: node-remove
    reason: 并入 digest
```

`path` 用 `graph diff --json` 的规范化路径。diff 出的每条必须被一条且仅一条条目覆盖（`migration-uncovered`），多写没变的路径报 `migration-extra`，重复报 `migration-duplicate`。`kind` 必须是 diff 的分类之一且与实际情况一致（`migration-kind-mismatch`），`reason` 不能空。节点增删各自成条，`node-remove` 不能拿字段条目代替。

`version` 与 `extends` 每版都跟着变，不必单独写条目。

### fixture

回归 fixture 存在 `graphs/<id>/fixtures/<节点>/`（节点 id 里的 `/` 写 `__`），从真跑里录，用来在原契约下重放。录与查都不碰模型：

```bash
harness fixtures record <runId> --node web --data data   # 录输入字节、pack、summary
harness fixtures record <runId> --node web --must-contain 结论   # 顺带钉关键词
harness fixtures check                                   # 全量确定性核对
harness fixtures check alpha@2                           # 只查某版
```

`fixture.yaml` 记 `from`（run / 节点 / 版本 / 图哈希 / 录制时的模型）、输入边、产物清单与可选 `must_contain`。`record` 只收静态节点（运行期 spawn 的 id 每次都变），单节点沿用 256 KB / 24 文件上限，已存在要 `--force`。

`check` 只做不需要模型的活：inbox 字节与 `pack.json` 对账、节点是否还在目标版、输入边是否与目标版一致、summary 是否还在且含关键词。边按**实际落点**比（没写 `as` 就用缺省落点，`graph` 输入是 `<name>.md`），刚录完不会自己报 stale。码：`fixture-bad`（登记表或字节坏了）、`fixture-must-contain`、`fixture-stale`（输入变了，warn）、`fixture-orphan`（节点没了，warn）。有 error 退出码 1。`from.model` 只作溯源，`check` 不比。

产物清单只作记录，**不参与判定**：回归跑的是新契约，拿旧清单比会把"故意改了 `maxBytes`"也算成错。

### regression

```bash
harness regression alpha@2 --model <provider/model>          # 按 alpha@2 的契约重放全部 fixture
harness regression alpha@2 --require-all --jobs 1 --json     # 缺 fixture 也算失败；串行；给机器
```

每个 fixture 一个新 run、一个节点：`SchedulerOptions.frozen` 把录下的包直接塞进 `materialize`，节点间依赖摘掉（包已经带了输入），人工闸门自动放行。判的是**新契约能不能满足**：声明的产物在不在、有没有多写、缺 `summary.md`、超 `maxBytes`、token 超预算；只有 fixture 写了 `must_contain` 才查关键词。逐节点给 `pass` / `drift` / `fail` 与原因，任一非 `pass` 退出码 1。

`model` 缺省按节点绑定（`node.model` → `graph.defaultModel`），`--model` / `WH_MODEL` 可压过全图；连接用 `--connections` 或 `WH_CONNECTIONS`（`--provider` 是单条目糖），与 `harness run` 同一套解析。回归要真模型，不像 `check` 那样离线。

缺 fixture（`fixture-missing`）、指着已删节点（`fixture-orphan`）、字节坏掉跳过（`fixture-bad`）、fixture 是别的模型录的（`fixture-model-drift`）都只进 `notes` 告警，不拦；`--require-all` 把缺 fixture 抬成失败。`--jobs` 默认 2，只影响回归自己的池。

## 字段表就是规则源

`packages/graph/src/schema/v1.ts` 是唯一字段表：未知字段、枚举、类型、必填都从它取，`docs/graph-schema.md` 由 `pnpm schema:doc` 生成、CI 用 `pnpm schema:check` 比对。

加字段必须同时选一个 `owner`：

- 填规则 id → 覆盖率测试会真的删掉该字段、塞错值，断言那条规则报错（`packages/graph/test/schema.test.ts`）。
- `owner: 'schema/type'` → 只挨类型检查。
- `owner: 'passthrough'` → 必须写 `why`，说明为什么现在不校验。

所以"加了字段忘了写规则"和"改了规则忘了改表"都会红。

## 边界

- 尺寸是估算：静态期没有真实文件，按上游 `outputs[].maxBytes` 累加，没写就用 32 KB 估。估算值写进 finding 的 `detail`，不假装精确。
- 落点名先去掉 `inbox/` 前缀再比：`as: inbox/x.md` 与 `as: x.md` 是同一个落点，物化也不会变成 `inbox/inbox/x.md`。
- 没写 `as` 时按运行期同一套规则推导落点名（图入参 `<name>.md`、节点产物取文件名），推导得出来就一起查冲突；只有推导不出来（字段残缺）才留给运行期。
- 文本层是启发式，只告警。真正"给少了"要到运行时 `harness trace --show pack` 才看得清。
- 行号由 YAML AST 定位；父版合并进来的段落指回父版原文件，路径走不到时退回最近锚点，可以偏，但不会编造。
