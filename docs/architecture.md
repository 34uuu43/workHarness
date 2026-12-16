# 架构

> 一句话：**节点是纯函数，父节点递一个上下文包，节点只干自己节点内的事。**
> 分层夹具：内核只管插件树，契约层定义"怎么跑"，图定义"跑什么"，执行器是进程边界。

## 1. 分层

```
L5 界面        board（图 + 节点状态）· TUI/Web/HTTP/ACP/CLI（本期只交付 Windows）
L4 扩展        plugins/ · skills/（manifest、目录哈希、独立 ctx、熔断、按节点注入；ADR-0011）
L3 自动化      triggers（cron/at/watch/webhook/event）· 持久队列 · 重试退避 · 并发与预算 · 终态通知
L2 图          graph DSL · 版本 · 迁移 · 输入边物化 · 深度降权 · 节点闸门 · 产物契约
L1 运行        node 状态机 · board（只追加事件）· 包冻结 · 摘要校验 · CAS 产物 · 恢复
L0 执行        executors/opencode-acp · opencode-cli · dsh-native（每节点一个新会话）
L-1 内核       Cordis（DI、生命周期、disposable、热重载）+ dsh 低层服务
```

依赖只能**向下**。L2 永远不知道 L0 是谁；L4 通过 manifest 声明自己需要哪些服务。

## 2. 执行模型：上下文包

**上下文只经包传递，不走对话，也不靠翻目录。** 节点看不见父、看不见祖先、看不见兄弟；父节点在 spawn 那一刻决定给什么。

### 2.1 节点 = 纯函数

```
data/
  cas/<sha256 前两位>/<sha256>   # 内容寻址：同一份字节全局只存一份
  runs/<runId>/
    board.jsonl                  # 只追加
    levels/<levelId>/inputs.jsonl # 本层共享输入的只读索引，只记 hash，不放字节
    nodes/<nodeId>/
      brief.md    # 运行时生成的契约简报：目标 / 格式 / 边界 / 预算，不含任何对话
      inbox/      # 父物化的输入，只读，只有这些
      out/        # 声明的产出，只有这些能上去
      work/       # cwd，草稿自由丢弃
      pack.json   # 输入清单 + 哈希，回放与审计依据
  queue/
    pending|claimed|running|done|dead/<id>/  # 目录所在层就是状态
      entry.json  # 不可变：图引用、触发源、去重键、入参的 CAS 哈希、跳过的 cron 槽数
      events.jsonl # 只追加并 fsync
      retry-at     # 自动重试的到点时刻，认领时删掉；人工 retry 不带它
    seen/<sha256>  # 去重索引，值是该键的条目 id，终态保留 7 天
    tmp/ inbox/    # 入队临时目录、watch 落点（`inbox/<graph>/`）
    notify.json    # 可选：IM 通知出口的 URL 与密钥，缺了就只发桌面
    token          # webhook 的 HMAC 密钥，首次启用时生成
```

触发源（cron / at / watch / webhook / event）只往队列里投条目，**不直接起 run**；执行只有 daemon 的认领循环一条路，跑的还是 `runGraph`。投递与执行分开，重复投递只会命中去重键。契约见 [ADR-0010](adr/0010-triggers-and-queue.md)。

节点看不到父目录，也不会知道兄弟存在过 —— 除非父节点把兄弟的产物塞进它的 `inbox`。

**没有链接，全是复制。** 链接省磁盘但会把"不可变"变回"可变"：hardlink 共享 inode，子节点一次 `>>` 就改掉 CAS 里的字节，另一个子节点跟着变。单包上限只有 256 KB，复制的代价远比这便宜。

去重仍在发生，但发生在 CAS 那一层：同一份字节只存一份。`levels/<levelId>/inputs.jsonl` 把"本层谁引用了同一份字节"记成一条，是索引不是存储，也不给子节点多一个可浏览的入口。

### 2.1.1 隔离靠什么拦（实测，见 `spikes/0001`）

