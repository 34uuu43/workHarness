# ADR-0011 插件与 skill：校验、独立 ctx、熔断、按节点注入

- 状态：**已批准**（2026-12-14）
- 日期：2026-12-14
- 前置：ADR-0001（Cordis 内核与边界）、ADR-0002（目录式应用）、ADR-0004（上下文包）、ADR-0005（执行器契约）、ADR-0007（沙箱）
- 里程碑：M4

## 1. 问题

M1–M3 把"跑什么、怎么跑、什么时候跑"做完了，但系统本身是封口的：节点只能用执行器自带的东西，图里写不出"这一跑需要哪份技能"，内核里也没有一处让人加工具。`contract.tools` 一直只是 brief 里的一行文字，`RunRequest.skills` 永远是空数组，`profile.plugins` 只打日志、什么都不装。

要兑现 R4（大量插件化扩展点）与 R5（装 skill 快速开发），缺的是四件事：

1. **装的到底是什么**：没有 manifest、没有来源、没有校验和。`data/` 是用户信任边界，谁往 `plugins/` 丢一个目录都算数，等于没有供应链。
2. **跑在哪个 ctx 里**：插件之间共享根 ctx，一个插件挂的事件、开的定时器、注册的工具，卸载时没人负责收；一个插件启动抛错会带走整棵树。
3. **节点怎么用到**：工具没有注册表，MCP 桥只硬编一个 `wh_spawn`，`tool` 节点只会把 inbox 拼成 summary，`skills` 在 schema 里没有字段。
4. **坏插件怎么办**：反复启动失败的插件每次开机都拖一遍启动，没有熔断、没有隔离标记、没有诊断入口。

## 2. 备选

- **A. 只做 opencode 插件/工具，不碰内核**：能加工具，但工具属于执行器进程，`tool` 节点、不支持工具的算力、跨执行器复用都落不了地；opencode 一升级，工具面跟着抖。
- **B. 整体接 dsh 的产品插件体系**（`dsh-tools` + `dsh-agent` + `dsh-session` 一大串）：能力强，但要把 `ctx.agents`、`ctx.sessions`、`ctx.systemPrompt` 等一整套 dsh 服务搬到自家树里，插件才真能被这些服务激活，等于在 M4 里再塞半个 M5。
- **C. 自建薄插件宿主**（采纳）：manifest + 校验 + 每插件一个子 ctx + 自有工具注册表，工具经 MCP 桥给节点、`tool` 节点在宿主直接调。dsh 插件按"能装、状态诚实"兼容，不承诺功能。

C 的成本是工具 API 得自己定；换来的是工具面归我们、卸载可断言、跟执行器解耦。Cordis 已经提供 fiber、`ctx.effect()`、`inject`、状态事件，宿主只需在其上套策略，不用自己写生命周期。

## 3. 决策

### 3.1 形态与目录

插件是目录，不是单文件：`data/plugins/<name>/`，入口在 manifest 里。skill 是 `SKILL.md` 目录：`data/skills/<name>/`。两者都在安装根内、`data/` 之下，不写进仓库的 `graphs/`。

- 名字 `^[a-z0-9][a-z0-9-]*$`，≤ 40 字符；`wh` 前缀保留给宿主。skill 名字还要满足 opencode 的目录规则（目录名 = frontmatter `name`）。
- 工具名 `<plugin>.<tool>`，`^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9_-]*$`，≤ 48；MCP 面对外的名字是把 `.` 换成 `_` 的 `wh_<plugin>_<tool>`（`wh_` 前缀已是既成事实，见 `wh_spawn`）。
- 插件 manifest 固定 `plugin.json`，skill manifest 固定 `skill.json`；清单与代码同目录、一起算进目录哈希。

CLI 在 `harness plugin …` / `harness skill …` 下，`install|list|remove|enable`：安装不执行插件代码，`list` 不执行插件代码。

### 3.2 manifest 与校验

`plugin.json`：

