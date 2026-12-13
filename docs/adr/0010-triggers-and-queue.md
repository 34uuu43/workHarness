# ADR-0010 触发源与持久队列（无人值守）

- 状态：**已采纳**（2026-12-11 批准：闸门自动放行、重启不续跑、只在 Windows 浸泡）
- 日期：2026-12-11
- 前置：ADR-0004、ADR-0005、ADR-0008、ADR-0009
- 里程碑：M3

## 1. 问题

现在只有 `harness run` 一种起法：人坐在终端前，闸门等人回话，进程退出就什么都没有。`trigger` 字段在 DSL 里能写、lint 会查形状，但**没有任何东西会去触发它** —— 写了 cron 也不会跑。要无人值守，缺的不是定时器本身，是定时器周围那一圈：

1. **触发会重叠**：同一张图两次 cron 撞上、webhook 重放、watch 在保存文件时连发三次，直接起 run 就会互相打架。
2. **失败没人管**：临时错误该退避重试，重试耗尽该进死信；现在的失败只停在 `board` 里等下次有人看。
3. **进程会死**：daemon 崩了或手工 kill 之后，队列里"正在跑"的条目不能永远占着位置，留下的 staging 与子进程也得清掉。
4. **跑飞没有总闸**：节点级 `budget` 管一次会话，没人管"这一次触发整体跑了四十分钟还没完"。
5. **出结果没人知道**：无人值守时，失败与待批必须能推出去，不能等人来翻 board。

## 2. 方案取舍

- **A. 进程内定时器**：`run` 时顺手起 `setInterval`。简单，但进程退出即丢；没有去重、没有重试、没有队列，等于把问题推给下一次运行。
- **B. 交给系统计划任务，到点直接 `harness run`**：不写调度代码。但 Windows 计划任务与 cron 两套写法、两套日志；并发、去重、退避、死信仍要在外面补，补完就是个更差的队列。
- **C. 单进程 daemon + 持久队列**（采纳）：触发源只往队列投递，daemon 按状态机认领并调用既有的 `runGraph`。去重、重试、并发、恢复都在队列这一层，`run` 本体不改。

C 的代价是多一个常驻进程和一份 `data/queue/` 状态；换来的是触发与执行解耦：触发源可以重放、可以停，执行侧永远只有一条受控路径。

## 3. 决策

### 3.1 daemon 与单实例

- 新命令 `harness daemon [--jobs N] [--once]`。`--once` 排干当前队列后退出，给 CI 与排障用。
- 单实例靠 `data/queue/daemon.lock`：内容 `{ pid, startedAt, host }`，启动时先探活（同 pid 在跑就退出 1，陈旧锁直接接管）。
- daemon 是可选路径：`harness run` 的行为一个字不改，手动跑不需要 daemon。
- daemon 里闸门按 `--yes` 语义自动放行，闸门说明进通知；需要人看的闸门不阻塞队列。

### 3.2 队列存储

- 根目录 `data/queue/`，与 `runs/`、`cas/` 平级，同样归 `data/`，卸载保留。
- 一个条目一个目录 `<state>/<id>/`，`<id>` 为单调 ULID；目录里：
  - `entry.json`（不可变）：图引用 `<id>@<version>`、触发源与槽、输入快照、入队时间、去重键。
  - `events.jsonl`（只追加，每次写后 `fsync`）：`enqueued` / `claimed` / `started` / `retried` / `finished` / `dead` / `interrupted`，带时间与原因。
- 状态就是条目目录所在的顶层目录：`pending/` → `claimed/` → `running/` → `done/`，失败终态进 `dead/`。同盘 `rename` 原子，崩溃后按目录重建状态，不靠内存。
- 条目 id 与去重键分开：id 永远唯一，去重靠 `seen/<dedupeKey>` 索引（含 TTL），重复投递直接返回原 id。

### 3.3 去重

去重键由触发源给，不含随机数：

- `cron`：`<graph>@<ver>#cron#<slotISO>`，`slotISO` 按图里的时区算到分钟。
- `at`：`<graph>@<ver>#at#<atISO>`。
- `watch`：`<graph>@<ver>#watch#<文件相对路径>#<内容 sha256>`。
- `webhook`：优先用请求头 `Idempotency-Key`，缺了用 `<graph>@<ver>#webhook#<body sha256>`。
- `event`：`<graph>@<ver>#event#<事件 kind>#<事件 id>`。

同键在 `pending` / `claimed` / `running` 期间命中直接丢；`done` / `dead` 只在 TTL（默认 7 天）内丢。时区按图里的值固定，夏令时重复的那一分钟按同一槽只跑一次。

