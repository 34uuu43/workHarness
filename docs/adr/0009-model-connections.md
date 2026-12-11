# ADR-0009 模型连接表与按节点绑定

- 状态：**已采纳**（2026-12-11 批准）
- 日期：2026-12-11
- 前置：ADR-0005、ADR-0008
- 里程碑：M2.5

## 1. 问题

模型现在是**整跑一个值**：`--model`（或 `WH_MODEL`）管全图，`--provider` 只能给一个 provider 文件。三件事做不了：

1. **不能按节点配模型**：取证该走便宜快的，综合该走强的，一张图里定不了；想分档只能拆成两张图。
2. **换环境要改命令**：没有"同一张图，本地跑内网模型、CI 跑公网模型"的表达，同一个 `--model` 字符串硬绑地址。
3. **key 没有归属**：provider 文件带 key，靠人记着传；一张图要两个端点就得两次运行。

## 2. 方案取舍

- **A. 档位枚举**（`fast` / `strong`）：写法固定，但"哪档用什么"是全局约定，节点想点名某个连接做不到；加了新用处就得改枚举。
- **B. 节点直写 `baseURL`**：一张图里地址到处重复，key 还是得另给，改地址要动图（动图就是升版）。
- **C. 连接表 + 节点写逻辑名字**（采纳）：名字由用户起（`deep`、`fast`、`local-qwen`），表把名字映射到 provider 与 key。**图里只有名字，地址只在表里**；换环境 = 换表，图一个字不改。

C 把"换模型"和"换地址"分开：改节点上的名字是契约变更（要升版、要迁移条目），改表里同一个名字指向谁不是，不用动图。这也是它在 CI 里能用的原因 —— 托管 runner 上 `WH_CONNECTIONS` 把 `deep` 指到公网端点，图和迁移文件都不用碰。

## 3. 决策

### 3.1 连接表

- 文件是 `{ "<名字>": { baseURL | options, npm?, models: [...] } }`，一个文件多条目。
- 名字只允许字母数字开头的 `[a-z0-9._-]`，与 `provider/model` 前缀同一套正则（`CONNECTION_NAME`）。
- 条目字段封闭：只认 `baseURL`、`options`、`npm`、`models`，多一个就报错；`models` 必填非空，不许带 `/`；`baseURL` 与 `options` 至少给一个。
- 来源：`--connections <file>` 或 `WH_CONNECTIONS`（路径）。同名被两个来源定义即错，不静默覆盖。
- `--provider <file>` 保留为**单条目糖**：条目名取文件里的 `name`。老命令、`probe-net.yml` 不用改。
- **表不进仓库**（带 key）：模板放 `docs/ci/connections.example.json`，本地惯例放仓库外或 `/connections.json`（已 ignore）。

### 3.2 节点绑定

- `node.model: <名字>/<模型>`；`graph.defaultModel` 给全图默认，节点可覆写。
- 优先级：`--model`（临时全图改） > `node.model` > `graph.defaultModel`。
- DSL 必须显式：agent 节点既没有 `node.model` 也没有 `defaultModel` → lint error（`model/missing`）。`--model` 因此从"兜底"变成"故意改一跑"，不再是隐式来源。
- host（`join`/`tool`）节点带 `model` → error（`model/not-agent`）。
- 动态子节点不写模型，**继承 spawn 它的父节点**；父节点没有就不设，由执行器兜底。

### 3.3 校验分层

- **lint 只管形状**（`provider/model` 正则）：lint 看不到连接表。
- **运行期 fail-fast**：所有 agent 节点先统一解析，连接不存在（`model/connection`）、连接没提供该模型（`model/not-offered`）一次列全，退出 1，连 run 目录都不建。
- 写进节点配置的只有**当前模型那一条** provider 块，别的连接的地址与 key 不外溢到该节点的 `opencode.json`。

运行期报错逐条带码：`model/missing`、`model/shape`、`model/connection`、`model/not-offered`，仍需一次列全、退出 1、不建 run 目录。lint 的码与运行期的码同词，便于搜。

### 3.4 版本语义

`model` 是契约的一部分：`graph diff` 给 `model` kind，迁移文件必须为它写条目并给理由。改表里同名指向谁**不算**，因为那不是图的内容。

### 3.5 回归

- 回归按**当前**绑定跑（否则新绑定永远测不到），`--model` 仍可强制。
- fixture 额外记 `model: <名字>/<模型>` 作溯源；与当前绑定不同只记 `fixture-model-drift` 提示，不拦。
- 判定语义不变：仍按契约满足判，不因换了模型放宽或收紧。

### 3.6 落地顺序

`docs/build-parts.md` 的 22–25，一次只合一件：先连接表与解析（DSL 不动、行为等价），再上字段与规则，再对接 fixture/CI，最后升参考图与文档。

## 4. 后果

- 一张图里能混用不同连接与模型，也能按节点分档省钱。
- 换环境只改表；表是唯一放 key 的地方，key 不再散进命令行历史。
- 代价：多一个必须维护的文件；名字成了要长期守住的契约（改名 = 给用到它的每张图升版）。
- 它**不解决**托管 runner 到不了内网这件事。CI 要真跑，`deep` 得指公网端点或隧道，runner 还得装 `opencode`；否则仍然降级告警。

## 5. 非目标

- 不做自动降级/故障转移，不做按节点的温度、`maxTokens` 等参数。
- 不做模型能力探测与价格表，不做连接健康检查的常驻任务。
- 不上 UI，不做连接表的加密存储（仍是明文文件，靠文件权限与 secret）。

## 6. 已知洞

- 判定是契约满足，换模型后的**语义**退化挡不住，仍靠 fixture 的 `must_contain` 与人工看 summary。
- 连接表写错（比如把 `deep` 指到弱模型）不会红，只会在回归里表现成漂移 —— 表本身没有版本，也没有 review 通道。
- 回归是单节点重放，跨节点的模型搭配（上游用什么、下游用什么才合适）测不到。

## 7. 落地

- 22–25 已按 §3.6 分四次合入：连接表与解析、字段与规则（含用 `{ removed: true }` 删继承字段）、fixture 溯源与 CI 切表、参考图与文档收口。
- `graphs/_reference/v3.yaml` 是混用连接的现成样例（`deep/deepseek-v4-pro` 与 `local/deepseek-v4-pro`），迁移逐条对账；本机回归需要表里同时有这两条（可指同一端点）。
- 托管 runner 上仍是降级告警：没装 `opencode`、也没有到内网的路由。要让回归真跑，先按 `docs/ci/README.md` 接自托管 runner 或公网端点。