"看不见兄弟"是目标，但工具权限这一层**只挡得住 read/write，挡不住 bash**。实测（`opencode-ai@1.18.31`）：

| 手段                                             | 拦得住吗                                                |
| ------------------------------------------------ | ------------------------------------------------------- |
| `external_directory: deny` + 目录不在 git 仓库内 | 拦得住 read/write，模型答"读不到"                       |
| 同上，但目录在 git 仓库内                        | **拦不住**，opencode 把项目根定成 git 根，`..` 算仓库内 |
| bash 写外部路径                                  | **一律拦不住**，`bash -c 'echo hi > ../x'` 随便写       |
| `additionalDirectories`                          | 不参与允许清单，`deny` 下仍读不到                       |

结论：**权限是提示层，不是沙箱。** 所以分三级兑现，文档按级承诺，代码按级实现：

- **I0 约定**：路径摆在那里，节点可以走 `..`。
- **I1 工具闸门**：`external_directory: ask` + 策略回调（落点在安装根内才 `once`，再往外 `reject`；安装根由 CLI 传 cwd，不靠路径推），并把节点目录放在非 git 路径下。挡住"无意的乱翻"，挡不住有意的 bash（bash 的 `execute` 一律放行）。
- **I2 沙箱**：job object 围栏 + 目录 ACL 写保护（`inbox` 只读、`out`/`work` 可写、`out` 收完产物即冻结），`cas/` 与 `nodes/` 两个父目录在 run 中封住（只封目录自身的增删位、不继承，免得堵住动态 spawn 建子目录；宿主写入走 `withWritableDir` 短窗口），bash 也改不坏别人的产物、也建不了假兄弟节点。写保护只在 run 进行中成立：run 一收尾就对整棵 `runs/<runId>` 做 `icacls /reset`、对 `cas/` 解封，好让归档可读可改、也才能再 resume。**注意 I2 不买读隔离**：读兄弟算越界、不算依赖，M1 不做视图。

`data/` 因此有一条硬约束：**不能落在 git 仓库里**，否则 I1 整条失效。M1 交付 I2，不是 I1。

### 2.2 七个强制机制

1. **契约必填**：`objective / format / boundaries` 缺失，`lint` 直接拒；`budget` 可省，省了用图的预算。
2. **输入包限额**：默认 ≤24 文件、≤256 KB，超限 `lint` 报错，逼父节点做取舍。
3. **返回必须蒸馏**：每个节点必须产出有字节上限（默认 8 KB）的 `summary.md`，上游只被摘要喂。读很多、回很少是机制，不是自觉。
4. **深度降权**：depth ≥2 起 `webfetch`/`websearch` 由 `deny` 接住（bash 里的 `curl` 仍能出网）；"禁 git push"与"按深度收紧可 spawn 数"还没接，现在只有全局深度上限 4。落地方式是按 depth 切 `mode`（`session/set_mode`），不靠模型自觉。
5. **输入缺失静态检测**：契约正文提到 `inbox/x` 但包里没有 → `lint` 告警（启发式，只告警）。
6. **`harness trace <runId> <node> --show pack`**：原样打印它当时看到的东西（`--show pack` 打印 `pack.json`，另有 brief 与日志）。节点日志落在 `nodes/<id>/acp.log`，board 只记状态事件，不存日志正文。
7. **重跑用冻结包**：复用旧 `pack.json` 保证可比；换输入 = 派生新 run。收尾时重算 inbox 哈希、被就地改过报 `artifact-mutated` 目前**还没接**。

预算里有两笔固定开销必须记：**每节点新会话约 20k 输入 token**（系统提示 + 工具定义，实测 18.8k–20.7k，与任务无关）；以及**每条会话的冷启动墙钟**。`budget.tokens` 不含开机费就是假的。

但 token 预算抓不住"开了多少会话"——一个节点跑 1 轮和跑 20 轮，开机费都是 20k。所以另设**会话条数配额**（全 run 200、并发 4）当钱的代理：token 管深度，条数管宽度。

### 2.3 两种共享

