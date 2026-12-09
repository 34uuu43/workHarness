# 图静态检查（`harness graph lint`）

先把"包可信"变成可静态验证的：`inbox` 里能出现的东西，必须先是声明出来的。
检查不联网、不执行，0.2 秒内跑完，CI 里是硬门槛。

## 规则

| code                                                                      | 级别  | 拦什么                                     |
| ------------------------------------------------------------------------- | ----- | ------------------------------------------ |
| `unknown-field`                                                           | error | 拼错字段名。宁可报错不静默丢字段           |
| `bad-id` / `dup-id` / `dup-input`                                         | error | id 非 slug / 重复                          |
| `not-object` / `missing-field` / `bad-version` / `bad-schema`             | error | 图头字段缺失或类型错                       |
| `bad-trigger` / `empty-trigger`                                           | error | 触发器非法或缺参数                         |
| `bad-concurrency` / `bad-on-failure` / `bad-budget`                       | error | 并发、失败策略、预算非法                   |
| `no-nodes` / `too-many-nodes`                                             | error | 空图 / 静态节点已超 500                    |
| `node-budget-tight`                                                       | warn  | 静态节点超 100，审阅开始变贵               |
| `session-budget-high`                                                     | warn  | 并发会话超本机默认 4                       |
| `unknown-parent` / `self-parent` / `cycle` / `too-deep`                   | error | 父子关系坏 / 超过深度 4                    |
| `unknown-need` / `self-need` / `need-parent`                              | error | needs 指向不存在、指向自己、漏掉直系父节点 |
| `missing-contract` / `empty-field` / `empty-boundaries`                   | error | 契约四段缺失                               |
| `no-outputs` / `no-summary` / `bad-path` / `dup-path`                     | error | 产物缺失、没有 summary.md、路径逃出 out/   |
| `no-executor` / `no-tool` / `bad-gate` / `bad-share`                      | error | 节点缺执行器或工具、闸门非法               |
| `unknown-graph-input` / `unknown-node` / `undeclared-path` / `not-needed` | error | 输入边指向不存在的东西，或没在 needs 点名  |
| `join-too-few`                                                            | error | join 少于两条节点输入                      |
| `alias-collision` / `too-many-files` / `too-many-bytes`                   | error | 落点重名、包超 24 文件或 256 KB            |
| `mention-not-packed`                                                      | warn  | 契约提到 `inbox/x` 但没递进来              |
| `packed-not-mentioned`                                                    | warn  | 递进来了但正文没提                         |
| `alias-derived`                                                           | warn  | 多条输入没写 `as`，静态期无法查冲突        |

error 阻塞合入；warn 只打印。

## 用法

```bash
harness graph new my-graph            # 生成 graphs/my-graph/v1.yaml
harness graph lint                    # 检查 graphs/ 下全部
harness graph lint some/v1.yaml       # 检查单文件
harness graph lint --json             # 给 CI 消费
harness graph check graphs/x/v1.yaml  # 可编译即打印节点树
```

## 边界

- 尺寸是估算：静态期没有真实文件，按上游 `outputs[].maxBytes` 累加，没写就用 32 KB 估。估算值写进 finding 的 `detail`，不假装精确。
- 文本层是启发式，只告警。真正"给少了"要到运行时 `harness trace --show pack` 才看得清。
- 行号由 YAML AST 定位；路径走不到时退回最近已知位置，可以偏，但不会编造。
