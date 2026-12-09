# 架构

> 一句话：**节点是独立会话，文件夹是作用域，board 是唯一全局视图。**
> 上下文夹具：内核只管插件树，契约层定义"怎么跑"，图定义"跑什么"，执行器是进程边界。

## 1. 分层

```
L5 界面        board（图 + 节点状态）· Windows: TUI/Web/HTTP/ACP/CLI · Linux: 仅 CLI/ACP
L4 扩展        plugins/ · skills/（注册、校验、沙箱、按节点装载）
L3 自动化      triggers（cron/at/watch/webhook/event）· 持久队列 · 重试退避 · 并发与预算
L2 图          graph DSL · 版本 · 迁移 · 作用域解析 · 依赖/并发 · 节点闸门 · 产物契约
L1 运行        node 状态机 · board（只追加事件）· 作用域冻结/合并 · 内容寻址产物 · 恢复
L0 执行        executors/opencode-acp · opencode-cli · dsh-native（每个节点一个会话）
L-1 内核       Cordis（DI、生命周期、disposable、热重载）+ dsh 低层服务
```

依赖只能**向下**。L2 永远不知道 L0 是谁；L4 通过 manifest 声明自己需要哪些服务。

## 2. 执行模型：作用域图

**上下文只走文件夹，不走对话。** 每个节点是一个新会话，看得到的东西由作用域规则决定，而不是由之前聊过什么决定。

### 2.1 作用域规则

**严格树：只有同一个父节点下的孩子共享作用域。**

| 声明                     | 含义                                          |
| ------------------------ | --------------------------------------------- |
| `scope: inherit`（默认） | 用父节点的作用域 → 同一父下的兄弟共享同一目录 |
| `scope: new`             | 开子作用域 → 与父隔离                         |
| `reads: [<ref>]`         | 额外可见：指定兄弟节点或祖先作用域别名        |
| `kind: join`             | fan-in 节点，`reads` 必填，需等全部依赖落定   |

- **可读 = 自身作用域 + 直接父作用域 + 点名项**。隔代祖先**不自动可见**，需要由父节点把内容显式落到父作用域里带下来。
- **可写 = 仅自身作用域**，且每个节点的产物落在 **该作用域下以节点 id 命名的子目录**：`<scope>/<nodeId>/<path>`，因此同层并行永不撞名。
- 一层全部落定 → 作用域**冻结**，之后只可由新节点修改。

### 2.2 磁盘布局

```
runs/<runId>/
  board.jsonl                       # 只追加事件：图的唯一事实来源
  scopes/s0/                        # 根作用域
  scopes/s0.3/                      # 第 3 个节点开出的子作用域
  scopes/s0/gather-web/report.md    # 节点产物按 id 分目录，天然不冲突
```

节点 cwd 是暂存区，不是作用域本体：

```
scopes/s0/_staging/<nodeId>/
  in/self/...        # 只读：自身作用域（含同层兄弟的产出）
  in/parent/...      # 只读：直接父作用域（仅 scope:new 时存在）
  in/<nodeId>/...    # 只读：reads 点名的兄弟节点产出
  <自由写>           # 成功后才合并进 <scope>/<nodeId>/
```

- 合并冲突（同名文件）= 节点失败 `artifact-conflict`；因为产物在 `<scope>/<nodeId>/` 下，同层并行撞名只剩"重跑同一节点"一种情况，此时按失败处理要人工裁决。
- 失败保留 staging 供现场排查；成功后 staging 可回收。

### 2.3 节点定义

```yaml
id: research
version: 4
extends: research@3
schemaVersion: 1
scopePolicy: shared-at-level # 全局默认，可被节点覆盖

nodes:
  - id: web
    kind: agent
    executor: opencode
    prompt: prompts/web.md
    outputs: [{ path: findings.md, mediaType: text/markdown }]
    budget: { tokens: 60000, wallMs: 600000 }

  - id: docs
    kind: agent
    executor: opencode
    prompt: prompts/docs.md # scope 默认 inherit → 与 web 同目录
    outputs: [{ path: sources.md, mediaType: text/markdown }]

  - id: digest
    kind: agent
    scope: new
    needs: [web, docs]
    prompt: prompts/digest.md
    gate: { kind: human, summary: '确认素材范围' }

  - id: publish
    kind: tool
    needs: [digest]
    tool: publish.report
    retry: { max: 3, backoff: exp }
onFailure: keep-staging
```

