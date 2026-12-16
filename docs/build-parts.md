# 待建部件

按依赖序，一次只做一件。**顺序以本表为准，roadmap 只管里程碑归属。**

选定了动态图（ADR-0006）和 I2 沙箱（ADR-0007），所以运行期图与进程句柄必须**先于**执行器落地，否则执行器没有东西可调、也没有能杀的树。

1. ~~graph：YAML 解析、深度、lint 六条~~（已完成）
2. ~~runs：pack 物化/冻结、CAS、brief、收产物、board~~（已完成；ACL 在 7 接上）
3. ~~契约扩展：`isNodeId`、`Node.spawnedBy`、`RunCtx.spawn`、board 的 `node-requested` / `node-spawned`~~（已完成）
4. ~~spawn 核心：id 规则、节点/会话两套闸、await/并行、失败返回值、spawn 日志与回放对账~~（已完成；board 与产物账接线在 `runs/src/host.ts`，`wh_spawn` 的 MCP 桥留到 6）
5. ~~job object 句柄：原生绑定、`spawn` 即建 job、`killTree()` 一律 `TerminateJobObject`~~（已完成；无绑定降级 `taskkill /T`）
6. ~~executor-acp：`session/new`、`set_mode` 权限档、`request_permission` 策略回调、`session/cancel`、`session/load`、usage 记账、`wh_spawn` 的 MCP 桥~~（已完成；假 ACP 单测，真模型跑通留到 10）
7. ~~目录 ACL 写保护：`inbox` 只读、`out`/`work` 可写；例外清单~~（已完成；`cas`/`nodes` 父目录只读未做，例外清单靠继承权限）
8. ~~调度器 + 状态机：ready、失败传播、attempt、闸门暂停/恢复~~（已完成；`runs/src/schedule.ts`，单循环推进，无 attempt）
9. ~~board CLI：`run` / `board` / `trace --show pack` / `resume`~~（已完成；含 `--input` 载 CAS、`--provider`、闸门 TTY 询问 / `--yes` 放行）
10. ~~运行期宿主节点：`join`/`tool` 拼 inbox 写 summary、`launchSpawned` 把子节点挂进同一调度器、cancel 回传终态~~（已完成；`join`/`tool` 零 token、不占会话）
11. ~~参考图跑通~~（已完成；真模型下参考图连跑 3 次全 `succeeded`，`web` 产物只有 `summary.md`，`inbox` 在 run 中被 ACL 拒写）

M2（ADR-0008）。顺序即依赖：没有版本寻址就谈不上继承，没有 diff 就没有迁移对账，没有冻结包就没有回归。

12. ADR-0008 落文档 + 本表续写（已完成，纯文档）
13. ~~schema 表化：`packages/graph/src/schema/v1.ts` 单一来源、`graph schema [--json]`、`docs/graph-schema.md` 由脚本生成、覆盖率测试（每个字段必须有规则或标为透传）；shape/structure 改从表取~~（已完成；75 条字段各带校验方，9 条透传都写了理由，CI 加 `schema:check` 防文档漂移）
14. ~~版本寻址：`<id>@<N>`、缺省取最高版、`graph next`（pin + 迁移存根）/`--repin`、`extends-pin-drift`、board `run-start` 记 `graphSha`；`graphFile()` 不再硬编 `v1.yaml`~~（已完成；合并按 key 深合并、数组整体替换、`nodes` 按 id，合并后全规则重跑，临时文档行号会退化到最近锚点，溯源归 15）
15. ~~`extends` 合并 + 溯源定位 + `graph show`：`removed: true`、按 key 深合并、数组整体替换、合并后全规则重跑、findings 定位回原文件~~（已完成；findings 按来源文件与行号落点，缺失字段退到最近锚点；`show` 打印来源表）
16. ~~diff 引擎 + `graph diff <a> <b>`：三层分类、`--json`、有差异退出码 1~~（已完成；键序不参与判等，`items[].path` 就是迁移条目的路径）
17. ~~迁移校验：`v<N>.migration.yaml` 规则域 `migration`，与 16 共用引擎；不重、不漏、不重写、rom/to 接上下版、kind 匹配、
18. ~~fixture：`fixtures record` 从真跑冻输入字节，`fixtures check` 核哈希，单节点 256 KB/24 文件上限~~（已完成；产物清单只记不比，输入边变化报 `fixture-stale`）
19. ~~fixture：`fixtures record`（从真跑 run 拷字节）、`fixtures check`（哈希、孤儿、输入边漂移）~~（已完成，随 18 一并落地）
20. ~~回归：`SchedulerOptions.frozen`、`regression <id>@<N>`（复用 `commitOutputs` 比对、报告、`--require-all`、`--jobs`）~~（已完成；每个 fixture 一个新 run、摘掉节点间依赖，旧产物清单只记不比，缺/坏/孤立 fixture 记提示）
21. ~~参考图 v1→v2 真机验收 + `docs/graph-versioning.md` + CI 接线（`verify` 内按改动面跑、`graph-gate-check.mjs` 自证）~~（已完成；本机真跑录 fixture 后回归全绿，`graph-regression.mjs` 按改动面跑、缺 secret 降级告警 —— 托管 runner 到不了内网，等 self-hosted 再摘告警）

