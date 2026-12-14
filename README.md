# workHarness

> 辅助工作智能体。大部分工作都可以用工作流的形式来完成；**怎么减少与 AI 的对话、怎么总揽全局，极其重要。**

把**日常工作**和**固定的、可升级的流程**固化下来，最终变成可自动化、可审计、可回归的执行系统。

设计取向：**图是代码，执行器是可替换件，内核只负责插件树。** 人只在闸门处出现，其余交给图。

## 先读这几份文档

| 文档                                                                                     | 作用                                                                 |
| ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| [docs/adr/0001-kernel-choice.md](docs/adr/0001-kernel-choice.md)                         | 内核选型：为什么用 Cordis 内核 + opencode 执行器，而不是 fork 任一方 |
| [docs/adr/0002-distribution-and-platform.md](docs/adr/0002-distribution-and-platform.md) | 分发形态（目录式应用 + Windows 安装器）、平台只做 `win32-x64`        |
| [docs/adr/0003-scope-graph.md](docs/adr/0003-scope-graph.md)                             | 执行模型前身：作用域图（被 0004 部分取代）                           |
| [docs/adr/0004-context-packet.md](docs/adr/0004-context-packet.md)                       | 上下文模型：节点即纯函数，父节点递上下文包                           |
| [docs/adr/0005-executor-contract.md](docs/adr/0005-executor-contract.md)                 | 执行器能力契约、配置注入与按深度的权限档                             |
| [docs/adr/0006-runtime-spawn.md](docs/adr/0006-runtime-spawn.md)                         | 动态图：`wh_spawn`、id 规则、五道闸、回放对账                        |
| [docs/adr/0007-sandbox.md](docs/adr/0007-sandbox.md)                                     | I2 沙箱：job object 围栏 + NTFS 写保护，以及它**不**买什么           |
| [docs/adr/0008-graph-versioning.md](docs/adr/0008-graph-versioning.md)                   | 图版本、迁移文件、fixture 重放与 CI 拦截                             |
| [docs/adr/0009-model-connections.md](docs/adr/0009-model-connections.md)                 | 模型连接表与按节点绑定：名字是逻辑槽位，地址只在表里                 |
| [docs/adr/0010-triggers-and-queue.md](docs/adr/0010-triggers-and-queue.md)               | 触发源与持久队列：投递与执行解耦，去重/重试/恢复都在队列层           |
| [docs/adr/0011-plugins-and-skills.md](docs/adr/0011-plugins-and-skills.md)               | 插件与 skill：目录哈希锁定、独立子 ctx、熔断、按节点注入             |
| [docs/spikes/0001-acp-capabilities.md](docs/spikes/0001-acp-capabilities.md)             | opencode ACP 全部实测事实与坑（执行器据此实现）                      |
| [docs/architecture.md](docs/architecture.md)                                             | 分层、上下文包、仓库结构、不变量、契约边界                           |
| [docs/graph-versioning.md](docs/graph-versioning.md)                                     | 图升版手册：迁移文件、fixture、回归、CI 行为                         |
| [docs/roadmap.md](docs/roadmap.md)                                                       | M0–M6 里程碑、验收标准、风险登记                                     |

文档与代码不一致时，**以代码和测试为准**，并回来改文档。

## 核心主张

1. **节点即纯函数**：进来一包 `inputs`，出去一份 `outputs`。节点只认父节点递来的包；M1 交付 I2（写保护 + 进程围栏），**读兄弟算越界、不算依赖**（见架构 2.1.1）。
2. **上下文只经包传递**：不传对话、不靠翻目录；包有文件与字节上限，返回必须有定长摘要（读很多、回很少是机制）。
3. **不重写 agent，重写"上下文边界 + 可信执行"**。模型循环交给成熟执行器（opencode ACP / dsh 原生 agent）。
4. **内核用 Cordis**（dsh 的插件运行时，MIT）。DI、生命周期、可卸载、热重载——opencode 固定 loop 给不了。
5. **不 fork opencode**，经 `opencode acp` / `opencode run` 驱动，避免长期 rebase。
6. **图定义不可变、带版本、带迁移**。改图 = 发新版本 + 迁移 + 历史运行（冻结包）回放回归。
7. **总揽全局靠 board，不靠翻聊天记录**：谁在跑、谁卡住、谁等你批、产出了什么，一屏看完。

## 目录

已建（`*` 为已实现包）：

```
packages/contracts*   # 纯类型契约，不 import 任何 dsh/opencode 实现
packages/kernel*      # Cordis 引导、profile 装配、执行器注册、triggers/daemon/notify；CLI：doctor/boot/graph/run/resume/board/trace/queue
packages/graph*       # YAML 严格解析、DSL 校验、深度、lint
packages/runs*        # board、pack 物化/冻结、CAS、摘要校验、spawn 控制器、调度器
packages/sandbox*     # job object 围栏、NTFS 写保护 ACL、降级 taskkill/进程组
packages/platform*    # 平台能力矩阵与探测
packages/queue*       # 持久队列：条目即目录、去重索引、状态机
packages/extensions*  # 插件/skill 宿主、工具注册表、目录哈希与 lock（ADR-0011）
packages/executors/
  opencode-acp*       # 主执行器：每节点一个 ACP 会话
graphs/               # 图定义（仅追加，带版本）
```

