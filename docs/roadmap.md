# 路线图

原则：**每个里程碑都必须能从零跑一次验收**，不验收不进入下一阶段。M1 之前不许写第二个流程。

## M0 骨架与契约（当前）
- [ ] GitHub 私有仓库 + 分支保护（main 仅 PR 合入）
- [ ] 平台能力表模块（`platform/matrix`）+ 启动自检
- [ ] pnpm workspace、tsconfig、eslint/prettier、vitest
- [ ] CI：typecheck / lint / 单测 / `pnpm ls --depth -1` 锁版本校验
- [ ] `packages/contracts` 全部接口定稿（Executor / RunEvent / RunState / Artifact / Gate / Trigger / WorkflowDef / Skill）
- [ ] kernel 能起一个空 Cordis 树并优雅退出；profile 装配可测
- **验收**：CI 全绿；`pnpm harness doctor` 输出内核版本、可用执行器、锁定的 dsh 包清单；ADR-0001 获批。

## M1 通用竖切（不绑定业务）
- [ ] 参考流程 `workflows/_reference/`：gather → draft → **human 闸门** → publish，全部由通用 stage/tool 组成
- [ ] `harness workflow new <id>` 脚手架 + `harness workflow lint`
- [ ] `opencode-acp` 执行器：握手、会话、流式、取消、失败映射
- [ ] run 状态机 + 台账 + CAS 产物 + worktree 分配
- [ ] 闸门前可中断、闸门后可恢复
- [ ] `harness run <flow>` 与 `harness resume <runId>` 全链路可用
- **验收**：参考流程连跑 3 次产物一致；新建一个空流程能跑起来；失败诊断可读；该 run 可原样回放。

## M1.5 分发与平台（可与 M1 并行）
- [ ] `app/` + `data/` 目录布局与启动器（ADR-0002）
- [ ] 平台能力表与不支持即报错
- [ ] win-x64 NSIS 安装器；linux-x64/arm64 `tar.gz` + `harness` 启动脚本
- [ ] CI 三平台出件矩阵 + SHA256SUMS
- **验收**：三平台各装一次能跑参考流程；arm64 上 `dsh-native` 关闭且给出明确提示；升级后 `data/` 完好。

## M2 可升级性（本项目的灵魂）
- [ ] DSL schema v1 + 校验 + 编译
- [ ] 版本解析、`extends`、迁移文件校验
- [ ] 回放回归器：fixtures → 新版本重跑 → 产物契约比对 → 报告
- [ ] `harness workflow diff v2 v3` 输出 stage 级差异
- **验收**：把 M1 流程从 v1 升到 v2（改一个 stage 的 prompt 与产物字段），回放回归全绿；故意破坏 schema 时 CI 拦住。

## M3 自动化（无人值守）
- [ ] triggers：cron / at / watch / webhook / 内部事件
- [ ] 持久队列：去重、并发上限、退避重试、死信
- [ ] 预算强制 kill；泄漏检测（孤儿 worktree / 进程）
- [ ] 通知出口（先桌面 + 一个 IM webhook）
- **验收**：挂 7 天，按计划触发、无孤儿进程、无 worktree 泄漏；断网/断电重启后队列自恢复。

## M4 插件与 skill
- [ ] 插件 manifest + 校验 + 独立 ctx 装载 + 熔断
- [ ] skill 注册/安装/校验/按 stage 注入；`SKILL.md` 兼容（dsh 与 opencode 双向可用）
- [ ] 热加载（cordis-hmr）与卸载撤销验证
- [ ] agent 自装插件 → 立即出现在工具面 → 下个 stage 可用
- **验收**：装 3 个社区 dsh 插件 + 2 个自写 skill，功能可用；卸载后无残留服务/定时器。

## M5 多执行器与路由
- [ ] `dsh-native` 执行器（进程内）
- [ ] codex / claude 适配器（可选）
- [ ] `routing.yaml` 能力匹配与失败策略
- **验收**：同一流程两个执行器都能跑；路由按能力正确选择；不满足能力时诚实报错。

## M6 运营
- [ ] trace / 指标 / 成本报表
- [ ] 灰度发布流程版本、A-B 对照
- [ ] runbook、事故复盘模板、备份恢复演练
- **验收**：一次真实事故演练，恢复时间 < 30 分钟，含数据重建。

## 风险登记

| 风险 | 概率 | 影响 | 缓解 |
| --- | --- | --- | --- |
| dsh rc 破坏性变更 | 高 | 中 | 精确锁版本；适配层吸震；契约测试 + 回放回归；ADR-0001 §3 边界规则 |
| opencode ACP 协议变动 | 中 | 高 | 双通道（ACP + CLI）；协议版本探测；固定 opencode 版本并在 CI 跑真实 ACP |
| 自研状态机失控 | 中 | 高 | 契约先行、单测覆盖状态转移、>3k 行触发复核 |
| arm64 原生件缺预编译 | 中 | 低 | arm64 默认只跑 opencode 执行器；`dsh-native` 在该平台关 |
| 插件供应链投毒 | 中 | 高 | 锁定 + 校验和 + 白名单 + 最小权限 |
| token 成本失控 | 高 | 中 | 每 stage 预算 + 全局日预算 + 成本报表 |
| 流程蔓延（一任务一流程） | 高 | 中 | 先复用后新建；`extends` 优先；每季度裁剪 |
| Windows 沙箱弱 | 确定 | 中 | 先 pwsh 围栏 + worktree；M3 前评估 WSL2 |

## 待定

- 首个真实业务流程（M1 之后接入，届时再指定）。
- 是否接入 codex/claude 适配器（M5）。
- Windows 代码签名证书（M1.5 之后，先 SHA256 校验）。