## 3. 仓库结构

```
packages/
  contracts/     # ★ 纯类型：Executor / GraphDef / Node / ScopeRef / Artifact / NodeState / Gate / Skill
  kernel/        # Cordis 引导、profile 装配、服务注册
  graph/         # DSL 解析、schema 校验、作用域解析与冻结、依赖图、并发度、迁移、diff
  runs/          # node 状态机、board、staging 生命周期、合并冲突、CAS、恢复
  triggers/      # cron / at / watch / webhook / event
  sandbox/       # staging 分配、只读挂载、命令围栏、资源限额
  skills/        # SKILL.md 注册、来源校验、依赖解析、按节点注入
  executors/
    opencode-acp/  # 主执行器：每节点一个 ACP 会话，cwd=staging
    opencode-cli/  # 兜底
    dsh-native/    # 进程内（arm64 默认关）
  board/         # 图与状态视图（CLI 表、Web 图、节点详情）
graphs/          # 图定义：<id>/v<N>.yaml（发布后只读）+ fixtures 回放录制
skills/ plugins/
```

## 4. 不变量

1. **board 只追加**；节点状态是 board 的投影；分叉/回放/压缩都是派生。
2. **图发布后只读**；只有 `graphs/` 承载事实。
3. **dsh import 不出 kernel / dsh-native 两个包**。
4. **上下文只经文件传递**，节点间不得注入 transcript。
5. **可见性只到直接父作用域**；隔代内容必须由父节点显式落盘带下去。
6. **作用域冻结后只读**；越过冻结的写一律失败。
7. **产物按 `scope/<nodeId>/` 命名空间落盘**，按内容哈希寻址，manifest 带来源、节点、执行器版本。
8. **预算硬上限**：节点级 + 运行级 token/时间/磁盘，触顶即 kill。
9. **默认最小权限**：无网默认、写盘仅 staging、git push 单独授权。
10. skill/plugin 安装必须来源可溯（锁定 + 校验和 + provenance），禁 `latest`。

## 5. 执行器契约

```ts
interface Executor {
  readonly kind: 'opencode-acp' | 'opencode-cli' | 'dsh-native'
  capabilities(): Capability[]
  /** 每次调用 = 一个新会话；cwd 为 staging，readOnly 为声明的作用域视图。 */
  run(req: NodeRunRequest, ctx: RunCtx): AsyncIterable<RunEvent>
  cancel(handle: ExecHandle): Promise<void>
}
```

`RunEvent` = 文本增量 | 工具调用 | 产物落盘 | 用量 | 需人工确认 | 结束（含 stopReason）。
适配器负责把上游方言压平，**上游结构不得越过 `RunEvent`**。执行器不得跨节点复用会话。

## 6. 安全

- 供应链：`--frozen-lockfile`、osv 扫描、skill 签名/校验和 + 白名单、禁 `latest`。
- 插件独立 ctx，`dispose` 撤销副作用，崩溃熔断。
- 审计：每节点记执行器版本、模型、插件集哈希、skill 集哈希、预算消耗。
- 密钥走 keychain/环境注入，不落 board；board 文本正则脱敏。
- 节点只能看到被授权的 `in/` 视图 —— 这是本项目对抗上下文污染与越权读的主要手段。

## 7. 分发（详见 ADR-0002）

- 目录式应用：`app/`（只读：运行时 + 依赖 + opencode 二进制）+ `data/`（可写：plugins、skills、runs）。
- 自带 Node 22 运行时；启动按 `platform/arch` 校验能力表，不支持直接报错。
- Windows 出 NSIS 安装器；linux-x64/arm64 出 `tar.gz`（+ 可选 `.deb`/systemd user unit），仅 CLI。
- 升级只替换 `app/`；`data/` 是用户信任边界，插件校验在此落地。

## 8. 已知弱项

- **大图（>50 节点）是首要复杂度来源**：需要并发上限、按层聚合的 board、staging 回收与作用域归档，调度器不能图省事。首版按 50 节点上限做，超了拒跑而不是硬撑。
- 隔代不可见是刻意的严格，代价是链式节点必须自己搬运上下文，写图更费事。
- Windows 上 `in/` 只读靠 junction + 约定，真只读等沙箱（M3 前接 WSL2/容器）。
- 节点越多 token 总量越大，靠模板极简 + 节点级预算硬顶。
- 首版单机，无分布式。
- 无图可视化编辑（YAML 为真源）。