约束：

- 4 之前不写执行器；6 之前不接真模型。
- 降权靠 `mode`，围栏靠 job，写保护靠 ACL —— 三者都不许用提示词代替。
- 每件都必须能在**非 git 目录**下从零跑一次。
- `share: level` 最后做，它要在已经只读的墙上开洞。
- 12 之后一次只合一件：版本链、diff、迁移、回归各自能单独回滚。
- 15 的 `graph show` 与合并同批：没有 show，深合并就是黑盒，不许只合合并。
- 回归比对只看契约，不许引入"文字必须一样"的断言；要查文字就用 fixture 的 `must_contain`，逐条写明。

## M2.5 模型连接表（ADR-0009）

图里只写逻辑名字，地址与 key 只在连接表里；换环境换表，图不动。

22. ~~连接表读写：`packages/kernel/src/connections.ts`（加载、字段校验、`--provider` 单条目糖、来源合并去重）、`--connections`/`WH_CONNECTIONS`、运行期按节点解析并 fail-fast、`SchedulerOptions.models` 与动态子节点继承、执行器只写当前模型那一条 provider 块。DSL 不动，行为等价改造前~~（已完成）
23. ~~DSL 字段：`node.model` / `graph.defaultModel`、规则 `model/shape|missing|not-agent`、`DIFF_KINDS.model` 与迁移对账、schema 文档重生成、`graph new` 样例~~（已完成，兼补 `{ removed: true }` 删字段）
24. ~~fixture 记 `model` 作溯源、回归按当前绑定并记 `fixture-model-drift`、CI 改 `WH_CONNECTIONS_JSON`、`probe-net.yml` 跟表、`graph-gate-check.mjs` 加"坏连接名被拒"~~（已完成）
25. ~~`_reference` 升 v3（节点带绑定）、文档收口（ADR 索引、`graph-lint`、`graph-versioning`、roadmap 勾）~~（已完成；v3 用 `deep/deepseek-v4-pro` 与 `local/deepseek-v4-pro` 两个连接名，本机真模型回归连跑两次全绿）

M2.5 约束：

- 名字是逻辑槽位，不是模型名：换表不改图，改节点上的名字才升版。
- 校验分两层：lint 只验形状，连接存在性与模型可用性在运行期一次列全后拒绝。
- 只写当前模型那一条 provider 块，别的连接的 key 不外溢。
- 它不解决托管 runner 到不了内网，别把"多连接"写成"CI 能真跑"。

## M3 自动化（ADR-0010）

触发只投递，执行只有 `runGraph` 一条路；队列在 `data/queue/`，与 `runs/`、`cas/` 平级。