```json
{
  "api": 1,
  "name": "echo",
  "version": "1.0.0",
  "description": "把参数原样返回，用于探针",
  "main": "index.mjs",
  "permissions": ["fs:read"],
  "timeoutMs": 60000,
  "tools": [{ "name": "echo", "description": "…", "parameters": { "type": "object" } }]
}
```

- `api` 只接受 `1`；`main` 必须是插件目录内的相对路径、后缀 `.js`/`.mjs`，装载前先按 `lock.json` 的 `treeSha` 核对整目录。
- `tools` 是**预声明**：激活后插件注册的工具必须与声明集合完全一致，多一个少一个都算激活失败。这样 `plugin list` 不执行代码就能知道工具面，也能在装载前挡下"注册了但没声明"。
- `permissions` 取值 `fs:read` / `fs:write` / `net` / `exec` / `env`。它是**声明式审计**：宿主按它决定给不给 `wh.fs` / `wh.fetch` / `wh.exec` / `wh.env` 口子，插件直接 `import 'node:fs'` 仍然拦不住（§4）。
- `timeoutMs` 是单次工具调用上限，缺省 60 000，硬顶 300 000；激活超时固定 5 000。

**校验**：安装时算整目录哈希（按相对路径排序，`path\0size\0sha256` 逐行喂进 sha256），写进 `data/plugins/lock.json` 的 `treeSha`。每次装载重算，和 `treeSha` 不一致就拒绝装载并标 `drift`，要放行必须 `plugin install <name> --allow-drift` 重钉（或 `--reset` 一并清故障）。

**来源**：`local`（绝对路径 + `treeSha`）、`npm`（`name@精确版本` + 包 integrity，解包到目录，不跑 `prepare`）。禁 `latest`：`@latest`、范围符、不带版本一律拒。只做完整性，不做签名（§4）。

两个 lock 文件都是"读—改—写临时文件—rename"；进程内串行化，不靠文件锁。

### 3.3 装载：一个插件一个 fiber

进程内装载，但每个插件**自己的 fiber**：`ctx.plugin(module, config)` 各起一个，fiber 名取插件函数名（诊断与 `getEffects()` 都带着它），宿主持有 fiber 句柄。

- 工具注册、事件监听、定时器一律经 `ctx.effect()` 或注册表自带的 disposer 挂账，`fiber.dispose()` 一次收干净。
- 激活用 `await fiber` 与 5 秒计时器赛跑，超时算故障并 `fiber.dispose()`，不阻塞开机；`internal/status` 落到 `FAILED` 也记故障。
- 插件拿到的是**代理过的 ctx**：白名单转发 `effect`/`on`/`once`/`off`/`emit`/`parallel`/`serial`/`bail`/`waterfall`/`extend`/`plugin`/`inject`/`provide`/`get`/`accessor`/`logger`/`fiber`，再加宿主给的 `tools` 与 `wh`；`ctx.executors`、调度器、board 拿不到（读到 `undefined`，测试钉住）。
- 入口契约：`Tool`/`ToolCtx` 是纯类型，放 `packages/contracts`；`PluginCtx`/`PluginModule` 要引 Cordis 类型，放 `packages/extensions`（contracts 不引 cordis）。

```ts
type PluginModule = (ctx: PluginCtx, config: Record<string, unknown>) => void | Promise<void>

interface PluginCtx {
  readonly tools: { register(tool: Tool): () => void }
  readonly log: (line: string) => void
  readonly wh: {
    readonly dataRoot: string
    readonly dir: string // 插件自己的目录；写只经 fs.write
    fs: {
      read(rel: string): Promise<Buffer>
      write(rel: string, data: string | Buffer): Promise<void>
    }
    fetch(input: string, init?: RequestInit): Promise<Response>
    exec(
      cmd: string,
      args: readonly string[],
      opts?: { cwd?: string },
    ): Promise<{ code: number; stdout: string; stderr: string }>
    env(name: string): string | undefined
  }
  // 以下转发自 fiber ctx，行为同 Cordis
  effect(
    execute: () => (() => Promise<void>) | Promise<() => Promise<void>>,
    label?: string,
  ): PromiseLike<() => Promise<void>>
  on(name: string, listener: (...args: any[]) => unknown): () => void
  off(name: string, listener: (...args: any[]) => unknown): void
  readonly fiber: { readonly state: number; getEffects(): readonly { readonly label: string }[] }
  logger: (name?: string) => {
    debug(...a: unknown[]): void
    info(...a: unknown[]): void
    warn(...a: unknown[]): void
    error(...a: unknown[]): void
  }
}
```