- **A 纯隔离（默认）**：兄弟各干各的，父节点负责汇总。同层被多个子节点引用的相同字节在 CAS 里只有一份；`levels/<levelId>/inputs.jsonl` 按层登记 hash/size/origin/by，**目前只写不读**（没有消费者）。
- **B 分层共享区（`share: level`）**：额外挂一层 `levels/<levelId>/share/` 可写共享区，供兄弟共同编辑同一份文件。冲突按 `artifact-conflict` 失败交人工，`concurrency.sharedLevel` 可强制该层串行。**尚未实现，最后做。**

### 2.4 节点定义

```yaml
id: research
version: 4
extends: research@3#9f2c1a4b7d8e
schemaVersion: 1

nodes:
  - id: web
    kind: agent
    executor: opencode-acp
    contract:
      objective: 收集近 7 天该主题的公开报道
      format: out/summary.md 为要点列表，每条带链接
      boundaries: [只读公开网页, 不引用付费墙内容]
      tools: [webfetch]
    inputs: [{ from: { kind: graph, name: topic } }]
    outputs: [{ path: summary.md, mediaType: text/markdown }]
    budget: { tokens: 60000, wallMs: 600000 }

  - id: docs
    kind: agent
    executor: opencode-acp
    contract:
      objective: 从本地文档目录抽出同主题材料
      format: out/summary.md
      boundaries: [只读 docs/]
    inputs: [{ from: { kind: graph, name: topic } }]
    outputs: [{ path: summary.md, mediaType: text/markdown }]

  - id: digest
    kind: join
    parent: web # 深度 +1，天然隔离
    needs: [web, docs]
    inputs:
      - { from: { kind: node, node: web, path: summary.md } }
      - { from: { kind: node, node: docs, path: summary.md } }
    contract:
      objective: 合成一份 300 字结论，标注冲突来源
      format: out/summary.md
      boundaries: [只依据 inbox]
    outputs: [{ path: summary.md, mediaType: text/markdown }]
    gate: { kind: human, summary: '确认素材范围' }

  - id: publish
    kind: tool
    needs: [digest]
    inputs: [{ from: { kind: node, node: digest, path: summary.md } }]
    contract: { objective: 发布, format: 无, boundaries: [只发 markdown] }
    outputs: [{ path: summary.md, mediaType: text/markdown }]
    tool: publish.report
```

### 2.5 运行期扩节点

手写 `nodes` 只能表达固定形状。需要"看内容再决定给谁/开几个/要不要重试"时，agent 节点调宿主提供的 `wh_spawn` 工具在跑的过程中建子节点，返回子节点的摘要（`await`）或 id（并行），结果用 `state` 字段区分 `spawned` / `succeeded` / `failed`。

- 运行期 id 形如 `web/verify-a-1`，手写 id 不带 `/`，两者不撞。
- 失败以返回值给出（不是异常），父节点自己决定再 spawn 一个修 —— 这就是重试环。
- 唯一 join 语义是"全等"，任一失败则 join 变 `blocked`。
- `await` 默认 `true`（当场拿摘要）；显式 `false` 才并行，且要自己再 spawn 一个 join。
- 硬闸分两类：**节点**（全 run 500、单父 8、深度 4）和**会话**（全 run 200、并发 4）。撞了返回错误码而不是崩。
- 节点很便宜（一个目录 + 一次复制），会话才是钱（每会话开机费约 20k token）。只有 `agent` 节点占会话配额；`tool`/`join` 在宿主进程内跑，零 token、不受并发限制。
- `join` 的语义是定死的：把 `inbox/` 里所有文件按名字排序，拼成 `## <文件名>\n\n<正文>` 一节节，前面加一行标题，整体落 `out/summary.md`。`tool` 节点在工具面上按 `tool:` 的全名（插件工具 `<plugin>.<tool>`、宿主工具 `wh_plugin`/`wh_skill`）精确派发，`args` 是 `{ inputs: [<inbox 里已物化的绝对路径>…] }`，工具返回文本就是 summary；带 `.` 又找不到记 `tool-not-found`（不可重试）。名字里没有 `.` 又不是注册表里的全名，就退回 `join` 那套拼接，并在 `acp.log` 说明——旧图里的 `tool: echo` 不会因为常开工具而崩。别的输出路径不会被生成，声明了就会在收产物时失败。摘要超过节点声明的 `maxBytes` 时按 UTF-8 边界截断、末尾留一行"已截断"——宿主没有模型可蒸馏，截断比报错有用。assert 闸门照查，取消只在启动前判（跑起来之后判不到中途）。
- 回放绑 spawn 日志（`node-requested` / `node-spawned`），入参哈希不一致即 `replay-diverged`。