26. ~~ADR-0010 落文档 + 本表续写 + roadmap 口径（纯文档，草案待批）~~（已完成）
27. ~~`trigger` 严格校验：cron 段数与时区、`at` 必须是带偏移的真实时间（已过去告警）、`watch` glob 与根、`webhook` 路径形状、`manual` 不动；坏触发在 lint 阶段红~~（已完成；`webhook` 路径跨图唯一留给 daemon 加载时判，lint 只管形状）
28. ~~队列存储与状态机：`entries/<id>/entry.json` + 只追加 `events.jsonl`、顶层目录即状态、`seen` 去重索引与 TTL、ULID、原子 rename；`queue list/show` 与 `--once`~~（已完成；`--once` 依赖认领循环，挪到 29；本步另有 `queue add` 供手工入队，入参暂时只是文本，CAS 快照在 30）
29. ~~daemon 骨架：单实例锁、认领循环、`--jobs`、同图串行、闸门自动放行并把说明进通知；`run` 路径零改动~~（已完成；通知出口本体在 33，现在放行只写日志；`queue retry` 一并接上）
30. ~~触发源：cron / at / watch 轮询与去抖 / webhook 回环 + HMAC / `run-finished` 事件；入队即把输入快照进 CAS，非法输入 `enqueue-invalid`~~（已完成；只跑每个图 id 的最高版，跨图 webhook 路径与 watch 第二必填入参在 daemon 启动时拒，睡眠跳过的 cron 槽记 `skippedSlots`，`--once` 先补投再排干）
31. ~~重试与总闸：可重试失败 `1m/5m/15m` 退避、最多 3 次、死信与 `queue retry`；条目墙钟 `budget.wallMs + 60s` 到点掐整跑~~（已完成；可重试码是白名单，`WH_BACKOFF_MS` 可改间隔，墙钟记 `budget-exceeded` 且不重试）
32. ~~恢复与清扫：清 `tmp/`、孤儿进程与残留 staging 核对（`claimed`/`running` 记 `interrupted` 与 SIGINT/SIGTERM 收尾已在 29）~~（已完成；接管按重试策略回 `pending` 或落死信，过期 `seen` 顺手清，staging 只计数不删）
33. ~~通知出口（桌面 + 一个 IM webhook，终态才发、失败不改判定）、边界用例（重复投递、时钟回拨、watch 溢出）、加速浸泡 ≥2 小时、文档与验收收口~~（已完成；通知只走终态、失败只留日志，边界用例进单测，浸泡结果记在 roadmap）

M3 约束：

- `manual` 路径不依赖 daemon，`harness run` 行为不许变。
- 触发源不直接起 run；一切经过队列与状态机。
- 默认只绑 `127.0.0.1`、`--jobs 1`、同图串行；对外靠反代。
- 重启不自动续跑 `running`，统一记 `interrupted`，续跑由人或 `queue retry` 决定。
- 通知失败不改 run 判定；载荷不带连接表与 key。
- 验收降级：机器常开（使用者保证），只验 `kill -9` 重启，**断电/重启自愈不验**、7 天浸泡压成 ≥2 小时加速浸泡，明写在 roadmap。

M4 ����� skill��ADR-0011���������嵥��У�飬���ж�����װ�����й���ע�����װ�ز�����㡣

34. ADR-0011 ���ĵ� + ������д + roadmap �ھ������ĵ����ݰ�������
35. ����� skill ���嵥/��/Ŀ¼��ϣ/��ԴУ�飺`plugin|skill install|list|remove`��`lock.json` ԭ��д��`latest` ��Ư�ƾ�װ
36. ��������������� ctx��`ctx.tools` ע��������� 5 �볬ʱ�����ϼ����� `10 ���� 3 ��` �۶ϡ�`plugin list` ��ʵ״̬
37. �����棺MCP `tools/list` / `tools/call` �� `contract.tools` ��������`tool` �ڵ㰴 `<plugin>.<tool>` �ɷ������ߵ��� 60 ��Ӳ��
38. skill ע���� lint��`skills` �ڵ��ֶΡ�`SKILL.md` frontmatter У�顢ִ���� `skills.paths`��`skillSetSha` �� `run-start`������ lint ����
39. �ȼ��ء�ж�ز������ԡ�`wh_plugin`/`wh_skill` ��װ�����գ��� dsh ��״̬�ھ������Ϊ�գ�

M4 插件与 skill（ADR-0011）。先有清单与校验，才有东西可装；先有工具注册表，装载才有落点。