`wh.fs` 只落在插件自己目录内（相对路径、禁止 `..` 逃出）；没声明 `fs:read`/`fs:write` 时对应方法抛 `EACCES`（`permission-denied`）。`wh.fetch`/`wh.exec`/`wh.env` 同理按 `net`/`exec`/`env` 放行；`wh.exec` 的 cwd 缺省是插件自己的目录（工具节点给的是 `ToolCtx.paths`，要 `work` 就显式传 `cwd`）。

**dsh 兼容**：装了 dsh 包只保证"按 Cordis 插件装载"，`inject` 的服务在自家树里不存在时 Cordis 会停 `PENDING`。`plugin list` 必须把 `pending: <服务名>` 原样打出来，不许写成"已可用"。

### 3.4 工具注册表与工具面

新服务 `ctx.tools`（`packages/extensions` 的 `ToolRegistry`）：内核侧 `register(plugin, tool)`（拼全名，重名抛 `tool-conflict`）、`list()`、`get(fullName)`、`call(fullName, args, toolCtx)`、`bind(plugin, declared, timeoutMs)`。插件拿到的是 `bind` 出来的**限定版** `register(tool)`（返回 disposer）：名字不在它 manifest 的 `tools` 里直接抛 `undeclared-tool`。

工具契约（`packages/contracts`，纯类型）：

```ts
interface Tool {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown> // JSON Schema，type: object
  run(args: Record<string, unknown>, ctx: ToolCtx): Promise<string>
}
interface ToolCtx {
  readonly signal: AbortSignal
  readonly node: NodeId
  readonly paths: { readonly work: string; readonly inbox: string; readonly out: string }
  readonly log: (line: string) => void
}
interface ToolDescriptor {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
}
interface ToolHost {
  list(): readonly ToolDescriptor[]
  call(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<string>
}
```

`ToolCtx.paths` 由调用点给：`tool` 节点给自己的三个目录，agent 节点给执行器同一份 `req.paths`。**工具只在这三个目录里读写**（是约定，不是围栏）；`args` 必须是对象，返回值是文本，≤ 64 KB（超了截断并注明）。

执行器只拿 `ToolHost`（`RunCtx.tools`，可选），拿不到 `run`。面由宿主的 `toolHostFor(registry, always)` 装配并已收窄：`tool` 节点给整张面（它按名字精确挑一个），agent 节点给 `always`（内核传 `HOST_TOOLS`，即 `wh_plugin` / `wh_skill`，白名单之外常开）加上 `contract.tools` 点名的。没写 `contract.tools` 的 agent 面就只剩那两个。一个插件都没装时整张面是 `undefined`，执行器于是只挂自己的 `wh_spawn`；调度器没接 `tools` 回调（回归、单测）时同理。调度器在 `node-running` 之前取面，同一个节点整跑沿用这一份。

注册表从哪来：`run` / `resume` / `regression` 先 `boot()` 内核，把 `kernel.ctx.tools` 交给 `runGraph`，收尾 `dispose()`；`daemon` 开机时建一次，退出时 dispose。

出口两个：