计划中（尚无目录）：

```
packages/executors/opencode-cli、dsh-native
packages/board        # 图与状态视图
plugins/  skills/     # 仓库内样例扩展（ADR-0011）
```

## 跑起来

```bash
pnpm harness graph lint                      # 静态检查（error 阻塞）

# --connections：连接表（名字 → baseURL/models），地址与 key 只放这里
# --input：图入参，可重复，落 CAS
# --yes：人工闸门自动放行（TTY 里不写就会问人）
# --model 临时压过图里的节点绑定；图里用 node.model / defaultModel 定常态
# graphs/_reference/v1.yaml 是静态四节点样例；graphs/spawn/v1.yaml 是父节点运行期开子节点的样例
pnpm harness run graphs/_reference/v1.yaml \
  --model deep/some-model \
  --connections connections.json \
  --input topic=topic.txt \
  --yes

pnpm harness board <runId>                   # 一屏看谁在跑、谁卡住、产出了什么
pnpm harness trace <runId> <node>            # 单节点：状态事件、brief、日志
pnpm harness resume <runId> ...              # 追加回原 run 按 spawn 日志重放，入参要重新给；请求对不上报 replay-diverged

# 队列：触发只投递，执行只有 daemon 的认领循环（见 docs/adr/0010）
pnpm harness queue add <id>@<N> --input k=文本   # 入队一条；`--input-file k=path` 拷文件，`--dedupe` 同键只留一个
pnpm harness queue list [state]              # 看 pending/claimed/running/done/dead
pnpm harness queue show <id>                 # 单条：来源、去重键、事件、重试次数与下次到点
pnpm harness queue retry <id>                # 死信拉回 pending，并清零自动重试计数
pnpm harness daemon [--jobs N] [--once] [--port 7521] [--host 0.0.0.0]  # 认领队列并跑；闸门自动放行，单实例

# 插件与 skill：只装目录，不执行代码（见 docs/adr/0011）
pnpm harness plugin install <name> --path <绝对目录>    # 或 --npm name@1.2.3；同源同哈希不重复拷
pnpm harness plugin list                          # 名字、版本、来源、sha 前 12 位、状态
pnpm harness plugin remove <name>
pnpm harness skill install <name> --path <绝对目录>
pnpm harness skill list
pnpm harness skill remove <name>
```

`--data` 指定数据根（缺省 `data/`，别进 git）。节点目录结构、`board.jsonl` 与 CAS 布局见 [docs/architecture.md](docs/architecture.md) 2.3。

### 无人值守

图里的 `trigger` 只负责投递，执行只有 `runGraph` 一条路；`run` 行为不变。

| 触发      | 落点 / 去重键                                                                         |
| --------- | ------------------------------------------------------------------------------------- |
| `cron`    | 按图里的 `tz` 算槽，同槽只跑一次；睡眠错过多个槽只补最近一个，跳过数记 `skippedSlots` |
| `at`      | 到点一次；重启时已过期就立即补投，同时间点不重投                                      |
| `watch`   | 轮询 `data/queue/inbox/<graph>/`，glob 匹配、500ms 去抖、按内容哈希去重               |
| `webhook` | `POST /hook/...`，缺省只绑 `127.0.0.1`（`--host` 才对外）；HMAC 见下                  |
| `event`   | 内部 `run-finished`，可用 `on: success\|failure\|any` 与 `graph: <id>@<N>` 收窄       |

- 入队即把输入字节放进 CAS，认领时读回并重算哈希，文件事后被改也不影响这一跑。
- 必填入参缺、给了图上没声明的入参、超 24 文件 / 256 KB，一律在入队时以 `enqueue-invalid` / `pack-overflow` 拒。
- webhook 密钥首次启用时生成在 `data/queue/token`（权限 0600）。签名串是 `<X-Wh-Timestamp>.<body>`，`X-Wh-Signature: sha256=<hex>`，时间窗 ±5 分钟；同 `Idempotency-Key` 只产生一条。
- 只跑每个图 id 的最高版；跨图 webhook 路径重复、watch 图第二个必填入参，daemon 启动时就拒。
- `--once` 先补投错过的 cron/at，再排干当前队列，给 CI 与排障用。
- 可重试失败（执行器起不来、CAS/IO 瞬时错、看护进程异常）按 `1m → 5m → 15m` 重投，最多 3 次；用完进死信，人工 `queue retry` 清零计数。`WH_BACKOFF_MS` 可改间隔（逗号分隔毫秒）。
- 条目墙钟 = 图 `budget.wallMs` + 60 秒宽限，到点掐整跑并记 `budget-exceeded`，不重试。
- 重启接管：先清 `data/queue/tmp/` 与过期去重索引；上次被强杀的 `claimed`/`running` 记 `interrupted`，还有重试次数就回 `pending` 等退避，否则进死信。`runs/` 里的节点 staging 不删，`harness trace` 仍可看。孤儿进程由 job object / 进程组在父进程死时一并收掉。
- 终态通知只发 `done` / `dead` / `budget-exceeded` / `interrupted`：本机桌面 toast，加一个 IM webhook（`data/queue/notify.json` 写 `{"url":"<地址>","secret":"<密钥>"}`，签名头 `x-wh-signature: sha256=<hex>`，5 秒超时、失败重试一次）。通知失败不改判定，载荷只有图、版本、runId、判定、原因与 board 路径；`WH_NO_TOAST=1` 只关桌面出口。