细则见 ADR-0006。lint 对动态图的保护力下降，这是明码标价的代价。

### 2.6 调度器

`runs/src/schedule.ts`。**一个 run 只有一个推进循环**，不递归重入：能跑的一次全放出去，然后等状态变化（`#notify`）再算下一轮；没有活着的节点就收尾。死锁兜底：没有在飞的、也没有等人工批准的节点，可放行的一个都没有却还有 `pending`/`ready` 时（如 `needs` 成环或依赖不可达），把剩下的收 `blocked`（`needs-stalled`）按 failed 收尾，不再等一个不会来的通知。

- 放行只看 `needs` 全 `succeeded`；`spawnedBy` 不是依赖。
- 会话配额在**放行时**同步记账：池满就让 agent 留在 `pending`，不先占坑再排队。静态 `agent` 节点在 `start()` 时先按节点数记进同一个全 run 计数（与 spawn 共用），所以调小 `maxSessions` 后 spawn 直接回 `session-limit-reached`，静态节点一多也不会让配额形同虚设。
- 池宽取自图上的 `concurrency.maxConcurrentSessions`，`start()` 时夹到硬顶 16 再 `resize`；收窄不打断在跑的。
- 全 run 只有**一个** `SessionPool`，由 `SpawnController` 持有，调度器经 `runtime.controller.pool` 借用。静态节点与运行期 spawn 的子节点必须抢同一个池，两套池等于没有并发上限。
- 运行期 spawn 出来的子节点也挂进**同一个调度器**（`launchSpawned()`），走同一套放行/记账/收产物，不在 spawn 回调里另起一条执行链。
- 带 `human` 闸门的节点先落 `awaiting-approval` 并写 board，`approve()` 只把这一状态推回 `ready`。跑中求批准（执行器发 `needs-approval`）也是同一状态：会话自己停在那里等，人点慢一点、节点已经收尾了再点不报错，按已放行算。
- `cancel()` 一次到底：`pending`→`blocked`、`ready`/`awaiting-approval`→`cancelled`、`running` 收 abort，run 记 `cancelled`；每个终态同时同步给 `SpawnController`，等着的父节点不会永远挂在 await 上。
- 被取消可分为两种落点：执行前（含物化、上锁期间）判 `cancelled` 不启动；执行中由执行器以 `cancelled` 收尾。
- 预算撞墙（token、`wallMs` 或 `diskBytes`）记 `budget-exceeded`，与普通失败区分。磁盘不能等收尾才量（进程可能先把盘撑爆）：每个工具落地后量一次 `out/`+`work/`（同一节点 1 秒最多一次），超了立刻掐会话；收尾再量一次兜底。`inbox/` 由 `pack-overflow` 单管，`agent/` 是宿主铺的配置（node_modules 就几 MB）不计入。
- 执行器在 `done` 里带 `error` 时按原 `code` 记 `node-failed`（例如 job object 嵌套挂不上报 `executor-spawn-failed`），不再被收产物阶段的 `summary-missing` 盖掉。
- 工具调用被权限拒掉后模型常直接收尾（真机实测），执行器会在这一轮结束时重开进程、`session/load` 接回原会话补一句「换别的办法做完并写 summary」，只补一次。代价是一次拒绝多一轮 token，换拒掉一条命令不毁整个节点。
- run 收尾时对整棵 `runs/<runId>` 做一次 `resetTree`（`icacls /reset /t`）并对 `cas/` 解封，把 ACL 拆掉，否则临时目录删不干净——不是每节点一次。