### 3.4 状态机与恢复

- `pending → claimed`：daemon 原子 `rename`，写 `claimed` 事件。
- `claimed → running`：起 run 后写 `started` 与 `runId`。
- `running → done | dead`：按 run 判定落目录。
- 启动时扫 `claimed/` 与 `running/`：都记 `interrupted` 进 `dead/`（不自动续跑，`resume` 仍由人或后续重试决定），同时写 `retry` 还是 `dead` 由重试策略决定。
- 恢复后清扫：`data/queue/tmp/` 全删；过期的 `seen/` 索引顺手清掉（在途条目的索引留着）；`runs/<runId>/nodes/` 里没有 `board` 终态的 staging 留给 `harness trace`，不自动删数据。

### 3.5 并发、重试、死信

- 全局 `--jobs` 默认 1，是同时**运行**的条目数；图内的 `maxConcurrentSessions` 照旧只管会话。
- 同一 `<graph id>` 默认串行：上一条未终态时，新条目留在 `pending`，不抢跑（跨图可并行到 `jobs`）。
- 重试只对可重试失败：执行器起不来、CAS/IO 瞬时错、看护进程异常。`budget-exceeded`、`cancelled`、闸门被拒、lint 不过不重试。
- 退避 `1m → 5m → 15m`，最多 3 次；耗尽进 `dead/` 并发通知。`queue retry <id>` 可手工把 `dead` 拉回 `pending` 并清零计数。
- 到点标记写条目目录里的 `retry-at`（跟着目录一起搬），认领时删掉；重启后照样要等完退避。`queue retry` 是人的决定：写 `reset` 事件、不带退避，但 TTL 内同键去重仍生效。

### 3.6 触发源

全部只投递，不直接起 run。每个图 id 只 arm 最高版（版本是显式引用，旧版不再重复触发）：

- `cron`：5 段（分 时 日 月 周）+ 图里的 `tz`，缺省本机时区。daemon 睡到下个整分再算，错过多个槽只补最近一个并记 `skippedSlots`。
- `at`：ISO 时间，必须晚于入队时刻；一次性，同时间点靠去重键不会重投（条目按终态保留 7 天，不物理自删）。daemon 重启时已过期就立即补投一次。
- `watch`：轮询 `data/queue/inbox/<graph>/`（默认 2 秒），按 glob 匹配，同一路径 500ms 去抖；启动时先扫一遍存量，按内容哈希去重，不会因为重启重放已跑过的文件。
- `webhook`：`POST /hook/<graph>`，默认只听 `127.0.0.1`。鉴权 `X-Wh-Timestamp` + `X-Wh-Signature: sha256=<HMAC>`，签的是 `<timestamp>.<原始 body>`（时间戳 epoch 秒，也接受毫秒），密钥在 `data/queue/token`（首次启动生成，权限收窄），时间窗 ±5 分钟。body 可选 `{"inputs": {...}}`；同 `Idempotency-Key` 只产生一条，缺了按 body 哈希去重。
- `event`：内部事件，首个是 `run-finished`（可配 `on: success|failure|any`），供"跑完再跑下一张"的链式图。

### 3.7 输入快照

- 入队时就把输入**字节**放进 CAS，`entry.json` 只记哈希与来源；不记路径，避免认领时文件已被改。
- 图入参逐个对：`required` 缺、`watch` 没给匹配文件、webhook 多给未声明的键，都在入队时拒（`enqueue-invalid`），不进队列。
- 值可以是 `{ text }` 或 `{ path }`（仅 `data/queue/inbox/` 与 daemon 配置的允许根内），超过单包上限按 `pack-overflow` 拒。

### 3.8 预算与总闸

- 条目整体墙钟上限 = 图 `budget.wallMs` + 60 秒宽限；到点走既有 cancel 路径掐整跑，记 `budget-exceeded`，不重试。
- daemon 退出（SIGINT/SIGTERM）先停止认领，等在跑的条目收尾，超过 30 秒强杀并把它们记 `interrupted`。
- 同时运行的条目数、会话数、节点数仍受既有硬顶约束，队列层不另开口子。

### 3.9 通知

- 只在终态发：`done` / `dead` / `budget-exceeded` / `interrupted`。内容是图、版本、runId、判定码、首条失败原因与 board 路径。
- 出口两个：本机桌面通知（Windows 用 toast，失败静默，`WH_NO_TOAST=1` 可关）；一个 IM webhook（`data/queue/notify.json` 配 URL 与密钥，`x-wh-signature: sha256=<hex>` 的 HMAC，5 秒超时，失败重试一次）。
- 通知失败不改 run 判定；发送内容不含连接表与 key（只可能出现模型名）。
- 配置缺失或解析失败就只发桌面并在日志留一行；`interrupted` 覆盖接管与停止超时，不区分来源。
- 启动接管逐条等通知发完再起触发源；webhook 不通时最坏拖「接管条数 × 10 秒」，换正常启动。

