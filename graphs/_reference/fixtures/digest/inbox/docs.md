# docs/ 中与「OpenCode 多 agent 编排」相关的条目

topic：OpenCode 多 agent 编排。仓库 `docs/` 里有多篇直接命中的设计材料，核心是「节点=纯函数、父节点 spawn 子节点、执行器为 opencode ACP」。按主题归并如下（路径相对仓库根）：

1. `docs/architecture.md` — 总体架构：分层（L0 执行器到 L5 界面）、上下文包、节点纯函数、运行期扩节点、调度器与会话配额、执行器接口。多 agent 编排的主文档，§2.5/§2.6 讲 spawn 与调度。
2. `docs/adr/0006-runtime-spawn.md` — 核心 ADR：运行期 `wh_spawn` 扩节点、id 规则（`<spawner>/<slug>-<n>`）、`await` 默认 true、join 全等语义、节点/会话多重硬闸、spawn 日志回放与 lint 降级。直接对应「多 agent 编排」。
3. `docs/adr/0005-executor-contract.md` — 执行器能力契约：开会话/执行/权限回调/取消/恢复/用量/回调宿主七项，opencode ACP 落点，按 depth 的权限档（`wh-node`/`wh-deep`/`wh-leaf`）。多 agent 依赖的执行层契约。
4. `docs/adr/0004-context-packet.md` — 上下文包模型：节点只能拿到父递的 `inbox`、看不见父/兄弟、契约必填、返回必蒸馏、隔离分级（I0–I2）。多 agent 之间如何传上下文。
5. `docs/adr/0003-scope-graph.md` — 执行模型选型：节点=独立会话、board 只追加、文件传上下文而非 transcript；其可见性部分被 ADR-0004 取代。多 agent 的起点动机。
6. `docs/spikes/0001-acp-capabilities.md` — opencode ACP 实测：`session/new`、`mcpServers` 回调宿主、`session/load/cancel`、~20k token 冷启动。证明运行期 spawn 可行，是多 agent 编排的事实依据。
7. `docs/adr/0001-kernel-choice.md` — 内核与执行器选型：Cordis 内核 + opencode 执行器（ACP 优先）、dsh-native 作第二执行器、多执行器路由边界规则。多 agent 的执行底座选择。
8. `docs/graph-schema.md` — 图 DSL v1：`nodes[].kind`（agent/tool/join）、`spawnedBy`、`needs`、`inputs`、`outputs`、`contract`、`gate`、预算与并发字段。编排图的字段契约。
9. `docs/adr/0007-sandbox.md` — 沙箱与隔离：job object 围栏 + NTFS 写保护 ACL，多 agent 兄弟节点写隔离的机制。
10. `docs/roadmap.md` — 里程碑：M1 运行期扩节点（`wh_spawn`、五道闸、join/tool 宿主内执行）已落地，M5 多执行器与 `routing.yaml` 规划。
11. `docs/adr/0008-graph-versioning.md` — 图版本化/迁移/回放回归，编排图可升级可回放的保障。

建议优先读 0006 → architecture §2 → 0005/0004，其余为背景与实现细节。

## 留给父节点的话
- 材料集中在 `docs/`（架构 + ADR + spike），命中充分，无需外部输入。
- 相关实现包：`packages/executors/opencode-acp`、`packages/runs`（spawn 控制器/调度器）、`packages/graph`。
- 关键结论摘要：唯一扩口为 `wh_spawn`；`await` 默认串行、并行需 `await:false` + join；只有 agent 占会话配额；失败以返回值给出以支持重试环；隔离仅为写保护（bash 仍能读兄弟/出网）。