### 2.7 改版：继承、迁移对账、冻结包回归

图会改，且必须改得可审、可验。`extends` 只继承差异（按字段深合并、删除要 `removed: true`），父版用编译后哈希钉住，每次 +1 必须配一份结构化迁移文件，与 `graph diff` 对账到"每条差异都被记过、理由非空"。合并完看不出全貌，所以 `graph show` 与合并同批存在。

改坏没改坏由真跑决定：fixture 录下当时那包输入，回归拿冻结包把节点重放一遍，再按产物契约（路径、上限、非空、多余文件）判。比对的是契约满足，不是文字相等。细则与不承诺见 ADR-0008。

## 3. 仓库结构

```
packages/
  contracts/     # ★ 纯类型：Executor / RunEvent / Node / ContextPack / NodeState / Gate / Skill
  kernel/        # Cordis 引导、profile 装配、服务注册、执行器注册表；triggers/daemon/notify 在 src/
  graph/         # DSL 校验、父链与深度、输入边物化、lint 规则、版本合并与迁移对账（ADR-0008）
  runs/          # node 状态机、board、pack 冻结、摘要校验、CAS、spawn 控制器、调度器
  queue/         # 持久队列：条目状态机、去重索引、退避重试、单实例锁（ADR-0010）
  sandbox/       # job object 围栏、NTFS 写保护 ACL、spawn 选项；无绑定时降级 taskkill/进程组
  extensions/    # 插件宿主与工具注册表、skill 注册表、目录哈希与 lock（ADR-0011）
  executors/
    opencode-acp/  # 已实现。每节点一个新 ACP 会话，cwd=work，权限档按 depth
    opencode-cli/  # 计划
    dsh-native/    # 计划（进程内；M5）
  board/         # 图与状态视图（计划）
graphs/          # 图定义：<id>/v<N>.yaml（发布后只读）+ fixtures 回放录制
```

运行时安装在 `<安装根>/data/plugins|skills/`（不进仓库），lock + 目录哈希校验见 [ADR-0011](adr/0011-plugins-and-skills.md)。

## 4. 不变量

1. **board 只追加**；节点状态是 board 的投影；回放/分叉是派生。
2. **图发布后只读**；只有 `graphs/` 承载图事实。
3. **dsh import 不出 kernel / dsh-native 两个包**。
4. **上下文只经 `inbox` 传递**，节点间不得注入 transcript。
5. **节点只能读 `inbox`、只能写 `work` 与 `out`**；`share` 是唯一例外，需显式声明。
6. **每个节点必须产出合格的 `summary.md`**，否则节点失败。
7. **产物按内容哈希寻址**；`pack.json` 记来源、节点、深度、清单哈希（执行器版本记在 board 的 `node-running`，不进 pack）。
8. **预算硬上限**：`wallMs` 由调度器定时 `cancel` 硬收；token 在 `usage` 事件到达时判（一轮结束才拿到数，只能事后判死、掐不了中途）；`diskBytes` 目前只在 lint 校验，运行期还没量。
9. **深度降权**：越深权限越窄，深度上限 4。
10. skill/plugin 安装必须来源可溯（lock + 目录哈希；npm 按 integrity），禁 `latest`；权限是声明式审计，不是围栏。
11. **图只升版、不静默改**：更低版本被下一版的 `extends` 内容哈希钉住，改父版必须重钉（`--repin`）或再升一版；每升一版配一份与 diff 对账得上的迁移文件。

## 5. 执行器契约

```ts
interface Executor {
  readonly kind: string // 已实现的只有 'opencode-acp'；图里的 executor 字段必须对上注册名
  capabilities(): readonly Capability[]
  /** 每次调用 = 一个新会话；paths.work/out 可写，paths.inbox 只读。 */
  run(req: RunRequest, ctx: RunCtx): AsyncIterable<RunEvent>
  cancel(handle: ExecHandle): Promise<void>
}
```

