# ADR-0001 内核选型：Cordis 内核 + opencode 执行器

- 状态：**已采纳**（2026-12-09 批准）
- 日期：2026-12-09
- 决策者：项目所有者

## 1. 问题

目标系统要同时满足六件事：

| #   | 需求                    | 本质归属                         |
| --- | ----------------------- | -------------------------------- |
| R1  | 固化日常工作            | 流程定义 + 运行台账              |
| R2  | 固定但**可升级**的流程  | 流程版本化 + 迁移 + 回放回归     |
| R3  | 最终自动化执行          | 触发器 + 持久队列 + 无人值守     |
| R4  | 大量插件化扩展点        | 可替换的服务 + 生命周期 + 热插拔 |
| R5  | 安装各种 skill 快速开发 | skill 注册/校验/沙箱             |
| R6  | 代码统一到 GitHub       | monorepo + CI + 供应链管控       |

候选底座：**opencode**（固定 loop 的成熟 coding agent）、**dsh**（Cordis 之上"一切皆插件"的运行时，含 loop 本身）。

## 2. 关键事实（已核实，2026-12-09）

- dsh：`@deepseek-ai/dsh@0.2.2-rc.5`，MIT，官方明示 **developer preview，会有破坏性变更**，且**不接受外部 PR**。
- dsh 的产品能力被拆成 90+ 个独立 npm 包：`dsh-schedule`（基于会话事件日志的 durable at/after/定额提醒）、`dsh-goal`、`dsh-workflow-ptc`、`dsh-jobs-local`、`dsh-pwsh-sandbox`、`dsh-session-projection`、`dsh-acp-app`、`dsh-headless`、`dsh-hmr`……**可以只取所需，不必整体采纳**。
- 内核 `@deepseek-ai/cordis@4.1.0`（MIT，Cordis 4 的 fork）独立可装，提供 DI/依赖声明/可撤销副作用/热重载。
- dsh 的运行时不变式是"**会话日志是唯一事实来源**"，fork / 恢复 / 压缩 / 回放都是日志派生品 —— 正好是 R1/R2 需要的可复现性。
- opencode：**固定 loop**，插件是 hook 表面（工具、provider、事件），无法替换会话存储、调度器、主循环；但提供 `opencode acp`（stdio JSON-RPC）、`opencode run`（headless）、内建权限系统与 LSP。
- 两侧 skill 都读 `SKILL.md` 目录（dsh-cli 也往 `~/.agents/skills` 装）——**skill 格式中立，可跨执行器复用**。

## 3. 备选方案

### A. fork opencode，往上糊编排层

- ✅ 最快看到 TUI 效果；权限/LSP/技能现成。
- ❌ loop 写死：调度器、运行台账、loop 内闸门只能外挂；每次上游更新都要 rebase 一个不断变大的分叉；R4 天花板低（能加工具，不能换掉架构）。

### B. 以 dsh 整个产品为基座

- ✅ R4/R3 直接得到（插件树 + schedule + goal + sandbox）；可替换 loop。
- ❌ 一并继承 Web UI、预设、profile/bundle/patch 全套概念与 rc 破坏性变更；产品意见强，很多要先"拆"再"改"。

### C. 自建薄核 + 执行器适配器（采纳，内核用 Cordis）

- ✅ 只有自己写的编排层是"事实"，执行器是进程边界，opencode 与 dsh 都能当被调方，互不牵制。
- ✅ R2 的版本化/回放由自己掌控，可测。
- ✅ 内核选 Cordis 而非手搓：DI、生命周期、热插拔、HM 免费，且与 dsh 生态天然兼容（dsh 插件可直接在自家插件树里跑）。
- ❌ 要自己写状态机/队列/沙箱（成本真实存在，但这是本项目的护城河，值得写）。

## 4. 决策

**采纳 C。**
内核 = Cordis；主要执行器 = opencode（ACP 优先，CLI 兜底）；dsh 原生 agent 作为第二执行器（`dsh-native`，进程内），按任务路由。

理由：R1/R2/R6 全部属于编排层，谁做内核都要自己写；唯一真正被内核决定的是 R4 的上限。opencode 的固定 loop 卡住 R4，dsh 整体太重且不稳，而**它的内核恰好只需要 MIT 的一个包**。于是"取内核、弃产品、留执行器"。

### 边界规则（强约束）

1. `packages/contracts` **不得** import `@deepseek-ai/*` 或 `opencode` 的任何东西。
2. `@deepseek-ai/*` 只允许出现在 `packages/kernel` 与 `packages/executors/dsh-native`。
3. opencode 只经 ACP/CLI 进程边界使用；不改其源码。
4. dsh 包**精确锁版本**（`~` 除外，一律写死 + lockfile），升级走 PR + 契约测试 + 回放回归三关。
5. 任何 dsh 破坏性变更只允许在适配层消化，不允许穿透到流程定义。

## 5. 后果

- 正面：流程可版本化、可回放、可灰度；执行器可替换；dsh 生态插件可用；不被任一上游绑架。
- 负面 / 需接受：
  - dsh 处于 rc，**每周都要盯**；`dsh-schedule` 等包版本线各异（0.0.1-rc.x / 0.1.x-alpha），必须固定。
  - 自研状态机与沙箱有真实工作量，M1 前无法"开箱即用"。
  - Windows 上沙箱弱于 Linux：只有 job object 围栏 + ACL 写保护，读隔离与关网都不完整（ADR-0007 §6/§7）；生产自动化建议 WSL2/容器。本期唯一交付平台就是 Windows，这条按已知洞接受（ADR-0002 §4）。
- 退出策略：若 Cordis 走死，`packages/kernel` 是唯一重写点（约 1 个包的体积），contracts 与全部流程不受影响。

## 6. 补充事实（批准时核实，加固本决策）

- `opencode-ai@1.19.6` 随包分发 **win32-x64 / linux-x64 / linux-arm64**（含 musl、baseline）预编译二进制 —— 执行器在三种目标平台都成立，无需从源码构建。**本期只用 win32-x64**（ADR-0002 2026-12-14）。
- `node-addon-require-builtin` 有 win32-x64/arm64 与 linux-x64/arm64 的 NAPI 预编译件 —— `dsh-native` 在 arm64 可行，但它是原生件；本期不涉及。`dsh-native` 本身排在 M5。
- `@deepseek-ai/dsh-base` 传递依赖 79 个 —— 整体采纳的维护成本进一步坐实，只取白名单包。

## 7. 复核触发条件

出现任一条即重开本 ADR：Cordis 停更 > 3 个月；dsh 出 1.0 且稳定；opencode 开放 loop 扩展点；自研状态机复杂度失控（> 3k 行且无收敛）。

## 8. 决策记录

| 日期       | 决策                                                                                                                   |
| ---------- | ---------------------------------------------------------------------------------------------------------------------- |
| 2026-12-09 | 采纳方案 C。内核 Cordis，主执行器 opencode（ACP 优先）。                                                               |
| 2026-12-09 | M1 不绑定具体业务，先做**通用**竖切 + 参考流程；业务流程后置。                                                         |
| 2026-12-09 | 目标平台：Windows 为主要部署面（含安装包）；linux-x64 / linux-arm64 仅 CLI（codex 形态）。arm64 只要 opencode 执行器。 |
| 2026-12-09 | 仓库：个人私有仓库。                                                                                                   |
| 2026-12-14 | 进一步收紧：只做 `win32-x64`，其余平台暂缓并启动即报错（ADR-0002 §4/§6）。                                             |
