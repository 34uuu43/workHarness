# workHarness

> 辅助工作智能体。大部分工作都可以用工作流的形式来完成；**怎么减少与 AI 的对话、怎么总揽全局，极其重要。**

把**日常工作**和**固定的、可升级的流程**固化下来，最终变成可自动化、可审计、可回归的执行系统。

设计取向：**图是代码，执行器是可替换件，内核只负责插件树。** 人只在闸门处出现，其余交给图。

## 先读这六份文档

| 文档                                                                                     | 作用                                                                 |
| ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| [docs/adr/0001-kernel-choice.md](docs/adr/0001-kernel-choice.md)                         | 内核选型：为什么用 Cordis 内核 + opencode 执行器，而不是 fork 任一方 |
| [docs/adr/0002-distribution-and-platform.md](docs/adr/0002-distribution-and-platform.md) | 分发形态（目录式应用 + 平台安装器）与平台能力矩阵                    |
| [docs/adr/0003-scope-graph.md](docs/adr/0003-scope-graph.md)                             | 执行模型前身：作用域图（被 0004 部分取代）                           |
| [docs/adr/0004-context-packet.md](docs/adr/0004-context-packet.md)                       | 上下文模型：节点即纯函数，父节点递上下文包                           |
| [docs/architecture.md](docs/architecture.md)                                             | 分层、上下文包、仓库结构、不变量、契约边界                           |
| [docs/roadmap.md](docs/roadmap.md)                                                       | M0–M6 里程碑、验收标准、风险登记                                     |

## 核心主张

1. **节点即纯函数**：进来一包 `inputs`，出去一份 `outputs`。节点看不见父、祖先和兄弟（M1 靠工具闸门做到 I1，见架构 2.1.1），父节点在 spawn 时决定给什么、给多少。
2. **上下文只经包传递**：不传对话、不靠翻目录；包有文件与字节上限，返回必须有定长摘要（读很多、回很少是机制）。
3. **不重写 agent，重写"上下文边界 + 可信执行"**。模型循环交给成熟执行器（opencode ACP / dsh 原生 agent）。
4. **内核用 Cordis**（dsh 的插件运行时，MIT）。DI、生命周期、可卸载、热重载——opencode 固定 loop 给不了。
5. **不 fork opencode**，经 `opencode acp` / `opencode run` 驱动，避免长期 rebase。
6. **图定义不可变、带版本、带迁移**。改图 = 发新版本 + 迁移 + 历史运行（冻结包）回放回归。
7. **总揽全局靠 board，不靠翻聊天记录**：谁在跑、谁卡住、谁等你批、产出了什么，一屏看完。

## 目录

```
packages/contracts   # 纯类型契约，不 import 任何 dsh/opencode 实现
packages/kernel      # Cordis 引导、profile 装配、服务注册
packages/graph       # DSL 校验、父链与深度、输入边物化、lint、版本与迁移
packages/runs        # node 状态机、board、包冻结、摘要校验、CAS 产物、恢复
packages/triggers    # cron / at / watch / webhook / event
packages/executors/  # opencode-acp、opencode-cli、dsh-native（每节点一个会话）
packages/sandbox     # inbox 物化、只读挂载、work 围栏
packages/skills      # skill 注册/安装/校验（SKILL.md 兼容）
packages/board       # 图与状态视图
graphs/              # 图定义（仅追加，带版本）
skills/ plugins/     # 一等公民扩展件
```

## 状态

M0（骨架与契约）已完成，M1（上下文包竖切）进行中。见 docs/roadmap.md。目标平台与分发形态见 ADR-0002（Windows 安装包为主，Linux 仅 CLI）。

执行器能力（会话级模型/权限/中断/恢复）已实测，结论见 [docs/spikes/0001-acp-capabilities.md](docs/spikes/0001-acp-capabilities.md)。

## 许可证与来源

- 本项目：**Apache-2.0**（见 LICENSE）。
- 依赖 `@deepseek-ai/cordis`、`@deepseek-ai/dsh-*`：多 MIT / 部分 BSD-3-Clause，需在 `NOTICE` 中保留声明。
- 通过 ACP 调用 `opencode`（Apache-2.0）为独立进程，不产生源码派生义务；若日后 vendoring 需附 NOTICE。
