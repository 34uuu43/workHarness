# 待建部件

按依赖序，一次只做一件；做完即跑验收，不绿不往下。**顺序以本表为准，roadmap 只管里程碑归属。**

1. ~~graph：YAML 解析、深度、lint 六条~~（已完成）
2. ~~runs：pack 物化/冻结、CAS、brief、收产物、board~~（已完成；inbox 真只读未做）
3. executor-acp：进程池、`session/new`、`set_mode` 权限档、`request_permission` 策略回调、`session/cancel`、`session/load`、usage 记账
4. sandbox：inbox 只读挂载 + work 围栏 + 预算 kill（I2）
5. 状态机 + 调度器：ready 计算、失败传播、attempt 与重跑、闸门暂停/恢复
6. board CLI：`run` / `board` / `trace --show pack` / `resume`
7. 参考图跑通

约束：

- 3 之前不接真模型（4 之前先把链路用桩跑通）。
- 权限档与深度降权由 3 的 `set_mode` 承担，不许靠提示词。
- 每件都必须能在非 git 目录下从零跑一次。
