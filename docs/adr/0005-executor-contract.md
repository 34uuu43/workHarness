# ADR-0005 执行器能力契约（executor capability contract）

- 状态：**已采纳**（2026-12-09 批准）
- 日期：2026-12-09
- 实现：`packages/executors/opencode-acp`（已落地，单测走 `test/fake-acp.mjs`）
- 前置：ADR-0001、ADR-0004
- 依据：`docs/spikes/0001-acp-capabilities.md`（全部条目为实测，非推测）

## 1. 问题

ADR-0001 说"执行器可替换"，但没定义执行器**必须提供什么**。实现一旦直接调 `opencode acp`，接口就会被它的方言塑形；等第二个执行器出现时，"可替换"是假的。

同时，隔离、降权、闸门、预算都压在执行器身上，没有能力契约就只能靠提示词和自觉。

## 2. 决策

执行器是一个**接口**，不是"能跑命令的进程"。任何执行器必须实现下表，缺项即启动自检失败，不允许"降级成能跑就行"。

| 能力     | 契约                                                       | opencode ACP 落点                                                                                     |
| -------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| 开会话   | 给定 `cwd`、`mode`、`model`、`mcpServers` 开会话，返回句柄 | `session/new {cwd, mcpServers}`，再 `session/set_mode`、`session/set_config_option{configId:'model'}` |
| 执行     | 投一段提示，流式回事件，结束回 `stopReason`                | `session/prompt`                                                                                      |
| 权限回调 | 工具需要许可时回调宿主，宿主按策略答 allow/deny            | `session/request_permission` → 回 `{outcome:{outcome:'selected',optionId}}`，`once`/`always`/`reject` |
| 取消     | 中止在跑的轮次，并杀掉它拉起的子进程                       | `session/cancel`（**通知，不带 id**，带 id 报 `-32601`）                                              |
| 恢复     | 用会话 id 在新进程里续上                                   | `session/load {sessionId, cwd}`                                                                       |
| 用量     | 每轮回真实 token 数                                        | prompt 返回的 `usage.{inputTokens,outputTokens}`（另有 `cachedReadTokens`，本项目先只记前两项）       |
| 回调宿主 | 会话内可调宿主提供的工具                                   | `mcpServers` 挂宿主自建的 stdio MCP                                                                   |

## 3. 配置注入（必须照做）

- **每节点一个 `OPENCODE_CONFIG_DIR`**，内含该节点的 agent（权限档）、provider、model。不许用用户全局配置。
- **必须显式 `default_agent`**：权限写在 `agent.<id>.permission`，根 `permission` 会被 agent 覆盖而失效（实测 0 次回调）。
- 只能用 V1 的 `permission` 对象形式；`permissions` 复数数组会被拒（"V2 permissions are not supported by OpenCode V1"）。
- **节点目录不许在 git 仓库内**：在仓库里 opencode 把项目根定成 git 根，`external_directory` 整条失效。
- `additionalDirectories` 不参与允许清单，别指望它挂外部目录。
- 提示和 brief 里的路径统一用 `/`：`..\x` 经 PowerShell 会掉成 `..x`。

**实现备注（`packages/executors/opencode-acp`）**：

- 每节点配置写在 `nodes/<id>/agent/opencode.json`，`OPENCODE_CONFIG_DIR` 指过去；三档 agent（`wh-node`/`wh-deep`/`wh-leaf`）都写进去，`default_agent` 按 depth 选 —— 深度只决定初始档，后续仍可 `set_mode`。
- `session/cancel` 是**通知**：`Rpc.notify` 不带 `id`，用例里断言了入站消息没有 `id` 字段。
- 权限回调落在 `policy`：`bash`（工具 kind 是 `execute`）一律 `once` —— 路径闸门管不住命令里的路径；其余按路径判，起点是节点的 `work`，落在**安装根**往下就 `once`，出安装根才 `reject`。安装根由 CLI 显式传 cwd（`AcpExecutorOptions.root`），不靠节点路径推 —— `data/` 不在安装目录里时推出来的根是错的。挡在 run 里会逼节点反复换路径、烧 token，真正拦写靠 ACL。请求里的 `…\*` glob 尾巴、成段命令行、带引号路径先剥壳再判。`reject` 回 `reject_once`/`reject_always` 那一项，不是硬塞 `'reject'` 字面量。
- `wh_spawn` 的 MCP 服务端是**独立子进程**（`mcp-entry.ts`），用 Node 22 的 `--experimental-strip-types` 直接起源码（ACP 子进程 cwd 是节点 `work/`，那里解析不到 `tsx`）；有编译产物 `mcp-entry.js` 时优先用它。工具调用经 `127.0.0.1` 上的随机端口 + token 回打父进程，再落到 `RunCtx.spawn`；同一桥还服务 `/tools`，插件工具落到可选的 `RunCtx.tools`（见 ADR-0011 §3.4）。MCP 的 stdout 归协议，不能兼做回调通道。
- 节点进程一 spawn 就 `fence.assign(pid)`；`cancel` 除了发通知还 `fence.kill()`，不指望 ACP 自己收干净。
- `stopReason` 映射：`cancelled`→`cancelled`，`max_tokens`/`max_turn_requests`→`budget-exceeded`，其余→`completed`。
- 单测用 `test/fake-acp.mjs` 走同一套按行 JSON-RPC，不接模型。
- **未接**：执行器手上没有 board 通道，`AssignProcessToJobObject` 失败、权限裁决结果目前只进 `ctx.log`（落到节点 `acp.log`），还没写成 board 事件。

## 4. 权限档（按 depth）

| depth | mode      | bash | edit | webfetch      |
| ----- | --------- | ---- | ---- | ------------- |
| 0–1   | `wh-node` | ask  | ask  | allow（可选） |
| 2–3   | `wh-deep` | ask  | ask  | deny          |
| 4     | `wh-leaf` | deny | ask  | deny          |

`session/cancel` 已验证会同时杀掉当前 bash 子进程；预算超时的实现就是 cancel + 判失败，不是留进程等它跑完。

### 4.1 被拒一次会带停整轮（已兜住）

真机实测：`git push` 被 `reject` 后，模型常常就此收尾（不一定重试），节点随即 `summary-missing` 死掉 —— 拒绝反而比失败更伤。

执行器现在的处理：记住"上一条工具调用刚被拒"，若这一轮就此结束（`done` 或进程直接退出），**重开进程 + `session/load` 接回原会话**，补一句「换别的办法做完、务必写 summary」，只补一次，不会成循环。代价是每次拒绝多一个进程和一轮 token，换来的是拒掉一条命令不会毁掉整个节点。

另有同用户漏洞：ACL 拦的是当前用户，agent 的 bash 与之同用户，存心 `icacls` 能自己解开。

## 5. 后果

- 正面：隔离、降权、闸门、预算都有真实落点；换执行器有对照表，不必猜。
- 负面：接口按 ACP 方言定，第二个执行器要重写这七条；`session/cancel` 必须发通知而非请求这种坑要记进实现备注。
- 明确不做：路径粒度权限（V1 没有）；靠权限当沙箱（bash 一律绕得出去，真隔离在 M1 由 I2 的 job + ACL 兜，见 ADR-0007）。

## 6. 复核触发条件

opencode 升到 V2 或 ACP 协议换版；或出现第二个必须支持的执行器。