- **MCP**：`tools/list` = `wh_spawn` + 常开的 `wh_plugin` / `wh_skill` + 按本节点 `contract.tools` 过滤后的插件工具。桥（`packages/executors/opencode-acp/src/bridge.ts`）从只服务 `/spawn/<token>` 扩成 `/spawn/<token>`、`GET|POST /tools/<token>`：`tools/list` 在子进程里向桥要目录，`tools/call` 把 `{ name, args }` POST 回去；目录项同时带注册表全名，子进程调用前先按拍平名换回全名。token 一次一节点，子进程 env 从 `WH_SPAWN_URL` 换成 `WH_BRIDGE_URL`（带 token 的基址，自己拼 `/spawn`、`/tools`）；目录在会话建立时按 `contract.tools` 加常开名快照，之后注册表变了也不改本次列表，抢不到快照时也只打一次父进程。
- **`tool` 节点**：`tool:` 按全名精确匹配并调用（插件工具是 `<plugin>.<tool>`，宿主工具是 `wh_plugin` / `wh_skill`），`args` 取节点 `inputs` 的已物化路径拼成 `{ inputs: [...] }`；结果写 `out/summary.md`。带 `.` 又找不到 → `tool-not-found`（不可重试）；名字里没有 `.` 又不是注册表里的全名，仍走旧的"拼 inbox 写 summary"兜底，并在日志说明。旧图里 `tool: echo` 这种不回归。`wh_plugin` / `wh_skill` 只能收到 `{ inputs }`，要带 `action` 还是得让 agent 节点调。

工具调用超时取 manifest `timeoutMs`，到点 abort 并按 `plugin-timeout` 记失败（可重试一次由调度器的普通重试负责）；跑被外部取消（墙钟/停机）只抛错、不算故障。

没写 `contract.tools` 的 agent 节点仍挂着 `wh_spawn` 与常开的 `wh_plugin` / `wh_skill`；写了才多出被点名的插件工具。常开名不受白名单收窄，`tools/list` 与 brief 都把它们单列一段（`- 名字 — 说明（白名单之外常开）`）。

### 3.5 熔断

`data/plugins/state.json` 记每个插件的故障时刻。**10 分钟内 3 次故障即 `quarantined`**，之后开机与热加载都跳过，`plugin list` 打红；`plugin enable <name> --reset` 清计数并立即重试。故障 = 激活抛出 / 激活超时 / `internal/status` 落到 `FAILED` / 工具调用抛出或超时。`drift` 单独计数，不算故障。

熔断只影响插件自己：工具从面上消失，已经在跑的会话不受影响（列表是快照）。被隔离的插件不阻塞其他插件，也不阻塞 run。

### 3.6 热加载

`fs.watch(data/plugins, …)` + 每个插件目录再各挂一个非递归 watcher（Windows 支持递归，但只靠递归在网络盘上退化成不触发；一层足够，插件目录不放嵌套工程）。300 ms 去抖，事件合并后再处理：

- `lock.json` 变了 → diff 增删改：新增装载、删除卸载、`treeSha` 变了先卸再按新哈希装。
- 子目录文件变了 → 卸 → 重算哈希 → 相同就装回，不同就重钉 `treeSha` 装回，并记一行 `drift`。
- 休眠态（`disabled` / `quarantined` / `residue`）不参与热加载。
- 退出前把 watcher 全部 `close()`。

模块导入用 `import(pathToFileURL(entry).href + '?sha=' + treeSha)` 绕开 ESM 缓存。

daemon 常驻时热加载立即生效；`harness run` 只在启动时扫一遍（进程活多久算多久）。

### 3.7 卸载与残留

`plugin remove <name>`（以及 `wh_plugin remove`）：先 `fiber.dispose()` 并当场断言——`fiber.state` 是 `DISPOSED`、`fiber.uid` 已释放、`fiber.getEffects()` 为空、注册表里没有它的工具、`internal/plugin` 之外没有挂在它 fiber 上的监听；再删目录。任一条不空就报 `residue`，lock 条目改标 `residue` 而不是删掉（目录已删，状态还在），让人看见。断言得在进程内做：CLI 的 `plugin remove` 为此起一次内核，daemon 里则用现成的宿主。

在途工具调用不等：调用拿的是自己的 `ToolCtx`，返回结果照样写；目录删了只影响下一次调用。这条写进 `plugin remove` 的输出。

### 3.8 skill

`skill.json`：

```json
{
  "name": "release-notes",
  "version": "1.0.0",
  "description": "按变更生成发布说明",
  "entry": "SKILL.md",
  "source": { "kind": "local", "path": "…" }
}
```

