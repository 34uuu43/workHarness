# ADR-0006 图的形状：运行期扩节点（dynamic spawn）

- 状态：**已采纳**（2026-12-09 批准）
- 日期：2026-12-09
- 取代：ADR-0004 后果段"图的形状是静态"那句
- 依据：`docs/spikes/0001`（`mcpServers` 回调宿主已实测可用）

## 1. 问题

静态图里 `nodes`/`needs` 全是手写常量，最贵的一句设计话"父节点在 spawn 那一刻决定给什么"没有承担者——决定的人是写图的你。于是三件事做不到：

- **取舍**：三条材料挑一条，静态只能全塞进去让子节点自己挑。
- **重试环**：失败后带错误去修，静态只能整图重跑。
- **不定宽 fan-out**：列表里今天 5 条明天 40 条，静态没法表达"按长度开 N 个"。

实测已经确认：`session/new` 能挂宿主自建 stdio MCP，模型会真的调它。所以动态不是能不能做，是语义怎么钉。

## 2. 决策

图在运行期可扩。**但树仍是有界的树，不是任意图。**

### 2.1 唯一扩口：`wh_spawn`

宿主通过 MCP 给每个 agent 节点一个工具：

```jsonc
// wh_spawn 入参
{
  "name": "verify-doc-a", // 唯一用来说明用途，参与 id
  "kind": "agent", // agent | tool
  "contract": { "objective": "...", "format": "...", "boundaries": ["..."], "tools": [] },
  "inputs": [{ "from": { "kind": "node", "node": "docs", "path": "summary.md" }, "as": "doc.md" }],
  "needs": ["web"], // 可选，只许写已存在的 nodeId
  "await": true, // 默认 true；false 才并行（map 用）
  "outputs": [{ "path": "summary.md", "mediaType": "text/markdown" }],
  "budget": { "tokens": 20000 },
}
```

**`await` 默认 `true`**：父节点当场拿到子摘要，最符合"父节点取舍"。要 fan-out 就显式写 `await: false`，再自己 spawn 一个 join 等着。默认串行是刻意的——默认并行会让父节点在手里什么都没有时继续跑，跟"取舍"背道而驰。

返回：

```jsonc
// await: false
{ "state": "spawned", "nodeId": "web/verify-doc-a-1" }
// await: true（终态才返回）
{ "state": "succeeded", "nodeId": "web/verify-doc-a-1", "summary": "……摘要≤8 KB……" }
// 失败同样返回，不抛给模型
{ "state": "failed", "nodeId": "web/verify-doc-a-1", "code": "output-missing", "message": "缺 summary.md" }
// 被闸挡下：没有 nodeId
{ "state": "rejected", "code": "session-limit-reached", "message": "……" }
```

失败返回而不是抛错，是为了让"带错误再 spawn 一个 fix"成为普通写法——这就是重试环，不需要 `retry` 语法。

### 2.2 id 规则

|            | 形态                   | 例                   |
| ---------- | ---------------------- | -------------------- |
| 手写节点   | slug，**不带 `/`**     | `web`、`digest`      |
| 运行期节点 | `<spawner>/<slug>-<n>` | `web/verify-doc-a-1` |

`n` 是 spawner 内的自增序号，不复用已终态的号。静态 id 不许含 `/`，运行期 id 必含 `/`，两者永不撞；`isNodeId` 按段校验，每段仍是 slug。

命名的一个副作用要记住：`web/verify-a-1` 的目录落在 `nodes/web/verify-a-1/`，即 spawner 目录**里面**。所以 `nodes/web/` 既是 `web` 自己的目录、又是它子节点的父目录；**判断一个目录是不是节点目录看有没有 `pack.json`，别看有没有子目录**。

### 2.3 依赖与等待

- `needs` 元素还是 nodeId 字面量，可以是运行期拿到的字符串 —— **不引入表达式引擎**。
- 要"等一批"，就由父节点再 spawn 一个 `kind: 'join'` 节点，`needs` 列出那批 id。
- join 语义只有一个：**全等**。任一 need 失败 → join 变 `blocked`（`onNeedsFailure: continue` 放行尚未实现，现在只能人工重放）。
- 不做"等任意"（race）。要 race 就开两个 join。

### 2.4 防爆

节点便宜、会话贵，所以**节点数和会话数是两个独立旋钮**，别混成一个。

| 闸            | 值                                    | 撞到会怎样                                               |
| ------------- | ------------------------------------- | -------------------------------------------------------- |
| 全 run 节点数 | `MAX_NODES=500`（>100 仅警告）        | 运行期计数，超了 spawn 返回 `node-limit-reached`         |
| 单父节点子数  | `MAX_CHILDREN=8`                      | spawn 返回 `children-limit-reached`                      |
| 深度          | `MAX_DEPTH=4`                         | spawn 返回 `depth-limit-reached`                         |
| 全 run 会话数 | `MAX_SESSIONS_PER_RUN=200`            | 只有 `agent` 计；超了 spawn 返回 `session-limit-reached` |
| 会话并发      | `concurrency.maxConcurrentSessions=4` | 排队，不拒绝；硬顶 16                                    |