34. ~~ADR-0011 落文档 + 本表续写 + roadmap 口径（纯文档，已批 2026-12-14）~~（已完成）
35. ~~插件与 skill 的清单/锁/目录哈希/来源校验：`plugin|skill install|list|remove`、`lock.json` 原子写、`latest` 与漂移拒装~~（已完成；`list` 重算哈希报 `drift`/`residue`，同源同哈希不重复拷）
36. ~~插件宿主：独立子 ctx、`ctx.tools` 注册表、激活 5 秒超时、故障计数与 `10 分钟 3 次` 熔断、`plugin list` 诚实状态~~（已完成；工具面必须与清单完全一致，外部取消不算故障，卸载等 2 s 就放手；热加载留 39）
37. ~~工具面：MCP `tools/list` / `tools/call` 按 `contract.tools` 白名单、`tool` 节点按 `<plugin>.<tool>` 派发、工具调用 60 秒超时~~（已完成；60 秒是 manifest `timeoutMs` 的缺省值，可配到 300 s）
38. ~~skill 注入与 lint：`skills` 节点字段、`SKILL.md` frontmatter 校验、执行器 `skills.paths`、`skillSetSha` 进 `run-start`、四条 lint 规则~~（已完成；`skills` 数组形式，`SkillRef` 直接带绝对目录，解析全在起会话前，`pending → failed` 留给这类前置失败）
39. ~~热加载、卸载残留断言、`wh_plugin`/`wh_skill` 自装、验收（含 dsh 包状态口径与残留为空）~~（已完成；`wh_*` 常开且不占 `contract.tools`，有宿主才就地装/卸，CLI 没有宿主只报文件层，`pluginSetSha` 进 `run-start`；真 dsh 包与真模型仍待验收）

M4 约束：

- 插件只拿子 ctx，看不见执行器、调度器、board；一切副作用挂在 fiber 上。
- 工具只碰 `work`/`inbox`/`out` 三个目录；返回文本 ≤ 64 KB。
- 权限是声明式审计，不写成沙箱；dsh 插件只承诺装载与状态，不承诺功能。
- `latest`、范围符、带目录哈希不符一律拒装；卸载残留报 `residue`，不静默。
- 一次 run 内工具面不变，新工具要下一个节点才出现。

## 平台收紧：只做 Windows（ADR-0002 §4，纯代码，先于下一次打包验收）

口径已写进 ADR-0002 / `distribution.md` / `ci/README.md`；下面是把代码对齐，**不再扩大能力**。

40. ~~`packages/platform/src/matrix.ts` 只保留 `win32-x64` 为支持项：表里其余三个 key 留着但标 `deferred`，`assertSupported` 对它们抛 `unsupported-platform` 并列出 `win32-x64`；`supportedKeys()` 只回 `win32-x64`；`doctor` 对暂缓平台给一行原因而不是红；`scripts/package.mjs` 的 `PLATFORMS` 收成单条（Node 件与 `opencode-ai` 的 `--os/--cpu` 跟着写死）；`.github/workflows/ci.yml` 的 `package` matrix 收到 `windows-latest`；`docs/distribution.md` 与 `roadmap` 里"待第 40 件"的过程态括注一并摘掉。验收：win32-x64 上 `boot`/`doctor`/`run` 照常；单测伪造 `process.platform/arch` 得到 `unsupported-platform`；`node scripts/package.mjs --platform linux-x64` 报"不在支持矩阵"；PR 上只剩一个 `package (windows-latest)`。~~（已完成；`requireKey`+`isDeferred`、`report` 对暂缓平台给原因与设计值不抛、`package.mjs` 单条 `PLATFORMS` + 暂缓名单、`package` job 单腿、`release` 去掉 `*.tar.gz`；过程态括注已摘）

约束：

- 不删 Linux 代码路径，只把它降为"暂缓"，将来恢复时增量补真机验收。
- `verify` 双平台测试腿不动（required check 不动规则集）。
- 不得在文档里把暂缓平台写成"可用"或"即将支持"。

41. 暂缓平台仍可跑只读命令（补 40 的遗留：`assertSupported` 对暂缓平台一律抛，把 ubuntu 测试腿的 `graph lint` / `boot` 也打红）：`matrix.assertSupported` 对暂缓平台只放行 `cli`、其余能力抛 `UnsupportedFeatureError` 并说清「暂缓」；`cli.ts` 的 `preAction` 只对起执行面的命令（`run` / `resume` / `daemon` / `regression`）断言沙箱 + 执行器，其余命令只断言 `cli`。验收：单测伪造平台 —— `['cli']` 通过、`['sandbox.bash']` 抛；ubuntu 腿的 `graph lint` / `boot` 转绿。（2026-12-16，PR-1）
