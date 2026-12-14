# ADR-0008 图版本、迁移与回放回归

- 状态：**已采纳**（2026-12-10 批准）
- 日期：2026-12-10
- 前置：ADR-0004、ADR-0006
- 里程碑：M2

## 1. 问题

M1 的图是"改了就直接改"：`graphs/<id>/v1.yaml` 是唯一真源，`extends` 只是类型里的一个可选串，**没有任何代码读它**；`needs`、契约、产物字段改了，只能靠人再跑一遍看有没有事。

后果是三样：

1. **改版不可审**：diff 靠眼睛逐行看 YAML，节点级/作用域级影响（父链、深度、输入边）混在一堆文本噪音里。
2. **改版不可验**：没有"用旧输入的冻结包重跑新版本"的通道，只能换真输入重跑整图，比的就是另一件事。
3. **改版不可追**：没有"这版为什么改"的结构化记录，半年后只能翻 commit message 猜。

## 2. 方案取舍

- **A. 只加 lint 规则**（现在的路子加强）：能挡住形状错误，挡不住语义退化，因为 lint 不跑模型。
- **B. 图整份快照 + 全量重跑**：简单，但每次改一个字就复制整份图，review 里全是未改动的行；重跑整图成本高，失败点也不指向改动。
- **C. 继承 + 机器校验的迁移记录 + 冻结包单节点回归**（采纳）：改版只写差异，差异被 diff 引擎逐条对账，回归只重放受影响的节点且输入逐字节不变。

C 的代价是"看一份 v2 看不出全貌"，所以 `graph show`（打印编译结果 + 每字段来源）不是附属品，是**硬配套**，和 `extends` 同批落地。

落地顺序见 `docs/build-parts.md` 的 12–20（一次只合一件）。

## 3. 决策

### 3.1 版本寻址

- 引用形如 `<id>`、`<id>@<N>`、文件路径。不给版本取该图最高版，并在输出里明写解析到了哪一版，不静默。
- `version` 必须 ≥1 的整数；带 `extends` 时必须是父版 +1（不接受跳号、不接受同号分支）。
- `graphs/<id>/` 里的 `v<N>.yaml` 与图 `id` 必须一致；同目录 `v<N>` 重复即错。
- 最高版可改；更低版本发布后冻结，靠 §3.2 的 pin 反查。

### 3.2 父版按内容钉住

`extends: <id>@<N>#<sha>`，`sha` 取父版**编译后规范化 JSON**（键序固定、去掉溯源）的 sha256 前 12 位。

- 父版被改而子版没重新钉 → `extends-pin-drift`（error），hint 给出两个出口：`graph next --repin`，或再升一版。
- pin 与 `@<N>` 的 id/版本一起校验，指着别的图或别的版本都算错。
- 链必须线形、无环；链长上限 8（与节点深度上限 4 分开计）。
- `graph next <id>` 一次写全：`v<N+1>.yaml` 骨架（`extends` 带 pin）、`v<N+1>.migration.yaml` 存根；`--repin` 只重算最后一条 pin。

### 3.3 合并语义（必须窄）

深合并只发生在"映射"这一层，没有隐式拼接：

| 对象                 | 语义                                                       |
| -------------------- | ---------------------------------------------------------- |
| 图头字段             | 子版缺省继承；给了就整体替换该字段                         |
| `nodes`              | 按 `id` 合并：同 id 覆盖，新 id 追加，顺序 = 父版序 + 新序 |
| 节点内映射字段       | 按 key 深合并（`contract` 就是映射，逐字段独立）           |
| 数组（`outputs` 等） | **整体替换**，不拼接、不按下标合并                         |
| 节点删除             | `nodes: [{ id: docs, removed: true }]`，该节点免契约       |
| 字段删除             | `field: { removed: true }`，只认这一个键，别的键算形状错   |

- `removed: true` 只能出现在 `extends` 存在时；为真时只校验 `id`。删父版没有的节点或字段会报 `removed-unknown`，删不掉的 `removed` 不会留在编译产物里。
- 合并后把**全部** lint 规则在合成图上重跑（`needs` 指向被删父节点、深度、环、包大小都会重算），findings 的 `file:line:column` 指回**原文件原位置**：合并要带溯源表，不能只留合成文档的位置。
- `kind` 允许改，但迁移条目的 `kind` 字段要写 `kind-change`，让审阅者看见。
- 编译产物丢掉 `removed` 节点与 `removed` 字段；`extends` 原样保留（审计用）。

### 3.4 迁移文件

`graphs/<id>/v<N>.migration.yaml`，`N > 1` 必填：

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

`path` 一律用**规范化路径**（`graph diff --json` 输出的同一套，节点写 `nodes[3]` 下标、字段写 `nodes[3].contract.format`）。

规则域 `migration`，与 `graph diff` 共用同一个 diff 引擎（两边不可能各说各话）：

