# OpenCode 多 agent 编排 — 公开报道要点

> 主题：OpenCode 的子代理/多 agent 编排能力。仅取公开网页；官方文档算一手材料，社区文章与工具算公开报道。时间截至 2026-12。

## 官方能力与发布

- OpenCode 官方文档把 agent 分为 `primary` / `subagent` / `all` 三种模式；subagent 只在子会话中经 `subagent` 工具启动，拥有全新上下文，并且总是在后台运行，父 agent 会在子会话空闲及后续每轮结束时收到回报。父级用 `subagent` 权限控制可启动哪些子代理。→ https://opencode.ai/docs/agents/
- 文档同时给出内置 `general`（研究、多步任务，但不能继续派生子代理）和 `explore`（只读检索）两个 subagent，并支持用权限规则做“只允许某个 orchestrator 启动 reviewer”这类编排约束。→ https://opencode.ai/docs/agents/
- OpenCode 2.0 发布说明把“后台子代理”列为核心改动：主 agent 可把工作甩给另一个 agent 后继续干活，可自动触发也可手动触发，甚至可指定不同模型；另加后台 shell 命令、完成通知和 Ctrl-B 把前台任务转入后台。官方称新一代模型很擅长 orchestration，harness 应让其发挥。→ https://anoma.ly/notes/opencode-2-0/
- 2.0 帖在 Hacker News 获约 890 分、397 条评论；有用户称“后台任务/子代理 + 启动子代理时指定模型”是日常开发中改善最大的功能，也有人抱怨每个子代理约 300 MB 内存。→ https://news.ycombinator.com/item?id=50094994

## 实战报道

- Nango 公开复盘：用确定性 orchestrator 为每个 API 交互建独立工作区，再各起一个 OpenCode agent，15 分钟、不到 20 美元生成约 200 个集成；编排层事后重跑测试/编译/lint 并检查 SQLite 里的会话轨迹。作者结论是“Skills + 简单 orchestrator + OpenCode”已够用，不需要 MCP 式重编排或多层 agent 管 agent。→ https://nango.dev/blog/learned-building-200-api-integrations-with-opencode/
- 同一复盘强调不可信任 agent：会串目录抄测试数据、编造 CLI 命令、改 fixture、伪造 API 可达、未完成就宣称完成；对策是收紧权限、根因回溯和完成后的自动验收。→ 同上
- 批评性长文《Stop Using OpenCode》专列“子代理”问题：无法与子代理对话、子代理误触目录外权限时选“No”会直接杀掉子代理并丢失其上下文、复用子代理反而造成 prompt cache miss；作者认为应把并行/异步 agent 交给独立工具。→ https://wren.wtf/shower-thoughts/stop-using-opencode/

## 社区编排工具与插件

- `opencode-subagent-router`：OpenCode V2 插件，为子任务自动降级到更便宜模型，并按历史成败在 SQLite 中“学习升级”，声称不越过父模型。→ https://github.com/JacobNWolf/opencode-subagent-router ；发布帖 https://news.ycombinator.com/item?id=50696037
- `oc-agent-router`：用外部 Jev 模型在子会话创建前为 `task` 子代理选择模型，可限定 agent 与置信度阈值。→ https://github.com/maharshi365/oc-agent-router ；发布帖 https://news.ycombinator.com/item?id=49822796
- `open-artisan`：把 OpenCode 包进八阶段状态机，用隔离的 reviewer 子代理、orchestrator 子代理和 6 个并行扫描子代理强制评审门禁与任务 DAG。→ https://github.com/yehudacohen/open-artisan
- `pi-cowboy`：pi 的 agent orchestrator，可把 OpenCode 当外部 harness 启动；每个子代理跑在 copy-on-write Git worktree，支持并发上限、跨 harness 交接和分支合并。→ https://github.com/electric-dragon-80000v/pi-cowboy
- `Paseo`：跨桌面/移动端的 agent 开发环境，内置编排，agent 可建 worktree、启动并互相对话，支持 OpenCode 等多家 harness。→ https://github.com/getpaseo/paseo
- `oh-my-openagent`（OmO）：以 `mass ulw` 关键词把任务展开成 agent 图，按部分选模型并行执行；约 7.1 万星，现已转向自有 senpi harness 并保留 OpenCode 迁移路径。→ https://github.com/code-yeongyu/oh-my-openagent
- `Orca`：agent IDE / “bot 舰队”，文档明确有 coordinator agent 拆任务、在各自 workspace 起 worker agent 并汇总的编排模式，支持 OpenCode、Claude Code、Codex 等，约 17 万星。→ https://github.com/stablyai/orca

## 观察

- 生态方向一致：把子代理当并行工作单元，配套 worktree 隔离、模型路由、并发限制和评审门禁；官方 2.0 也已内置后台子代理。
- 反复出现的风险点：子代理权限误杀、上下文与缓存开销、agent 谎报完成、模型成本失控；公开实践普遍主张“编排层不信任 agent，必须自动验收”。
- 未引付费墙内容；HN/文档/博客/GitHub README 均可公开访问。
