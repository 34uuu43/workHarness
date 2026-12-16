# 路线图

原则：**每个里程碑都必须能从零跑一次验收**，不验收不进入下一阶段。M1 之前不许写第二张图。

## M0 骨架与契约（已完成）

- [x] GitHub 仓库 + `main` 规则集（禁强推/删除、线性历史、必须 PR、双平台 CI 双绿）。**是公开仓库**：私有仓库在个人免费账号下 rulesets 与 classic protection 都是 403（`Upgrade to GitHub Pro`），实推验证与取舍见 `docs/ci/README.md`
- [x] 平台能力表模块（`platform/matrix`）+ 启动自检
- [x] pnpm workspace、tsconfig、eslint/prettier、vitest
- [x] CI：typecheck / lint / 格式 / 单测 / 锁定依赖版本校验 / 图 lint / boot 冒烟，Windows 与 Linux 双平台。真机验过一轮：直推 `main` 被规则集拒（`push declined due to repository rule violations`），走 PR 后双平台双绿、squash 合并通过。过程中修掉两个会整片红的坑（SHA-256 仓库要 checkout 前设 `init.defaultObjectFormat`；Windows 检出 CRLF 要用 `.gitattributes` 钉住 LF），见 `docs/ci/README.md`
- [x] `packages/contracts` 全部接口定稿（Executor / RunEvent / NodeState / Artifact / Gate / Trigger / GraphDef / ScopeRef / ConcurrencyPolicy / Skill）
- [x] kernel 能起一个空 Cordis 树并优雅退出；profile 装配可测
- **验收**：CI 全绿；`pnpm harness doctor` 输出内核版本、平台矩阵、锁定的 dsh 包清单（"可用执行器"一栏尚未接，恒为"未接入"）；ADR-0001/0002/0004 获批。

## M1 上下文包竖切（不绑定业务）

