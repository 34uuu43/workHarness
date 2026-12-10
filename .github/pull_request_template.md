## 这一版变了什么

<!-- 一两句话。改口径的，把旧口径也写上，别让人去猜。 -->

## 为什么

<!-- 起因：真机现象、审计结论、还是补一个已知洞。贴 cli/日志片段比形容词有用。 -->

## 自查

- [ ] `pnpm run typecheck && pnpm run lint && pnpm run format && pnpm run test` 本地全绿
- [ ] 动了权限/沙箱口径的，ADR 或 `docs/architecture.md` 已同步
- [ ] 动了 graph 语法的，`harness graph lint graphs` 通过
- [ ] 新增的拒绝码 / 错误码有单测，且确实在真机上触发过一次（说明写在 roadmap 验收项里）

## 已知未做

<!-- 这次故意没做的、留了洞的。写"没有"也要写。 -->
