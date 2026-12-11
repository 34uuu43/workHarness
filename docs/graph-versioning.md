# 图升级手册

图的每一版都冻结：已被引用的版本不原地改，要改就升版、留迁移文件、跑回归。规则本身在 [ADR-0008](adr/0008-graph-versioning.md)，这里是照着做的顺序。

## 什么时候要升版

要升：

- 改契约（`objective` / `format` / `boundaries` / `tools`）、输入边、产物声明（路径、`maxBytes`、`required`）、`gate`、`retry`、`budget`、`model`、`concurrency`、`trigger`、`onFailure`、图入参、节点增删。
- 换了节点依赖关系（`needs` / `parent`）——旧版在跑的人不该被你的改动带偏。

不用升：

- 只改 `description` / `title` 之外的注释、调整文件里的字段顺序。
- 修错别字且不改变语义的 `boundaries` 文案 —— 严格说也是契约，拿不准就升，成本很低。

## 步骤

```bash
harness graph next alpha                               # 生成 v2 骨架 + 迁移存根，pin 住本篇
# 编 v2.yaml：只写跟 v1 不一样的地方；父版内容由 extends 带过来
harness graph diff alpha@1 alpha@2                   # 打印每一处差异，路径直接抄进迁移文件
# 逐条把差异写进 v2.migration.yaml，每条带 reason；删掉的写 removed: true
harness graph lint graphs                            # 迁移缺一条、kind 对不上都会红
```

要点：

- **只写差异**。`extends` 按 key 深合并，数组整体替换，`nodes` 按 id 合并；父版不改。
- **迁移文件是对账账本**，不是 changelog。`graph diff` 给出几条，就写几条，路径用它的原样输出；`version` 与 `extends` 每版必变，不必单独成条。
- 删节点写 `nodes[<下标>]`、加节点写 `nodes[<下标>].id`，同一位置改名两条都写。
- 删父版字段写 `removed: true`，不能只写"改了"。
- 合并后全规则重跑，findings 会指回来源文件与行号；漏字段退到最近锚点，按提示回原处补。
- 改模型（`node.model` / `graph.defaultModel`）同样要升版：`graph diff` 给 `model` kind，迁移逐条写理由。`graphs/_reference/v3.*` 就是现成样例 —— 两个节点各用一条连接名、默认模型也换成真名，四条迁移与 diff 一一对上。

## 录 fixture

回归要旧输入，先录下来。fixture 只在 `graphs/<id>/fixtures/<节点>/`，从真跑里拷，不手写：

```bash
harness run alpha@1 --input topic=./topic.txt --yes
harness fixtures record <runId> --node web --must-contain http
harness fixtures check alpha@1
```

- 只收静态节点；运行期 spawn 出来的 id 每次都变，录了也对不上。
- `--must-contain` 钉住 summary 里必须还在的词，是防文字退化的唯一抓手。
- 单节点沿用 256 KB / 24 文件上限；已有 fixture 要 `--force`。
- 录自**旧版**、拿去测**新版**；输入边变了 `fixtures check` 会报 `fixture-stale`，那就重录。
- `fixture.yaml` 的 `from.model` 记下录制时的模型只作溯源。回归按**当前**绑定跑，对不上只打 `fixture-model-drift` 提示，不拦。

## 跑回归

```bash
harness regression alpha@2 --require-all
```

每个 fixture 一个新 run、一个节点，判的是 v2 契约能不能在旧输入上满足：声称的产物在不在、有没有多写、缺 `summary.md`、超 `maxBytes`、token 超预算；fixture 钉了关键词再查关键词。逐节点 `pass` / `drift` / `fail`，非 `pass` 退出码 1。

- 旧产物清单只作记录、不参与判定 —— v2 删掉的旧产物不会算错。
- 缺 fixture、指向已删节点的 fixture、字节坏掉跳过的，都只进提示；`--require-all` 把缺 fixture 抬成失败，合并前该用。
- 模型换了也照跑当前绑定，只在 fixture 的录制模型对不上时提一句 `fixture-model-drift`。
- 跑完看 `harness board <runId>`，summary 原文在 `out/`。

## CI 会做什么

`verify (ubuntu-latest)` 里有两步：

- `scripts/graph-gate-check.mjs` 每次都跑：复制 `graphs/`，塞未知字段、删一条迁移条目、写坏模型名，断言 `graph lint` 三次都红 —— 证明护栏没被写松。
- `scripts/graph-regression.mjs` 按 `BASE_SHA...HEAD` 找出改到的图，逐张 `fixtures check` + `regression --require-all`；没改图就跳过。改图的 PR 保底跑确定性校验。

真模型部分要三道前置齐了才跑：`WH_CONNECTIONS_JSON`（整张连接表，含 key）、`opencode` 执行器在 `PATH` 上、表里第一个端点的 `/models` 8 秒内可达。缺一条就只跑确定性部分并 `::warning::`，不红 —— 托管 runner 连不到内网、也没装执行器，环境问题不该算成代码问题。所以**现在 PR 上的回归会降级**，看告警里写的缺哪一条；等 `self-hosted` runner（连内网、装好了 opencode）落地，三条自然满足，不必改脚本。

## 已知洞

- 契约满足不等于质量没退化。文字退化只靠 fixture 的 `must_contain` 与人工看 summary。
- 回归一次只测有 fixture 的节点；没 fixture 的节点靠 `--require-all` 拦住，拦的是"没测"，不是"没坏"。
- 迁移文件证明的是"改动都被认领过"，不证明新契约合理。