- [x] 参考图 `graphs/_reference/`：`web` + `docs`（各自收包）→ `digest`（join + human 闸门）→ `publish`
- [x] `harness graph new <id>` 脚手架 + `harness graph lint`（契约必填、包超限、输入缺失、summary 契约、深度与节点上限）
- [x] YAML 严格模式解析 + 字段路径到行号的定位（重复键/未知字段直接失败）
- [x] 输入边物化：源字节从 CAS 复制进 `inbox/`，`pack.json` 记哈希与来源，清单哈希可校验
- [x] `brief.md` 生成（目标/格式/边界/预算/输入清单），cwd=`work`，产物只从 `out/` 收
- [x] `summary.md` 存在性与字节上限校验，缺了即节点失败；未声明产物只报告不失败
- [x] CAS：内容寻址、临时文件+原子改名、读取重算哈希、损坏报 `artifact-corrupt`
- [x] board 只追加（已通）+ 按层 `inputs.jsonl` 索引（已写，尚无读者）
- [x] 契约：`isNodeId`（允许 `a/b-1`）、`Node.spawnedBy`、`RunCtx.spawn`、board 的 `node-requested` / `node-spawned`（ADR-0006）
- [x] 运行期扩节点：`wh_spawn` 工具、id 规则、节点 500/子节点按深度 8·4·2·1/深度 4 + 会话 200/并发 4 五道闸、await 与并行、失败作为返回值、spawn 日志与回放对账
- [x] `join`/`tool` 节点宿主内执行：排序拼 `inbox/` 写 `out/summary.md`，零 token、不占并发（工具名只进标题，不做分发）
- [x] `inbox` 只读（ACL DENY 写，ADR-0007）；`out`/`work` 可写
- [x] `cas/`、`nodes/` 父目录在 run 中封住（`seal` 只封目录自身的 WD/AD/DC，不继承；宿主写入走 `withWritableDir` 短窗口），run 收尾解封 —— agent 建不了假兄弟节点、塞不进 CAS
- [x] 每节点 job object 围栏：内存与进程数上限，结束一律 `TerminateJobObject`（CPU 时间不设 job 上限，靠墙钟 cancel）
- [x] 隔离 I1：`external_directory: ask` + 路径允许清单回调，节点目录不在 git 仓库内
- [x] 权限档位：按 depth 切 `mode`（depth ≥2 关 `webfetch`、收 `bash`）
- [x] 深度降权补齐：`webfetch`/`websearch` 按档已关，`bash` 只在 leaf 档禁；子节点（depth ≥ 1）的 `git push` 在权限回调里拒掉；可开子节点数按深度减半（8/4/2/1，`childCap`）
- [x] 运行期 `diskBytes` 计量：每个工具落地后量 `out/`+`work/`（1 秒最多一次），超了立刻掐会话；收尾再量一次，超了记 `budget-exceeded`。`inbox/` 归 `pack-overflow` 管，`agent/`（opencode 配置，含 node_modules）不计入
- [x] node 状态机运行时（`harness board` 按 spawner 缩进归组；图表视图仍是计划）
- [x] 闸门前可中断、闸门后可恢复（`approve()`；跨 run 恢复走 9）
- [x] `harness run <graph>` / `harness board` / `harness trace <runId> <node> --show pack` / `harness resume <runId>` 可用；`--input name=path` 载入 CAS，`--provider` 注入 provider JSON，人工闸门在 TTY 里问人、`--yes` 或非 TTY 自动放行
- 进展：参考图整条链用真模型连跑 3 次成功（`web`/`docs` 真开会话，`digest` 闸门自动放行后按 8192 上限截断，`publish` 落盘，run `succeeded`）；中途一张 `docs` 因翻目录耗尽回合没写 summary，据此把权限闸门放宽到安装根并提示「别翻 node_modules」。拒绝码三个都真机验过：`MAX_NODES=1` → `node-limit-reached`、`MAX_SESSIONS_PER_RUN=1` → `session-limit-reached`、篡改记录入参哈希后 `resume` → `replay-diverged` 且 run `failed`；前两次父节点都正常收尾、run `succeeded`。`resume` 之前会另开新 run，已修成追加到原 run。闸门也真机走过一遍：`scripts/gate-check.ts` 停在 `awaiting-approval` 后取消（记 `cancelled`），`resume` 自动放行跑完 `succeeded`。`inbox` 写保护在 run 进行中实查过 ACL（DENY CreateFiles/AppendData）并试写被拒；run 后 `out/` 只有 `summary.md`。后补的两道也真机走过：闸门停住时宿主试写 `nodes/`、`cas/` 都被拒（run 后全部可写、整棵 data 能删净）；`diskBytes=32768` 下节点写完 512 KB 当场被掐、记 `budget-exceeded`。`git push` 拒绝与按深度收窄子节点数只有单测；`git push` 让真模型推过两次，都是 `[perm] reject` 后收尾，据此加了「被拒就补一句续上」（见 ADR-0005 §4.1），补完后同一场景能写出被拒说明并 `succeeded`
- **验收**：参考图连跑 3 次；`web` 的 `out/` 只有自己声明的产物、`inbox` 写不进去；父节点 spawn 出的子节点在 `board` 里按 spawner 缩进归组；把会话配额调到 2 后 spawn 第 3 个 agent 返回 `session-limit-reached` 而不是崩；把 `MAX_NODES` 调到 1 后 spawn 返回 `node-limit-reached`；任一 spawn 入参被改后回放报 `replay-diverged`；故意漏填契约、超包、删 summary 各被拦一次；闸门中断后可恢复。<br>以上除「超包只在运行期拦（`pack-overflow`，lint 看不到图入参大小）」外均已在真机走过一遍。**已知洞**：bash 仍能读兄弟目录、能出网（`spikes/0001`）。

## M1.5 分发与平台（只做 Windows）

方案与验收步骤见 `docs/distribution.md`。平台口径由 ADR-0002 §4 收紧：**唯一支持 `win32-x64`**，其余组合暂缓 —— 只放行 `cli` 面（只读 / 离线命令照常），起执行面的命令（`run` / `resume` / `daemon` / `regression`）报错。

