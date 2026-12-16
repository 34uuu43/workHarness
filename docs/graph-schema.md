# 图 DSL schema v1

> 本文件由 `pnpm schema:doc` 从 `packages/graph/src/schema/v1.ts` 生成，别手改；CI 会比对。
>
> 「校验方」是负责这条字段的 lint 规则；`透传` 表示现在只做类型检查或不校验，理由写在同一列。

| 路径 | 类型 | 必填 | 取值 | 校验方 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `id` | slug | 是 |  | structure/required | 图 id，slug，≤64 |
| `version` | positive-int | 是 |  | structure/required | 版本号，从 1 起，只增不改 |
| `extends` | string | 否 |  | version/extends | 父版引用 `<id>@<N>#<sha12>`，sha 取父版编译后规范化 JSON 的前 12 位 |
| `schemaVersion` | positive-int | 是 |  | structure/required | DSL 版本，当前只能是 1；升版必须配迁移器 |
| `title` | text | 是 |  | structure/required | 一句话标题 |
| `description` | text | 否 |  | schema/type | 补充说明，纯给人看 |
| `defaultModel` | model | 否 |  | model/shape | 全图默认模型 `<连接名>/<模型>`；agent 节点可用 model 覆写 |
| `trigger` | object | 是 |  | structure/required | 怎么启动：manual / cron / at / watch / webhook / event |
| `trigger.kind` | string | 是 | manual / cron / at / watch / webhook / event | structure/trigger | 触发方式 |
| `trigger.cron` | string | 是 |  | trigger/cron | cron 表达式（kind: cron 时必填） |
| `trigger.at` | string | 是 |  | trigger/at | 一次性时间点（kind: at 时必填） |
| `trigger.glob` | string | 是 |  | trigger/glob | 监视的 glob（kind: watch 时必填） |
| `trigger.path` | string | 是 |  | trigger/path | webhook 路径（kind: webhook 时必填） |
| `trigger.event` | string | 是 | run-finished | trigger/event | 内部事件名（kind: event 时必填），目前只有 run-finished |
| `trigger.graph` | string | 否 |  | trigger/event | 只关心这张图的完成 `<id>@<N>`；省略即任何图 |
| `trigger.on` | string | 否 | success / failure / any | trigger/event | 完成判定：success / failure / any，缺省 any |
| `trigger.tz` | string | 否 |  | trigger/tz | cron 的时区，IANA 名；缺省本机时区 |
| `concurrency` | object | 是 |  | structure/required | 并发策略 |
| `concurrency.maxConcurrentSessions` | positive-int | 是 |  | structure/concurrency | 同时在跑的会话数，硬顶 16；只有 agent 节点占会话 |
| `concurrency.sharedLevel` | string | 是 | serial / parallel | structure/concurrency | 同层 share 节点是否可并行（share / 共享区还没实现：只校验取值，写了不生效） |
| `inputs` | array | 否 |  | structure/input | 图级入参：run 启动时由人给 |
| `inputs[]` | object | 否 |  | structure/input | 一条图入参 |
| `inputs[].name` | slug | 是 |  | structure/input | 入参名 |
| `inputs[].description` | text | 否 |  | schema/type | 给人看的说明 |
| `inputs[].required` | boolean | 否 |  | 透传（false 才可选；缺省即必填，运行期读的是这个字段本身） | 是否必填，缺省 true |
| `nodes` | array | 是 |  | structure/node | 节点，至少一个 |
| `nodes[]` | object | 否 |  | structure/node | 一个节点 |
| `nodes[].id` | slug | 是 |  | structure/required | 节点 id，同图唯一 |
| `nodes[].kind` | string | 是 | agent / tool / join | structure/node | agent 跑会话，tool 跑工具，join 归并 |
| `nodes[].parent` | slug | 否 |  | structure/node | 父节点 id，根节点省略；深度据此算 |
| `nodes[].spawnedBy` | slug | 否 |  | 透传（手写图不写它，运行期 spawn 的节点才补） | 谁 spawn 的 |
| `nodes[].removed` | boolean | 否 |  | version/removed | 删掉父版这个节点（只能出现在带 extends 的版本，为真时只认 id） |
| `nodes[].contract` | object | 是 |  | contract/required | 节点契约：四段必填 |
| `nodes[].contract.objective` | text | 是 |  | contract/required | 一句话目标 |
| `nodes[].contract.format` | text | 是 |  | contract/required | 产出格式要求 |
| `nodes[].contract.boundaries` | array | 是 |  | contract/required | 边界，至少一条 |
| `nodes[].contract.boundaries[]` | text | 否 |  | contract/required | 一条边界 |
| `nodes[].contract.tools` | array | 否 |  | contract/required | 工具白名单；空数组 = 没有插件工具（自装工具常开） |
| `nodes[].contract.tools[]` | slug | 否 |  | contract/required | 工具名 |
| `nodes[].inputs` | array | 否 |  | edge/input | 静态输入边：父节点递什么 |
| `nodes[].inputs[]` | object | 否 |  | edge/input | 一条输入边 |
| `nodes[].inputs[].from` | object | 是 |  | edge/input | 来源 |
| `nodes[].inputs[].from.kind` | string | 是 | graph / node | edge/input | graph 取图入参，node 取上游产物 |
| `nodes[].inputs[].from.name` | slug | 是 |  | edge/input | 图入参名（kind: graph 时必填） |
| `nodes[].inputs[].from.node` | slug | 是 |  | edge/input | 上游节点 id（kind: node 时必填） |
| `nodes[].inputs[].from.path` | out-path | 是 |  | edge/input | 上游产物路径（kind: node 时必填） |
| `nodes[].inputs[].as` | string | 否 |  | edge/input | inbox 内落点名，缺省按源文件名推导 |
| `nodes[].inputs[].required` | boolean | 否 |  | 透传（缺省即必需，运行期在 pack 里读这个字段） | 是否必需，缺省 true |
| `nodes[].outputs` | array | 是 |  | contract/output | 产物，必须含 summary.md |
| `nodes[].outputs[]` | object | 否 |  | contract/output | 一条产物 |
| `nodes[].outputs[].path` | out-path | 是 |  | contract/output | 相对 out/ 的路径 |
| `nodes[].outputs[].mediaType` | string | 是 |  | contract/output | 媒体类型 |
| `nodes[].outputs[].maxBytes` | positive-int | 否 |  | contract/output | 该产物字节上限 |
| `nodes[].outputs[].required` | boolean | 否 |  | 透传（缺省即必需，运行期在 commit 里读这个字段） | 是否必需，缺省 true |
| `nodes[].share` | string | 否 | level | edge/node | 加入本层共享区，只能写 level（共享区还没实现：写了不生效） |
| `nodes[].needs` | array | 否 |  | structure/needs | 依赖；有 parent 时必须含 parent |
| `nodes[].needs[]` | slug | 否 |  | structure/needs | 节点 id |
| `nodes[].gate` | object | 否 |  | edge/node | 闸门 |
| `nodes[].gate.kind` | string | 是 | human / assert | edge/node | human 问人，assert 跑命令（原本的 budget 闸门没有实现，已删；预算用 budget.* 字段） |
| `nodes[].gate.summary` | text | 是 |  | edge/node | 给看的人一句说明（kind: human 时必填） |
| `nodes[].gate.command` | string | 是 |  | edge/node | 断言命令（kind: assert 时必填） |
| `nodes[].gate.timeoutMs` | positive-int | 否 |  | 透传（闸门运行期统一超时，命令级超时未接） | 命令超时 |
| `nodes[].budget` | object | 否 |  | contract/budget | 节点级预算，覆盖图级 |
| `nodes[].budget.tokens` | positive-int | 否 |  | contract/budget | token 上限；一轮结束才拿到用量，只能事后判死 |
| `nodes[].budget.wallMs` | positive-int | 否 |  | contract/budget | 墙钟上限，到点硬 cancel |
| `nodes[].budget.diskBytes` | positive-int | 否 |  | contract/budget | 磁盘上限；目前只在 lint 校验，运行期还没量 |
| `nodes[].retry` | object | 否 |  | contract/retry | 失败重试（未接：调度器无 attempt，写了不生效） |
| `nodes[].retry.max` | non-negative-int | 是 |  | contract/retry | 重试次数，0 表示不重试 |
| `nodes[].retry.backoff` | string | 是 | fixed / exp | contract/retry | 退避方式 |
| `nodes[].executor` | string | 是 |  | edge/node | 执行器名（agent 节点必填） |
| `nodes[].model` | model | 否 |  | model/shape | 这一跑用哪条连接与模型 `<连接名>/<模型>`（只许 agent 节点） |
| `nodes[].skills` | array | 否 |  | skill/shape | 本节点要用的 skill 名（只许 agent 节点，见 ADR-0011 §3.8） |
| `nodes[].skills[]` | slug | 否 |  | skill/shape | 安装名 |
| `nodes[].requires` | array | 否 |  | 透传（还没接：只有名字被透传，没有任何读者） | 需要的平台能力 |
| `nodes[].requires[]` | capability | 否 |  | 透传（还没接：运行期并不比对（类型是执行器 Capability，文档写的是平台能力，两个口径也没统一）；lint 只当字符串透传） | 能力名 |
| `nodes[].tool` | string | 是 |  | edge/node | 工具名（tool 节点必填） |
| `onFailure` | string | 是 | abort / keep-work | structure/required | 失败策略：abort 是任一节点失败就掐整跑、keep-work 是只挡下游别的照跑 |
| `budget` | object | 是 |  | structure/required | 图级预算 |
| `budget.tokens` | positive-int | 否 |  | structure/budget | token 上限；一轮结束才拿到用量，只能事后判死 |
| `budget.wallMs` | positive-int | 否 |  | structure/budget | 墙钟上限，到点硬 cancel |
| `budget.diskBytes` | positive-int | 否 |  | structure/budget | 磁盘上限；目前只在 lint 校验，运行期还没量 |