三条原则：

- **只有 `agent` 占会话配额**。`tool`/`join` 都在宿主进程内跑，零 token、不占并发；它们不做工具分发，只是把 `inbox/` 排序拼成 `out/summary.md`（`join` 前面写"汇总 n 份输入"，`tool` 写工具名），超过节点声明的 `maxBytes` 就按 UTF-8 边界截断并注明，assert 闸门照查。
- 并发上限只有一个池：静态节点与 spawn 出来的子节点抢同一个 `SessionPool`（调度器从 `runtime.controller.pool` 借，不另建），否则两套池各算各的等于没上限。
- 上限撞到是**返回值**，不是异常：父节点看到 `node-limit-reached` / `session-limit-reached` 还能自己收尾写 summary。
- 并发给 4 的依据是实测：本机 vLLM 上 3 题并发每轮 19.4s、单跑约 5s，几乎线性劣化。它买的是"不被一个慢节点卡死"，不是吞吐；换远端 API 才值得开到 16。

### 2.5 回放

动态图的回放不能只靠冻结包，必须靠 spawn 日志：

- 每次 spawn 先写 `node-requested`（含入参哈希与 spawner），建成后写 `node-spawned`（含最终 id）。
- 重放时按 `node-requested` 序列逐个对账：入参哈希不一致 → `replay-diverged`，本节点立刻 abort、收尾记 `node-failed`，run `failed`，不让它凑合往下跑。
- `resume` 追加在**原 run** 上（同一个 `runId`、同一份 board），不另开新 run，否则台账对不上。
- 回放目前仍会**真的 spawn 并真的跑**：只对账、不跳过；"从记录复用子图、不再请求"还没做。也正因为请求是模型现写的，契约正文改一个字哈希就变——回放一份 `agent` 图的实际前提是模型复述出同一份请求，对不上就停是设计意图，不是 bug。

### 2.6 lint 降级（诚实版）

| 项               | 静态图                 | 有动态的图                   |
| ---------------- | ---------------------- | ---------------------------- |
| 契约四段         | 拒                     | 拒（spawn 时也再验一次）     |
| 包大小           | 拒                     | 拒（spawn 时）               |
| 缺输入           | 拒                     | 只能验字面量 id              |
| `needs` 指向存在 | 拒                     | 字面量拒；运行期 id 只验形状 |
| 节点总数         | 拒（>500）             | 警告，不给硬结论             |
| 会话配额         | 按 static agent 数预警 | 只能运行期计数               |
| 深度             | 拒                     | 只验静态链                   |

### 2.7 契约与代码改动

- `NodeId` 允许 `a/b-1` 形态；新增 `isNodeId`，静态 id 仍用 `isSlug`。
- `Node.spawnedBy?: NodeId`：直系父节点；运行期节点必填，手写节点等同 `parent`，根节点为空。
- `SpawnRequest.kind: 'agent' | 'tool' | 'join'`；只有 `agent` 占会话配额。
- `RunRequest` 增 `spawnedBy?`；`RunCtx` 增 `spawn(req): Promise<SpawnResult>`。
- board 事件增 `node-requested` / `node-spawned`。
- `MAX_NODES` 从 50 放到 500（>100 只 warn）；新增 `MAX_SESSIONS_PER_RUN=200`、`MAX_CONCURRENT_SESSIONS=16`、`DEFAULT_CONCURRENT_SESSIONS=4`。静态部分仍由 `compile` 在 >500 时直接拒（静态就超了没得救），运行期新增的由 `SpawnController` 按同一额度计数。
- `concurrency.maxConcurrentNodes` **改名** `concurrency.maxConcurrentSessions`（旧名会让人以为节点稀缺）。

## 3. 后果

- 正面：真能取舍、能重试、能 map-reduce；父子之间是一次真正的函数调用，摘要当场返回。
- 负面 / 需接受：
  - 调度器形态变复杂：边跑边扩，全图计划不可预计算。
  - lint 的保护力下降，更多错误只能在跑的时候发现（靠 spawn 时即时校验补）。
  - 回放要与 spawn 日志强绑定，日志损坏即不可回放。
  - 一个乱 spawn 的父节点能耗掉整个 run 的会话配额（有 `MAX_SESSIONS_PER_RUN`、`MAX_CHILDREN`、`MAX_NODES` 三层兜，但仍然是风险）。
  - 节点 id 不再是 yaml 里能一眼看全的东西，`trace` 必须能按 spawner 归组。

## 4. 复核触发条件

出现"父节点 spawn 了自己"导致深度失控；或 spawn 日志与 board 的其他事件对不上账。
