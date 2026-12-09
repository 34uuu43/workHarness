# workHarness

> 辅助工作智能体。大部分工作都可以用工作流的形式来完成；**怎么减少与 AI 的对话、怎么总揽全局，极其重要。**

把**日常工作**和**固定的、可升级的流程**固化下来，最终变成可自动化、可审计、可回归的执行系统。

设计取向：**流程是代码，执行器是可替换件，内核只负责插件树。** 人只在闸门处出现，其余交给流程。

## 先读这四份文档

| 文档 | 作用 |
| --- | --- |
| [docs/adr/0001-kernel-choice.md](docs/adr/0001-kernel-choice.md) | 内核选型：为什么用 Cordis 内核 + opencode 执行器，而不是 fork 任一方 |
| [docs/adr/0002-distribution-and-platform.md](docs/adr/0002-distribution-and-platform.md) | 分发形态（目录式应用 + 平台安装器）与平台能力矩阵 |
| [docs/architecture.md](docs/architecture.md) | 分层、仓库结构、不变量、契约边界 |
| [docs/roadmap.md](docs/roadmap.md) | M0–M6 里程碑、验收标准、风险登记 |

## 核心主张

1. **不重写 agent，重写"编排 + 可信执行"**。模型循环交给成熟执行器（opencode ACP / dsh 原生 agent）。
2. **内核用 Cordis**（dsh 的插件运行时，MIT）。它提供依赖注入、生命周期、可卸载、热重载——这是 opencode 固定 loop 给不了的。
3. **不 fork opencode**。通过 `opencode acp` / `opencode run` 驱动，避免长期 rebase。
4. **流程定义不可变、带版本、带迁移**。改流程 = 发新版本 + 迁移 + 历史运行回放回归。
5. **每次运行独立 worktree + 沙箱 + 预算硬上限**，人工闸门可在任意 stage 插入。

## 目录

```
packages/contracts   # 纯类型契约，不 import 任何 dsh/opencode 实现
packages/kernel      # Cordis 引导、profile 装配、服务注册
packages/workflow    # DSL 解析校验、版本与迁移、闸门
packages/runs        # 运行状态机、台账、内容寻址产物、恢复
packages/triggers    # cron / at / watch / webhook / event
packages/executors/  # opencode-acp、opencode-cli、dsh-native
packages/sandbox     # worktree + 命令围栏
packages/skills      # skill 注册/安装/校验（SKILL.md 兼容）
workflows/           # 流程定义（仅追加，带版本）
skills/ plugins/     # 一等公民扩展件
```

## 状态

M0（骨架与契约）进行中。见 docs/roadmap.md。目标平台与分发形态见 ADR-0002（Windows 安装包为主，Linux 仅 CLI）。

## 许可证与来源

- 本项目：**Apache-2.0**（见 LICENSE）。
- 依赖 `@deepseek-ai/cordis`、`@deepseek-ai/dsh-*`：多 MIT / 部分 BSD-3-Clause，需在 `NOTICE` 中保留声明。
- 通过 ACP 调用 `opencode`（Apache-2.0）为独立进程，不产生源码派生义务；若日后 vendoring 需附 NOTICE。