`RunRequest` 里除了路径和预算，还带 `contract`（会写进 `brief.md`）、`pack`（已冻结的清单）、`depth`、可选 `model`/`resumeToken`、`env`。`RunCtx` 只有 `signal`、`log`、`spawn` 三样——执行器**没有** board 通道，要记 board 由调用方在事件流上做。

`RunEvent` 只有七种：`text` / `tool-call` / `tool-result` / `artifact` / `usage` / `needs-approval` / `done`。适配器把上游方言压平，**上游结构不得越过 `RunEvent`**；执行器不得跨节点复用会话。

## 6. 安全

- 供应链：`--frozen-lockfile`、osv 扫描、skill/plugin 目录哈希 + lock、禁 `latest`；**不做签名**，registry 被投毒挡不住。
- 插件拿独立子 ctx 与独立 label，副作用挂 fiber，`dispose` 一次收；10 分钟 3 次故障熔断，卸载有残留就报 `residue`。
- 审计：pack 哈希（`pack.json`）与执行器名（board `node-running`）已在；`run-start` 记插件集/skill 集哈希（`pluginSetSha` / `skillSetSha`）、`node-running` 记本节点工具面（ADR-0011 §3.10）；预算用量仍只在调度器内存里。
- 自装工具 `wh_plugin` / `wh_skill` 白名单之外常开：任何 agent 节点都能装代码、卸扩展；权限仍是声明，不为它们单独设闸。
- 密钥走 keychain/环境注入，不落 board；board 文本正则脱敏。
- 节点只能碰到被授权的 `inbox`、自己的 `work`/`out`；I2 之后 `inbox` 与别人的 `out` 写不进，`cas/`、`nodes/` 也塞不进东西。**读**仍不设防：bash 能读兄弟、能出网，这是已知洞。

## 7. 分发（详见 ADR-0002）

- 目录式应用：`app/`（只读：运行时 + 依赖 + opencode 二进制）+ `data/`（可写：plugins、skills、runs）。
- 自带 Node 22 运行时；启动按 `platform/arch` 校验能力表，不支持直接报错。
- **本期只出 `win32-x64`**：NSIS 安装器 + zip。linux-x64 / linux-arm64 / win32-arm64 暂缓 —— 只放行 `cli` 面（只读 / 离线命令照常），起执行面的命令（`run` / `resume` / `daemon` / `regression`）报错说明暂缓（ADR-0002 §4/§6）。
- 升级只替换 `app/`；`data/` 是用户信任边界，插件校验在此落地。

## 8. 已知弱项

- **父节点写契约与挑输入是主要人工成本**：写不好就是节点"什么都不知道"，需要 lint 与 trace 兜着。
- 返回强制蒸馏可能丢细节，需要细节时由父节点再开取数节点，节点数会涨。
- `share: level` 会重新引入兄弟间并发写与污染，只在必要时开。
- 大图（>500 节点）需要并发上限、按层聚合的 board、work 目录回收；首版超 500 拒跑、超 100 警告。
- 会话是按条数配额的（`MAX_SESSIONS_PER_RUN=200`），不按 token 预扣，所以一个节点跑飞只会撞并发和墙钟，不会逐 token 掐。
- Windows 上 `inbox` 已用 NTFS ACL 写成只读（`DENY(WD,AD,DC)`），但读隔离、出网仍无拦截；真要硬隔离还得上 WSL2/容器（WSL2 是 linux 平台，本期同属暂缓，恢复平台后才谈得上）。
- 非 Windows 平台没有产物也没有真机验证（linux 侧沙箱全是设计，ADR-0007 §4）。
- 首版单机，无分布式；无图可视化编辑（YAML 为真源）。
- 插件进程内装载，等于本机权限：`permissions` 只是声明式审计，绕过去没人拦。热加载靠 `fs.watch`，网络盘/容器挂载可能不触发。