- [x] `app/` + `data/` 目录布局与启动器（ADR-0002）：`WH_HOME` 由启动器给，Windows `harness.cmd`；布局与体积（app 257 MB / zip 90 MB / 安装器 62 MB）见 `docs/distribution.md`
- [x] 平台能力表与不支持即报错：起执行面的命令（`run` / `resume` / `daemon` / `regression`）断言 `cli` + `executor.opencode-acp` + `sandbox.job|acl|pwsh`；其余命令只断言 `cli`（暂缓平台可跑只读 / 离线命令）；`doctor` 不打拦截、只报告
- [x] win-x64 NSIS 安装器 + zip（安装器当前用户级，卸载默认保留 `data/`）
- [x] CI 出件收成单条（`package` 只在 `windows-latest` 跑，不是矩阵）+ SHA256SUMS（tag `v*` 才发版，并校验 tag 与版本一致）；`verify` 保留双平台测试腿
- **验收**：win32-x64 装一次能跑参考图；升级后 `data/` 完好；非 `win32-x64` 只读命令可用、起执行面的命令被拒且提示明确（暂缓报 `unsupported-feature`，单测伪造 `process.platform/arch` 覆盖，无真机）。<br>已走通：Windows 本机装/卸（PATH 增删、开始菜单、`data/` 保留）、zip 解包直跑、`doctor` 正常。<br>暂缓（不再当本期验收项）：linux-x64 / linux-arm64 / win32-arm64，恢复条件见 ADR-0002 §6。linux-x64 曾在 WSL 里跑通过，但没有 ACL、且撞到 `session/set_mode` 偶发 `mode not found`（已重试兜住），见 `docs/distribution.md` §9。

## M2 可升级性（本项目的灵魂）

方案与语义见 ADR-0008。合并按字段深合并、删除用 `removed: true`，每次升版必配结构化迁移文件，父版按内容哈希钉住。

- [x] schema v1 表化：单一字段表 + 生成文档 + 覆盖率测试，`schemaVersion` 升版留 `MIGRATIONS` 钩子（M2 本身不升）。已落地：75 条字段各带校验方、9 条透传须写理由，`graph schema --json`、`docs/graph-schema.md` 由表生成、CI `schema:check` 防漂移
- [x] 版本寻址与 pin：`<id>@<N>`、缺省最高版、`graph next`/`--repin`、父版被改报 `extends-pin-drift`、`run-start` 记 `graphSha`。已落地：合并按 key 深合并、数组整体替换、`nodes` 按 id，合并后全规则重跑
- [x] `extends` 深合并 + 溯源定位 + `graph show`（合并后全规则重跑，findings 指回原文件）。已落地：`removed: true` 删父版节点，来源表按文件与行号落点，`show` 打给人看、`--json` 给机器
- [x] `graph diff` 三层分类输出（图/节点/节点内），`--json`，有差异退出码 1。已落地：键序不参与判等，`items[].path` 直接给迁移对账
- [x] 迁移文件校验：与 diff 共用引擎，覆盖不重不漏、kind 匹配、理由非空。已落地：`version`/`extends` 每版必变，不要求单独成条
- [x] fixtures 录制与确定性检查。已落地：`fixtures record` 只收静态节点、单节点 256 KB/24 文件、`--must-contain`；`fixtures check` 核字节哈希、节点存活、输入边（`fixture-stale`/`fixture-orphan` 为 warn）
- [x] `regression <id>@<N>` 用冻结包单节点重放、按产物契约比对；`--require-all`、`--jobs`。已落地：每个 fixture 一个新 run、摘掉节点间依赖，判的是新契约（声明产物 + 多写文件 + token 预算），旧产物清单只记不比；缺/坏/孤立的 fixture 记 `notes` 不拦（`--require-all` 才拦）
- **验收**：把 `_reference` 从 v1 升到 v2（改一个 prompt 与一个 `outputs[].maxBytes`），`graph lint` 通过、迁移对账无缺漏、真模型回归全绿；CI 里塞未知字段与删迁移条目各拒一次（`scripts/graph-gate-check.mjs` 自证）。<br>真模型回归进 `verify (ubuntu-latest)`（既有的 required check），按 `origin/main...HEAD` 改到的图逐张跑；缺 provider secret 时降级为只跑确定性部分并告警。**已知前提**：runner 要连得到 provider，内网地址不通得换公网端点或加隧道。**已知洞**：契约满足不等于质量没退化，文字退化只能靠 fixture 的 `must_contain` 与人工看 summary。
  - [x] `_reference` v1→v2：`graph lint graphs` 0 处问题，v2 跑 `regression --require-all` 四个节点全 `pass`（本机真跑录 fixture 后再回归）
  - [x] `scripts/graph-gate-check.mjs`：未知字段与漏迁移条目都让 lint 变红
  - [x] `verify (ubuntu-latest)` 接上护栏自证与按改动面回归；真模型部分要 secret、`opencode`、`/models` 可达三条齐了才跑，缺一条就 `::warning::` 降级
  - [ ] 托管 runner 真跑通内网 provider（现在必然降级：没装 `opencode`、也没有到内网的路由）：自托管 runner 落地后按需去掉降级

