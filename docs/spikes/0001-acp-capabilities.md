# Spike-0001：opencode ACP 实测结论

- 日期：2026-12-09
- 版本：`opencode-ai@1.18.31`（win32-x64），模型走本机 vLLM（OpenAI 兼容端点，`http://<内网地址>:<端口>/v1`）
- 方式：裸 JSON-RPC 客户端直连 `opencode acp --pure`，不装 SDK
- 目的：验证 ADR-0001/0002/0004 里那些"纸面假设"到底成不成立

> 结论先行：**六条假设里四条成立、两条不成立，其中一条是整个隔离承诺的地基。**
> 不成立的都不是"配一下就好"，而是要在架构里换机制。

## 1. 怎么办一个节点（成立，照此实现）

| 事项                     | 实测结果                                                                                                                                         |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| 每节点独立会话           | `session/new {cwd}` → 返回 `sessionId`；`cwd` 生效，节点看到的就是那个目录                                                                       |
| 会话级模型               | `session/set_config_option {configId:'model', value:'provider/model'}` 成功并回传新 `configOptions`                                              |
| 会话级权限档位           | `session/set_mode {modeId}` 成功；切到禁 bash/write 的模式后，模型直接报告"无可用工具"                                                           |
| 权限回调                 | 工具被 `ask` 时收到 `session/request_permission`，回 `{outcome:{outcome:'selected',optionId:'once'                                               | 'always' | 'reject'}}`；回 `reject` 后该工具调用真的不生效 |
| 中断                     | `session/cancel` 是**通知**（不带 `id`）。带 `id` 会 `-32601 Method not found`。中断后 prompt 在 ~330 ms 内以 `stopReason:"cancelled"` settle    |
| 中断是否连同子进程一起杀 | 是。运行中多出一个 `powershell.exe`，cancel 后 4 秒回到基线，没有残留                                                                            |
| 回调父进程（MCP 工具）   | `session/new {mcpServers:[{name,command,args,env}]}` 被接受；模型成功调用我们自建的 `wh_echo` stdio MCP 工具并落记录。**运行时扩节点有真实落点** |
| 崩溃恢复                 | 杀进程后新进程 `session/load {sessionId, cwd}` 成功，续聊能答出上一轮的暗号（历史确实回来了）                                                    |
| 用量                     | 每次 prompt 返回 `usage:{inputTokens,outputTokens,cachedReadTokens,thoughtTokens,totalTokens}`，可记账                                           |
| 单进程多会话             | 一个进程里并行 3 个 session 全部完成，产物齐全                                                                                                   |
| 关闭                     | `session/close` 返回 `{}`                                                                                                                        |

`session/load` 与 `session/fork` 都可用，闸门暂停/恢复、重跑分叉有真实落点。

## 2. 权限配置有两层，agent 层覆盖根层（坑）

- 根 `permission`（`opencode.json` 顶层）**被 agent 级 `permission` 覆盖**。
- 全局配置里 `default_agent: "goal"` 的 agent 文件写了 `bash: allow`，所以项目根上写 `permission:{bash:'ask'}` **一点作用都没有**（实测 0 次权限请求，bash 照跑）。
- 正确做法：给节点写一个专用 agent（本项目用 `wh-node`），把权限写在 `agent.<id>.permission`，并 `default_agent` 指过去；节点之间切档用 `session/set_mode`。
- 实测 `agent.wh-node.permission={bash:'ask'}` → 5 次权限请求，逐条可回。`={bash:'deny'}` → 工具直接不可见。

另一个坑：新版 schema 的 `permissions`（复数、规则数组）在 1.18.31 上被拒，报 "V2 permissions are not supported by OpenCode V1"，只能用 `permission` 的对象形式（`{工具名: allow|ask|deny}`），**没有路径粒度**。

## 3. 隔离：不是沙箱，是"工具级允许清单"

`external_directory` 是唯一和路径相关的闸门，**只在 cwd 不是 git 仓库时才真的拦得住**：

- 不在 git 仓库里、`external_directory: 'deny'`：读 `../outside.txt` 被拦，模型答"读不到" ✅
- 同一目录、`external_directory: 'ask'`：收到权限请求，`toolCall.title` 就是那个外部目录，可放行 ✅
- **一旦 cwd 落在 git 仓库里**：opencode 把项目根定成 git 根部，`..` 变成"仓库内"，`deny` 完全不触发 ❌
- `OPENCODE_FAKE_VCS` 只接受字符串 `"git"`；填 `branch`、JSON 都报 `Expected Project.Vcs`，没法用它假装非 git