- `SKILL.md` 必须是入口，frontmatter 必须有 `name` 与 `description`，`name` 与目录名、manifest 三者一致；其余字段原样保留（`argument-hint`、`metadata` 等），保证同一目录复制到 `~/.config/opencode/skills/` 也能用。
- 安装、校验、来源、`latest` 规则与插件同构；锁定在 `data/skills/lock.json`，同样算目录哈希、装载前核对、漂移拒用。
- **注入**：agent 节点头 `skills: [name]` 由调度器在 `start()` 里**一次全解完**，解析成 `SkillRef{name, sha256, root}`（`root` 是解析时定下的绝对目录，执行器不必自己拼路径；`sha256` 就是 lock 里这一版）。没装、停用、隔离、lock 状态不良 → `skill-not-found`；目录不在、缺 `skill.json`、哈希不符 → `skill-drift`。都在起会话、写 `run-start` 之前，失败不烧 token。执行器把各 skill 的 `root` 写进节点自己的 `opencode.json` 的 `skills: ["<abs>", …]`（数组形式；对象 `{paths}` 形式已 deprecated），并把 `skills` 加进 `AcpExecutor.capabilities()`。skill 目录只读，节点改不了。用 `opencode debug skill` 做零 token 校验。
- **lint**：`skills` 只允许出现在 `kind: agent`（`skill/not-agent`）；元素必须是名字形状（`skill/shape`）；重复（`skill/duplicate`）；声明了却让一个没有 `skills` 能力的执行器跑（`skill/capability`）。存在性与版本在运行期查（lint 不读 `data/`）。
- 一次 run 的 skill 集合哈希（`skillSetSha`，排序去重后的 `name@sha256` 逐行再哈希）写进 `run-start`，和 `graphSha` 并列；空集合写空串的 sha256（`e3b0c442…`），不省字段，事后能复现用了哪一版。

### 3.9 agent 自装

MCP 面另给两个工具，白名单之外常开：

- `wh_plugin`：`install` / `remove` / `list`，参数 `{ action, name?, path?, spec?, allowDrift? }`
- `wh_skill`：`install` / `remove` / `list`，参数同形

节点直接调，不用 `harness` 在 PATH 上。装完写 lock，宿主热加载，**下一个节点的 `tools/list` 就能看到**。当前会话的工具面不会中途变（快照），要在同一节点里用新工具必须自己再开子节点。返回文本与其它工具同限 64 KB；单次上限 300 秒（安装要拷贝加激活）。

两个工具由 `boot()` 注册一次（`packages/extensions/src/manage.ts`），跟 `harness` 进程同寿；参数缺项、`path` 与 `spec` 同时给、名字不合法都按 `manage-args` 当场拒。有宿主时 `install` 装完就地激活，`remove` 先摘活体再删；没有宿主（单跑 CLI 子命令）只如实说"下次起会话生效"。

`plugin remove` 的断言要在进程内才做得了：CLI 的 `plugin remove` 为插件起一次内核，`wh_plugin remove` 用 daemon 自己的宿主；两者都会把残留写回 lock。skill 没有代码与 fiber，走同一条路的文件层部分。

### 3.10 审计

`plugin list` / `skill list` 打名字、版本、来源、`treeSha` 前 12 位、状态（`active` / `pending` / `disabled` / `quarantined` / `drift` / `residue`）。board 的 `run-start` 记 `pluginSetSha` 与 `skillSetSha`；`node-running` 的 `executor` 之外再加 `tools:`（本节点可用工具名，排序），这样回放能看出当时手上有什么。brief 的"工具"先单列两个常开工具，再把 `contract.tools` 展开成 `<name> — <description>`，不再只有名字。

## 4. 不承诺 / 已知洞