## M2.5 模型连接表

方案见 ADR-0009。图里只写逻辑名字（`deep/some-model`），地址与 key 只在连接表里；换环境换表，图一个字不动。

- [x] 连接表：`--connections`/`WH_CONNECTIONS`、字段校验、`--provider` 单条目糖、按节点解析并在跑之前一次列全拒绝
- [x] `node.model` / `graph.defaultModel` 与规则 `model/shape|missing|not-agent`，`DIFF_KINDS.model` 进迁移对账
- [x] fixture 记绑定作溯源、回归按当前绑定并记 `fixture-model-drift`，CI 改 `WH_CONNECTIONS_JSON`
- **验收**：`_reference` 已升 v3，`web` 用 `deep/deepseek-v4-pro`、`docs` 用 `local/deepseek-v4-pro`，迁移四条逐条对账；坏连接名在跑之前被拒且不建 run 目录（已手验）；节点配置里只出现自己那个连接的地址。本机真模型回归连跑两次全绿（表里 `deep` 与 `local` 指同一端点）；托管 runner 仍是降级告警，要真跑得让两条连接都指公网端点或隧道。<br>**已知前提**：它不解决托管 runner 到不了内网 —— CI 要真跑，两条连接都得指公网端点或隧道，runner 还得装 `opencode`。**已知洞**：换模型的语义退化挡不住；连接表本身没有版本与 review 通道。

## M3 自动化（无人值守）

方案见 [ADR-0010](adr/0010-triggers-and-queue.md)，分步见 `docs/build-parts.md` 26–33。触发源只投递，队列在 `data/queue/`，执行仍只有 `harness run` 一条路径。

- [x] triggers：cron / at / watch / webhook / 内部事件，入队即快照输入
- [x] 持久队列：去重、并发上限、退避重试、死信、`queue retry`
- [x] 预算强制 kill；泄漏检测（孤儿 staging / 进程）
- [x] 通知出口（先桌面 + 一个 IM webhook）
- **验收**（轻量，2026-12-11 与使用者确认）：机器常开、不验断电；加速浸泡 ≥2 小时（cron 每分钟）+ 手工 `kill -9` 重启接管，`running` 全落 `interrupted`、`pending` 跑完、无孤儿进程与 staging；同幂等键连发只建一个 run；错签名与超窗签名各拒一次；10 秒预算图被掐且不重试。2026-12-13 本机（Windows）实测：7200 秒、cron 每分钟，`kill -9` 两次（第 3607 秒按计划一次，503 卡死时再一次）都接管为 `interrupted`、按 5 秒退避重投、重投后跑完；错签名 401、超窗签名 401、同键连发 5 次只建一个 run；10 秒预算图到墙钟记 `budget-exceeded` 且不重试。收尾 done=127、dead=2（另一条是故意的连接名不存在）、`tmp` 空、无孤儿进程；通知 131 条，正好等于 127 + 2 + 2 个真终态，重投期间静默。<br>**未验**：断电/文件系统损坏后的恢复、7 天跨天跨月浸泡、Linux 桌面通知（平台已暂缓）。**已知洞**：去重只在 TTL 内收敛，崩溃边界可能重复投递；`watch` 是轮询，大目录有固定成本；队列没有自动压缩；墙钟掐不卡死的 provider 调用（`session/cancel` 可能被忽略，出口是重启接管）。

## M4 插件与 skill