- 文件必须存在；`from` = `version - 1`，`to` = `version`；`changes` 非空。
- diff 出的每个路径必须被覆盖一次且仅一次：漏了 `migration-uncovered`，多写了没改的 `migration-extra`，重复覆盖 `migration-duplicate`。
- `kind` 必须与 diff 分类一致（`migration-kind-mismatch`）。
- `reason` 非空（`migration-no-reason`）。
- 节点增删必须各自成条，不能拿字段条目代替。删除写 `nodes[<下标>]`，新增写 `nodes[<下标>].id`，同一位置又删又加（改名）也不会撞路径。
- `version` 与 `extends` 每版必变，不必单独成条（对账时先滤掉）。

`kind` 取值即 diff 分类：`node-add` `node-remove` `prompt` `output` `input` `edge` `budget` `gate` `retry` `executor` `kind-change` `text` `trigger` `concurrency` `graph-budget` `graph-input` `meta`。

### 3.5 diff 分层

`harness graph diff <a> <b>` 固定三层输出，`--json` 给机器：

1. **图级**：`trigger` `concurrency` `budget` `onFailure` `inputs` `title` `description`。
2. **节点级**：增、删。
3. **节点内**：契约（→ `prompt`）、输入边（→ `input`/`edge`）、产物（→ `output`）、预算/闸门/重试/执行器/种类。

同版 diff 为空，退出码 0；有差异退出码 1（给 CI 和 shell 用）。

### 3.6 回归：fixture + 冻结包

- **录制**：`harness fixtures record <runId> --node <id>` 从真跑的 run 里把 `pack.json`、`inbox/` 字节、产物清单（path/mediaType/bytes/sha256）、summary 原文拷进 `graphs/<id>/fixtures/<node>/`（节点 id 里的 `/` 写 `__`）。同目录 `fixture.yaml` 记 `from`（run/节点/版本）、输入边、产物清单、可选 `must_contain`。只录静态节点；单节点沿用 256 KB / 24 文件上限。
- 产物清单只作记录与人工对照，**不参与判定** —— 回归跑的是新契约，拿旧清单比就会把"故意改了 maxBytes"也算成错。
- **确定性检查**：`harness fixtures check` 只做不需要模型的活 —— 字节哈希与 `pack.json` 对账、fixture 节点是否还在目标版、fixture 记的输入边与目标版是否一致（不一致即 `fixture-stale`，因为输入变了就该重录；契约变化**不**算 stale，那正是回归要测的）。
- **执行**：`harness regression <id>@<N>` 一个 run、每个 fixture 一个节点、`SchedulerOptions.frozen` 把冻结包塞进 `materialize`，收产物复用 `commitOutputs`，所以缺产物、超 `maxBytes`、缺 summary、多出文件与运行期同一套判定。
- **比对的是契约满足，不是文字相等**：路径齐不齐、字节上限、summary 非空、多余文件、节点终态、token 用量；只有 fixture 显式写了 `must_contain` 才查关键词。文字退化会漏，写在已知洞。
- 报告逐节点给 verdict（`pass` / `drift` / `fail`）与原因，`--json` 给机器；任一非 `pass` 退出码 1。`--jobs <n>` 定回归自己的池宽，默认 2。
- 无 fixture 的节点、被 fixture 指着但已删除的节点，分别报 `fixture-missing`（warn）、`fixture-orphan`（warn）；inbox 字节缺失或与登记表不符的 fixture 报 `fixture-bad`（warn）并跳过该节点，不拖累其它节点。这些都只进 `notes`，不改 verdict；`--require-all` 把缺 fixture 抬成失败。
- 人工闸门在回归里自动放行，否则无人值守会挂住；闸门节点照样按契约判定。
- 回归每次都是**新 run**，board/`trace` 照常可查，不另设存储。

### 3.7 CI 接线

真模型回归**进 CI 拦合入**，但按改动面收敛：

- 放在 `verify` 里（`verify (ubuntu-latest)` 是既有 required check，不加规则集也能拦住），只在 ubuntu 测试腿跑（它不是产物平台，见 ADR-0002）。
- `scripts/graph-regression.mjs` 先算 `BASE_SHA...HEAD` 改到的图，逐张跑 `fixtures check` + `regression --require-all`；没改图就跳过。checkout 用 `fetch-depth: 0`，否则 diff 不出历史。
- 确定性部分（lint、diff、迁移对账、fixture 哈希）永远跑，不依赖 secret。
- `scripts/graph-gate-check.mjs` 把 `graphs/` 复制到临时目录，塞一个未知字段、再删一条迁移条目，断言 lint 非零退出 —— 让"CI 拦得住"是被证明的，不是承诺。
- 真模型步骤只在前置齐了才跑：`WH_PROVIDER_JSON` 与 `WH_MODEL` 都在、`opencode` 执行器在、provider 的 `/models` 8 秒内可达（`scripts/graph-regression.mjs` 实测，不是推断）。任何一条不满足就只跑确定性部分并 `::warning::`，不红 —— 环境问题不能算成代码问题。
- 进程起不来（`ENOENT`，没装执行器）在 `Rpc` 里由 `error` 监听接住，落成 `rpc-spawn` 拒绝；不补监听就是 unhandled 事件，整个 CLI 崩栈（这一版修掉）。

