# 架构

> 一句话：**内核只管插件树，契约层定义"怎么跑"，流程层定义"跑什么"，执行器是进程边界。**

## 1. 分层

```
L5 界面        Windows: TUI · Web · HTTP API · ACP server · CLI（全量）
                Linux: 仅 CLI · ACP server（codex 形态，无 TUI）
L4 扩展        plugins/ · skills/（注册、校验、沙箱、按 run 装载）
L3 自动化      triggers（cron/at/watch/webhook/event）· 持久队列 · 重试退避 · 并发与预算
L2 流程        workflow DSL · 版本 · 迁移 · stage 图 · 闸门 · 产物契约 · 回放
L1 运行        run 状态机 · 台账（只追加）· 内容寻址产物 · 恢复/分叉
L0 执行        executors/opencode-acp · opencode-cli · dsh-native
L-1 内核       Cordis（DI、生命周期、disposable、热重载）+ dsh 低层服务
```

依赖只能**向下**。L2 永远不知道 L0 是谁；L4 通过 manifest 声明自己需要哪些服务。

## 2. 仓库结构

```
pnpm-workspace.yaml
package.json                 # 仅 workspace 脚本与 devDeps
tsconfig.base.json
docs/
  adr/                       # 架构决策记录（只追加，改=新 ADR）
  architecture.md roadmap.md
packages/
  contracts/                 # ★ 纯类型：Executor / Trigger / WorkflowDef / Stage / Artifact / RunState / Gate / Skill
  kernel/                    # Cordis 引导、profile→插件树装配、服务注册与健康检查
  workflow/                  # DSL 解析、schema 校验、编译为可执行图、版本解析、迁移、diff
  runs/                      # 状态机、台账、CAS、预算、恢复
  triggers/                  # 各触发器实现 + 去抖/去重
  sandbox/                   # git worktree 分配、命令围栏、资源限额
  skills/                    # SKILL.md 注册、来源校验、依赖解析、注入
  executors/
    opencode-acp/            # 主执行器：ACP stdio 客户端
    opencode-cli/            # 兜底：opencode run --json
    dsh-native/              # 进程内 dsh agent（唯一允许 import @deepseek-ai/dsh-* 之处）
  api/                       # HTTP/JSON-RPC 面 + 鉴权
workflows/                   # 流程定义：<id>/v<N>.yaml（发布后只读）
  <id>/fixtures/             # 录制运行（回放回归用，脱敏）
skills/                      # 一方 skill
plugins/                     # 一方插件
.github/workflows/           # CI：typecheck · lint · 契约测试 · 回放回归 · 供应链扫描
```

## 3. 流程定义（"固定但可升级"的载体）

```yaml
id: weekly-report
version: 3
extends: weekly-report@2                 # 升级必须显式指向上一版
schemaVersion: 1
inputs:   { dateScope: { type: range, required: true } }
stages:
  - id: gather
    run: agent
    executor: opencode
    prompt: prompts/gather.md
    outputs: [collect.json]              # 产物契约：类型/大小/校验和
    budget: { tokens: 120000, wall: 20m }
  - id: draft
    needs: [gather]
    run: agent
    gate: human                          # 人工闸门
  - id: publish
    needs: [draft]
    run: tool
    tool: publish.report
    retry: { max: 3, backoff: exp }
onFailure: notify + keep-worktree
```

规则：
- 发布即不可变。改动 = `version+1` + `extends` + `migration.md`。
- `schemaVersion` 独立于 `version`：DSL 自身演进也走迁移。
- 回放回归：用 fixtures 里的历史运行输入重跑新版本，逐 stage 比对产物契约；不通过不得合并。
- 闸门类型：`human`（等人批准）、`assert`（脚本判定）、`budget`（超限停）。

## 4. 不变量

1. **台账只追加**；run 状态是台账的投影。分叉/回放/压缩都是派生。
2. **workflow 发布后只读**；只有 `workflows/` 目录承载"流程事实"。
3. **dsh import 不出 kernel / dsh-native 两个包**。
4. **每次 run 独立 worktree**，宿主目录零直改（除显式 `onSuccess: merge`）。
5. **产物按内容哈希寻址**，manifest 带来源与执行器版本。
6. **预算硬上限**：token/时间/磁盘，触顶即 kill 而非询问。
7. **默认最小权限**：无网默认、写盘白名单、git push 单独授权。
8. skill / plugin 安装必须来源可溯（锁定器 + 校验和 + provenance），禁止 `latest`。

## 5. 执行器契约

```ts
interface Executor {
  readonly kind: 'opencode-acp' | 'opencode-cli' | 'dsh-native'
  capabilities(): Capability[]                     // stream / tools / skills / resume / cancel
  run(req: RunRequest, ctx: RunCtx): AsyncIterable<RunEvent>
  cancel(handle: ExecHandle): Promise<void>
}
```

`RunEvent` = 文本增量 | 工具调用 | 产物落盘 | 用量 | 需人工确认 | 结束（含 stopReason）。
适配器负责把上游方言压平到这一层，**上游结构不得越过 `RunEvent`**。

路由策略（`routing.yaml`）按 stage 的 `executor` 字段或能力需求选执行器；找不到满足能力的执行器即诚实地失败，不静默降级。

## 6. 安全

- 供应链：npm `--frozen-lockfile`、`npm audit`/osv 扫描、skill 需签名或校验和白名单。
- 插件运行在独立 ctx，`dispose` 保证撤销；插件崩溃不得拖垮 core（隔离进程或 try/catch + 熔断）。
- 审计：每次 run 记录执行器版本、模型、插件集哈希、skill 集哈希、预算消耗。
- 密钥：本机 keychain/环境注入，不落台账；台账中凭据正则脱敏。

## 7. 分发（详见 ADR-0002）

- 目录式应用：`app/`（只读：运行时 + 依赖 + opencode 二进制）+ `data/`（可写：plugins、skills、runs、台账）。
- 自带 Node 22 运行时，目标机零前置依赖；启动即按 `platform/arch` 校验能力表，不支持直接报错。
- Windows 出 NSIS 安装器；linux-x64/arm64 出 `tar.gz`（+ 可选 `.deb`/systemd user unit），仅 CLI。
- 升级只替换 `app/`，`data/` 不动；`data/` 是用户信任边界，插件校验在此落地。

## 8. 已知弱项

- Windows 上无真沙箱：先 worktree + pwsh 围栏，后续上 WSL2/容器。
- 首版不做多机分布式；单机并发上限靠队列。
- 不做流程可视化编辑（先 YAML 为真源，UI 后置）。