### 3.10 安全边界

- webhook 默认只绑回环，不默认对外；对外要靠反代。
- `watch` 只吃 `data/queue/inbox/`，不监 `graphs/`（改图不该直接触发，触发的是运行，不是 lint）。
- daemon 用哪张连接表由启动参数/环境给，队列条目只记图引用，不记地址。

### 3.11 平台

- **Windows 是本期浸泡平台**：job object 围栏与 ACL 已在本机真机验过；WSL2 当前没有 node（只有 Windows 的 pnpm 垫片），装上再验不在本期。
- Linux 仍按 CLI 可用对待，daemon 的 `SIGTERM` 收尾路径在 Linux 实现、Windows 用等价信号路径验证。
- 机器常开由使用者保证（2026-12-11 确认），**断电/重启后的队列自愈本期不验**，只验 `kill -9` 后重启接管。

### 3.12 落地顺序

`docs/build-parts.md` 的 26–33，一次只合一件：先文档，再 `trigger` 校验，再队列内核与 `--once`，再接触发源，再重试/死信/预算，再恢复与清扫，再通知与浸泡，最后收口。

## 4. 后果

- 图可以按计划、按文件、按请求跑，人不必守着；失败有退避、有死信、有推送。
- 所有执行仍只有 `runGraph` 一条路径，手工跑与队列跑共享同一套校验、包物化与预算。
- 代价：多一个常驻进程、一份要清理的队列数据、一个要保护的本地 HTTP 端口与 token 文件。

## 5. 非目标

- 不做多机/分布式队列，不做跨主机抢占；单机单 daemon。
- 不做优先级、公平调度、配额账本；FIFO 加同图串行够用。
- 不做触发源的增删改界面上，触发配置只来自图与少量 daemon 参数。
- 不做 exactly-once：崩溃边界上可能重复投递，靠去重键与 TTL 收敛。
- 不默认对外暴露 webhook，不内置 TLS。

## 6. 已知洞与未验

- **断电/重启自愈未验**：本期只验进程被杀；电力恢复、文件系统损坏后的行为没有证据。
- **7 天浸泡未做**：压成 ≥2 小时、cron 调到每分钟的加速浸泡；跨天、跨月的槽与夏令时只有单测。
- 通知是 at-least-once：发送成功但状态未落盘时会重发一次。
- **墙钟掐不掉卡死的 provider 调用**：宽限到了会发 `session/cancel` 并记日志，但执行器在连接重试中可能不理，条目就一直 `running`（2026-12-13 浸泡用 503 端点实测）；出口是等它自己退，或 `kill -9` 重启接管后按重试走。卡死判定需要下一期给执行器加硬杀。
- 桌面通知在 Windows 上依赖 toast 可用性，失败只留日志；Linux 本期没有桌面出口。
- 队列数据没有自动压缩：只提供 `queue gc --keep <天数>`，默认不跑，磁盘增长要人看。
- `watch` 用轮询不用原生 watcher：延迟与 CPU 有固定成本，大目录要限制文件数。

## 7. 验收口径（轻量）

- 加速浸泡 ≥2 小时：cron 每分钟触发一张轻图，全部按槽入队、无重复 run；期间手工 `kill -9` daemon 一次，重启后 `claimed`/`running` 全部落 `interrupted`，`pending` 继续跑完。
- 注入一次执行器失败：按 `1m/5m/15m` 退避，耗尽进 `dead` 并发出通知；`queue retry` 能拉回并跑成。
- 同一 webhook 同 `Idempotency-Key` 连发 5 次只产生 1 个 run；错签名与超窗签名各拒一次。
- `budget.wallMs` 调到 10 秒的图到点被掐，记 `budget-exceeded`、不重试。
- 收尾后 `data/queue/tmp/` 为空，无孤儿 `opencode` 进程。
- 2026-12-13 本机实跑记录在 `docs/roadmap.md` 的 M3 验收段：浸泡把 `WH_BACKOFF_MS` 压到 5 秒（生产默认仍是 `1m/5m/15m`），`kill -9` 触发的重投自行跑完；503 端点会卡住 provider 调用（墙钟掐不掉），那次改回健康端点后重投才成功。