**2026-12-10 决定：先接线、前置不齐就降级告警**，不在这一步等 runner。真机验收在本机跑（`reference@1` 真跑录 fixture → `reference@2` 回归全绿），CI 上的真模型回归等环境齐了自然生效 —— 不把"CI 会真跑"写成既成事实。

实测同日 PR 上的表现：`WH_PROVIDER_JSON` 与 `WH_MODEL` **都已配好**，但 `ubuntu-latest` 没装 `opencode`，回归直接崩在 `spawn opencode ENOENT`；provider 也不可达。所以降级判据不能只看 secret，必须实测执行器与可达性 —— 三条前置就是照这次失败加的。落地后这条 PR 的 `verify (ubuntu-latest)` 从崩栈变成两条 `::warning::` + 确定性部分全绿。

已知前提：**runner 必须连得到 provider**。provider 是自建实例，跑在私有网段（RFC1918），托管 runner 没有到内网的路由。**具体地址不进仓库**，只活在 secret 里。

实测（2026-12-10，`ubuntu-latest`，`workflow_dispatch` 跑 `.github/workflows/probe-net.yml`）：`tcp 不通`、`curl: (28) Connection timed out after 8002 milliseconds`、`http=000`。同一地址从本机 LAN 侧 `curl` 是 `http=200` —— 所以"本机能连通"证明不了 CI 能连通。

三条路，按推荐序：

1. **自托管 runner（推荐）**：在内网一台机（本机即可）装 `actions-runner`，回归 job `runs-on: self-hosted`。既通内网，又不用把 provider 暴露到公网；代价是那台机要开着，且公开仓库的 fork PR 需人工放行才跑。
2. **公网隧道**：`cloudflared tunnel --url http://<内网地址>:<端口>` 之类换个临时域名，把域名写进 secret。快，但隧道重启就换域名，要跟着改 secret，且等于把内网模型开到公网（记得加 key）。
3. **换公网端点**：另配一个公网可达的 provider，key 进 secret。

`WH_PROVIDER_JSON` 是 secret（provider JSON 原文，含 key 与 `baseURL`），`WH_MODEL` 是变量。**形状只有一种**：与 `harness run --provider` 同一份 provider JSON（opencode 的 provider 块，模板见 `docs/ci/provider.example.json`），本地与 CI 用同一份，地址只活在 secret 里、不进仓库。

上线前先用探针确认，别靠推断：`gh workflow run probe-net.yml` —— 它读同一份 secret 真发一次 `/chat/completions`，验的是链路而不是 IP。

## 4. 非目标

- 不做条件边、循环、子图组合；`extends` 是**单图线形继承**，不是组合。
- 不做自动回滚、"上一版照旧跑"的双版并存。
- 不比对文字相等，不做语义评分。
- 迁移文件的**说得对不对**仍靠人审；机器只保证"每条 diff 都被记过、理由非空、类型对得上"。
- `schemaVersion` 本里程碑不动，仍是 1；只把 v1 表化并留出升版钩子（`MIGRATIONS` 注册表，无迁移器就 `bad-schema`）。
- 不改 `data/graphs` 里用户拷贝可编辑这一事实：用户手改被 pin 判漂移是预期行为。

## 5. 后果

- 正面：改版只写差异且被逐条对账；退化在合并前就被真跑挡住；版本链可审、可回放。
- 负面 / 需接受：
  - **一份 v2 读不出全貌**，必须 `graph show`；省下的重抄换成一层间接。
  - fixture 占仓库体积（单节点 ≤256 KB，按图设总量 warn），且会随契约漂移过时。
  - 真模型回归慢且烧 token（每节点一次会话，约 20k 起步），CI 里只能按改动面跑。
  - pin 让"改父版"变重：要么 `--repin` 并承担子版漂移，要么再升一版。
  - 契约满足 ≠ 质量没退化，这条洞一直开着。

## 6. 复核触发条件

- 迁移条目经常 `kind: prompt` 且 `reason` 糊成一句"优化" —— 说明格式挡不住敷衍，考虑把 reason 抬成必填模板（改了什么 / 依据什么 / 预期什么变化）。
- 单图 fixture 总量稳定超 4 MB，或回归单次超 10 分钟：改成分片录制、只跑被 diff 打到的节点。
- 出现"两版需要并跑"的实际需求：那才考虑子图组合与双版并存。