**而 bash 根本不过路径闸门**：`external_directory: 'deny'` 下，模型 `bash -c 'echo hi > ../escape.txt'` 照样写成。所以：

- 权限层 = 提示性的，防君子不防 bash。
- `share: level` 想靠 `additionalDirectories` 挂外部目录 **不行**：传了也一样被 `external_directory: deny` 拦住（实测读不到）。
- 真隔离只能靠 OS 层（job object + 目录 ACL / 只读挂载），也就是原计划的 M3。在那之前，roadmap 里"看不见兄弟"必须是"约定，不是执行"。

给实现的三条具体约束：

1. 节点目录**不能放在 git 仓库里**，否则外部目录闸门全废。
2. 每节点一个 `OPENCODE_CONFIG_DIR`（含自己的 agent/权限/provider），别让用户全局的 `goal` agent 漏进来。
3. 权限回调要落成策略函数：路径在允许清单里才 `once`，其余 `reject`；裁决结果**还要记进 board**（目前只进 `ctx.log`／`acp.log`，未接 board）。

## 4. 冷启动开销（数字）

| 场景                   | 输入 token            | 说明                                |
| ---------------------- | --------------------- | ----------------------------------- |
| 一句话任务（只回一句） | **18.8k ~ 20.7k**     | 全是系统提示 + 工具定义，与任务无关 |
| 3 题并发               | 20.5k / 20.5k / 20.6k | 每会话各付一份                      |
| 恢复后再问一句         | 20.4k                 | 历史也进上下文                      |

50 节点的一次 run ≈ **100 万输入 token 起步**，还没算正文。local 模型下这是排队时间，走 API 就是真金白银。这一条得进预算模型，不能只在文档里说"每节点新会话"。

## 5. 其它实测细节

- 客户端声明 `clientCapabilities.fs.readTextFile/writeTextFile` 后，opencode **仍然不把文件读写交给客户端**（0 次 `fs/*`），`read`/`write` 自己来。想拦截文件字节只能靠权限或 ACL。
- 提示词里的相对路径有坑：`..\x` 经 PowerShell 传参会掉成 `..x`，模型自己改成 `../x` 才成。brief 里给路径建议统一用 `/`。
- 产物写入用的是 `Set-Content`/UTF-16LE（PowerShell 5.1 重定向），`summary.md` 可能是带 BOM 的 UTF-16。字节上限校验按字节没问题，但读回解析要认 BOM。

## 6. 结论：对 ADR 的修订建议

1. **ADR-0004 第 2 条不成立**：隔离目前是约定。要么把 M3 的沙箱前移为 M1 的硬前置，要么在 ADR 里写明"v1 隔离 = 约定 + 事后哈希核对"，并删掉"看不见兄弟"这类断言。
2. **ADR-0001 的"执行器可替换"要降级**：上面这些行为（`set_mode`、`request_permission`、`session/load`、MCP 回调）全是 opencode ACP 方言，换执行器要重写一遍。执行器接口得按这些能力来定义，别按"跑个命令"定义。
3. **ADR-0002 加约束**：节点运行目录必须在非 git 路径下；`data/` 不能落在用户仓库里。否则外部目录闸门整条失效。
4. 补一条：节点必须按 mode 分配权限档（depth ≥2 → `webfetch: deny`，depth 4 → 连 `bash: deny`），这是 `session/set_mode` 的直接用途。

> **后续（同日）**：上面"真隔离只能等 M3"已经提前——I2（job object + NTFS 写保护 ACL）进了 M1，见 ADR-0007。但它只买**写保护 + 进程围栏**，不买读隔离：bash 照样 `cat` 得到兄弟，所以"看不见兄弟"仍要按"写不进、读得到"说。

5. **"静态 DAG 还是运行时扩节点"有答案了**：MCP 回调可用，父节点可以在跑的过程中 `spawn` 子节点。静态 DAG 是选择，不是平台限制；但一旦选了动态，`needs`、`MAX_NODES`、`join` 的语义必须按"运行时才知道"重写。
6. 每节点 ~20k 输入 token 是硬成本，预算模型必须把这笔"开机费"算进去，否则 `budget.tokens` 形同虚设。