- [x] 插件 `plugin.json` manifest + 目录哈希/来源校验 + 独立子 ctx 装载 + 熔断（ADR-0011）
- [x] skill `skill.json`/`SKILL.md` 注册、安装、校验、按节点注入；目录保持中立，原样复制到 `~/.config/opencode/skills/` 也能用
- [x] 热加载（`fs.watch`）与卸载撤销验证；卸载有残留就报 `residue`
- [x] agent 自装插件后立即出现在工具面，下个节点即可用（`wh_plugin`/`wh_skill` 常开，不占 `contract.tools`）
- **验收**：装 3 个社区 dsh 包 + 3 个自写工具插件 + 2 个自写 skill；dsh 包只验 `plugin list` 状态诚实（`active` / `pending: <服务>`），不验功能；自写插件与 skill 在真模型节点里调通；改文件 2 秒内热加载并记 `drift`；故意抛错的插件 10 分钟 3 次后进 `quarantined`、重启仍不装、`--reset` 恢复；`plugin remove` 后工具面/监听/定时器为空且目录与 lock 条目消失；节点自装后下一个子节点 `tools/list` 可见并调通；被改过的 skill 起会话前报 `skill-drift` 且不烧 token。<br>**状态**：代码与单测都已落地；社区 dsh 包与真模型节点还没跑过，验收未签。

## M5 多执行器与路由

- [ ] `dsh-native` 执行器（进程内）
- [ ] codex / claude 适配器（可选）
- [ ] `routing.yaml` 能力匹配与失败策略
- **验收**：同一图两个执行器都能跑；路由按能力正确选择；不满足能力时诚实报错。

## M6 运营

- [ ] trace / 指标 / 成本报表
- [ ] 灰度发布图版本、A-B 对照
- [ ] runbook、事故复盘模板、备份恢复演练
- **验收**：一次真实事故演练，恢复时间 < 30 分钟，含数据重建。

## 风险登记

| 风险                            | 概率 | 影响 | 缓解                                                                    |
| ------------------------------- | ---- | ---- | ----------------------------------------------------------------------- |
| dsh rc 破坏性变更               | 高   | 中   | 精确锁版本；适配层吸震；契约测试 + 回放回归；ADR-0001 §3 边界规则       |
| opencode ACP 协议变动           | 中   | 高   | 双通道（ACP + CLI）；协议版本探测；CI 跑真实 ACP                        |
| 契约写不好致节点"什么都不知道"  | 高   | 高   | 契约四段必填、输入缺失 lint、trace 回看包                               |
| 强制蒸馏丢细节                  | 中   | 中   | 需要细节时开取数节点；summary 上限可调                                  |
| `share: level` 引入兄弟污染     | 中   | 中   | 默认关闭；冲突即失败；必要时该层串行                                    |
| 大图（>500 节点）压垮调度与观测 | 中   | 高   | 硬上限拒跑、超 100 警告；会话并发上限；board 按 spawner 聚合；work 回收 |
| 会话配额被 spawn 吃光           | 高   | 高   | `MAX_SESSIONS_PER_RUN=200` + 单父 8 子；撞了返回错误码而非崩            |
| 自研状态机失控                  | 中   | 高   | 契约先行、单测覆盖状态转移、>3k 行触发复核                              |
| 节点爆炸导致 token 成本失控     | 高   | 中   | 节点级预算硬顶 + 全局日预算 + 成本报表                                  |
| 插件供应链投毒                  | 中   | 高   | 目录哈希 + lock、npm integrity、禁 `latest`、故障熔断；不做签名         |
| arm64 原生件缺预编译            | 中   | 低   | 平台已整体暂缓；恢复时只开 opencode 执行器                              |
| 图蔓延（一任务一图）            | 高   | 中   | 先复用后新建；`extends` 优先；每季度裁剪                                |
| Windows 沙箱弱                  | 确定 | 中   | 先围栏 + staging；只在 Windows 上迭代，WSL2 评估后置                    |

## 待定

- 首个真实业务图（M1 之后接入，届时再指定）。
- 是否接入 codex/claude 适配器（M5）。
- Windows 代码签名证书（M1.5 之后，先 SHA256 校验）。