闸门想自己在真机上验一遍：`tsx scripts/gate-check.ts <data> <provider.json> <topic.txt>` 会停在 human 闸门并取消，再用 `harness resume <runId>` 收尾（图是 `graphs/gate-check/v1.yaml`）。

### 接模型

模型连接写在一张**连接表**里：一个 JSON、一个文件多条，条目名是你起的逻辑名字（`deep`、`fast`）。图里只写名字，地址与 key 只活在表里 —— 换环境就换表，图一个字不用改。

```json
{
  "deep": {
    "baseURL": "http://<内网地址>:<端口>/v1",
    "npm": "@ai-sdk/openai-compatible",
    "models": ["<模型名>"]
  },
  "fast": {
    "baseURL": "https://<公网端点>/v1",
    "npm": "@ai-sdk/openai-compatible",
    "models": ["<模型名>"]
  }
}
```

- `--connections <file>` 或 `WH_CONNECTIONS=<路径>` 给表；模型写 `名字/模型`，前缀必须是表里的条目名，后缀必须在该条目的 `models` 里，否则跑之前就被拒，并一次列全所有坏节点。
- 抄 `docs/ci/connections.example.json`，需要鉴权就在条目里加 `"options": { "apiKey": "{env:WH_API_KEY}" }`。同名不许出现在两个来源里。
- vLLM / Ollama / LM Studio 是 opencode 内置 runtime，本机默认端点已固定（`127.0.0.1:8000`、`11434`、`1234`），只有跑在别的机器上才要 `baseURL`。
- 只有一个连接时可以用 `--provider provider.json`（单条目糖，条目名取文件里的 `name`），老命令与 `probe-net.yml` 照旧。
- 写进节点配置的只有当前模型那一条，别的连接的地址与 key 不会外溢。
- **地址不进仓库**：本地放 `connections.json`（已 ignore）或仓库外。CI 的 secret `WH_CONNECTIONS_JSON` 存整张表原文，图里同名条目在那边指到公网，见 [docs/ci/README.md](docs/ci/README.md)。回归不传 `--model`，跑的就是图里的绑定；fixture 记的模型只作溯源，对不上只提示。
- CI 能不能连到模型，先用 `gh workflow run probe-net.yml` 现验，它会拿表里第一条连接真发一次 completion。

节点级绑定（`node.model` / `graph.defaultModel`）：agent 节点写 `model: deep/some-model`，或图头写 `defaultModel` 给全图兜底，节点写了就盖过图头。优先级 `--model`（或 `WH_MODEL`） > `node.model` > `graph.defaultModel`。agent 节点两处都没有 lint 就红；join / tool 写了 `model` 也红。动态子节点不写模型，继承 spawn 它的父节点。参考图 v3 是现成样例：`web` 绑 `deep/deepseek-v4-pro`，`docs` 绑 `local/deepseek-v4-pro`。

节点跑不动时先看 `harness trace`：`acp.log` 里有每一步工具调用。设 `WH_DEBUG=1` 会额外打印权限闸门拒掉的路径（默认沉默，拒绝很常见）。

## 状态

M0（骨架与契约）、M1（上下文包竖切）、M2（版本、迁移与回归）、M3（无人值守：触发源、持久队列、重试与总闸、崩溃接管、终态通知）已完成，单测与本地加速浸泡都过。M4（插件与 skill）在做：设计见 [ADR-0011](docs/adr/0011-plugins-and-skills.md)；安装、列表、卸载、目录哈希与 lock 已落 `packages/extensions`，宿主装载与工具面已接，真 dsh 包与真模型验收未签。M3 明写的未验：断电/文件系统损坏后的恢复、7 天跨天跨月浸泡。已知洞见 [docs/roadmap.md](docs/roadmap.md)。仍缺：`board` 按 spawner 归组的视图、运行期 `diskBytes` 计量、代码签名与自动更新通道。**平台口径：只做 Windows `win32-x64`**，其余平台暂缓、启动即报错（代码收窄见 `docs/build-parts.md` 第 40 件），见 ADR-0002 §4/§6。

执行器能力（会话级模型/权限/中断/恢复）已实测，结论见 [docs/spikes/0001-acp-capabilities.md](docs/spikes/0001-acp-capabilities.md)。

## 许可证与来源

- 本项目：**Apache-2.0**（见 LICENSE）。
- 依赖 `@deepseek-ai/cordis`、`@deepseek-ai/dsh-*`：多 MIT / 部分 BSD-3-Clause，需在 `NOTICE` 中保留声明。
- 通过 ACP 调用 `opencode`（Apache-2.0）为独立进程，不产生源码派生义务；若日后 vendoring 需附 NOTICE。