- **权限是声明，不是围栏**：进程内插件可以直接 `import 'node:fs'`、直接 `fetch`、直接起子进程、直接读 `process.env`，绕过 `permissions`。真隔离要 worker 或子进程，留给 M5 之后。
- **dsh 插件不保证功能可用**：只保证装载与状态诚实。要真跑 `dsh-tool-*` 得先补齐 `ctx.agents`/`ctx.sessions`，那是另一件事。
- **没有签名，只有 integrity + lock**：npm 包按 registry integrity 核对，`local` 只按安装时钉的哈希。registry 本身被投毒挡不住。
- **npm 安装不跑 `prepare` 构建**：只解包。需要构建的插件得在仓库外构建好再 `local` 装。
- **热加载是 `fs.watch`**：网络盘、容器挂载上可能不触发，退化成重启；只盯一层，不递归。
- **工具调用不受节点 ACL 保护**：工具在宿主进程里跑，`inbox` 只读对它是约定；写坏 `inbox` 不会当场报错。
- **卸载断言只看得到经 `ctx.effect()` 挂账的东西**：插件自己 `process.on()`、自己 `chdir`、自己改全局，收不回来。
- **一次 run 内工具面不变**（会话快照），见 §3.9。
- **一个恶意插件等于本机权限**，熔断只挡"老坏的"，挡不住"第一次就使坏的"；`wh_plugin` 常开也意味着任何 agent 节点都能自己装代码。

## 5. 数据布局

```
data/
  plugins/
    lock.json        # name → { version, treeSha, source, installedAt, enabled, state? }
    state.json       # name → { faults: [ts], quarantinedAt? }
    <name>/plugin.json + 入口与代码
  skills/
    lock.json
    <name>/skill.json + SKILL.md + 附带文件
```

两个目录都在安装根内；写靠 bash、`harness plugin|skill` 或 `wh_plugin`/`wh_skill`。

## 6. 后果

- 正面：扩展点归自己，工具与执行器解耦；卸载可断言、坏插件不拖垮开机；skill 有来源、有哈希、能回放；工具面在 brief 与 board 里可见。
- 负面：工具 API 与兼容层要自己维护；进程内装载意味着一个恶意插件等于本机权限；`fs.watch` 在部分文件系统上不可靠；一次 run 内不能中途换工具面。

## 7. 验收

- 装 3 个社区 dsh 包 + 3 个自写工具插件 + 2 个自写 skill：`plugin list` 对 dsh 包如实给出 `active` / `pending: <服务>`，自写插件与 skill 在真模型节点里被调通（工具返回内容进 summary，skill 的 `SKILL.md` 被模型引用）。
- 同一来源重复安装不产生第二份；改一个插件文件后 2 秒内热加载生效，`treeSha` 被重钉并记 `drift`。
- 一个故意在激活时抛错的插件连装 3 次后进 `quarantined`，重启仍不装载，`--reset` 后恢复。
- `plugin remove` 后工具面、监听、定时器都为空，目录与 lock 条目都消失（或标 `residue` 并写清哪一条残留）。
- 节点自己调 `wh_plugin install` 装一个工具插件，下一个子节点的 `tools/list` 能看到并调用成功。
- 装一个目录被改过的 skill，节点在起会话前报 `skill-drift` 且不烧 token。
- lint 四条规则各一条反例；`capabilities()` 含 `skills`。

## 8. 决策记录

| 日期       | 决策                                                                                |
| ---------- | ----------------------------------------------------------------------------------- |
| 2026-12-14 | 采纳 C：自建薄插件宿主；dsh 插件只承诺装载与状态诚实，不承诺功能                    |
| 2026-12-14 | 工具名 `<plugin>.<tool>`，MCP 面 `wh_<plugin>_<tool>`；`wh` 前缀保留给宿主          |
| 2026-12-14 | 熔断 10 分钟 3 次；激活 5 秒超时；单次工具调用 60 秒、硬顶 300 秒                   |
| 2026-12-14 | 卸载后残留即报 `residue`，不静默通过                                                |
| 2026-12-14 | 工具面按会话快照；`skills` 用 opencode 数组形式 `skills: ["<abs>"]`                 |
| 2026-12-14 | 插件入口拿白名单代理 ctx；`wh.*` 按 manifest `permissions` 放行                     |
| 2026-12-14 | `wh_plugin` / `wh_skill` 常开、不占 `contract.tools`；`pluginSetSha` 进 `run-start` |
