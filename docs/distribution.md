# M1.5 分发：实施方案（草案，待拍板）

落地 ADR-0002 的「目录式应用 + 平台安装器」。**先定方案，再动代码**；验收以真机安装为准，不以"脚本能跑"为准。

## 0. 目标 / 非目标

目标：win-x64 一键装、装完能跑参考图；linux-x64 / linux-arm64 出 `tar.gz` + `harness`；升级只换 `app/`，`data/` 不动；不支持的平台/能力当场报错。

非目标：代码签名、macOS、自动更新通道、安装器里做 Web/TUI 引导（沿用 CLI）。这些留到后面，别写成"已支持"。

## 1. 布局

```
<install>/
  app/                 只读，每版整体替换
    runtime/node       随包官方 Node 22 LTS
    node_modules/      生产依赖（含 opencode-ai 与目标平台件）
    dist/              编译产物
    graphs/_reference  随包的参考图
    bin/harness.cmd    Windows 启动器
    bin/harness        Linux 启动器
  data/                可写，升级不碰
    runs/  cas/  graphs/  providers/  logs/
```

`<install>` 在 Windows 是 `%LOCALAPPDATA%\workHarness`（当前用户级，免管理员），Linux 是 `~/.local/lib/workHarness`。

## 2. 根路径解析

- 启动器负责设 `WH_HOME=<install>`；CLI 只认 `WH_HOME`，`data` 取 `WH_DATA ?? <home>/data`。
- `WH_HOME` 缺失（源码直跑）回落仓库根（`package.json` 所在目录），现有开发习惯不变。
- `WH_HOME` 指向的目录缺 `app/` 或 `data/` → `bad-home`，不猜。
- `graphs/`、`data/` 一律从 home 解析，不再吃 cwd；`--data` 仍可覆盖（测试与探针要用）。

## 3. 启动自检

`boot` / `run` / `resume` / `board` / `trace` 起手按矩阵断言本机**这件事真的需要的能力**：`cli`、`executor.opencode-acp`、本平台 `sandbox.*`（win：`job`+`acl`+`pwsh`；linux：`bash`）。平台不在矩阵 → `unsupported-platform` 并列出支持项。

`executor.dsh-native` 还没实现（M5），**不进断言**；`doctor` 额外打印「arm64 / linux 上 dsh-native 关闭」。

## 4. 打包（`scripts/package.mjs --platform <key>`）

1. 清 `out/<platform>`；`pnpm install --frozen-lockfile`、`tsc -b`。
2. `pnpm deploy --filter @wh/kernel --prod out/<platform>/app`。
3. 官方 Node 22 LTS：按平台下压缩包，比对 nodejs.org 的 `SHASUMS256.txt`，解到 `app/runtime/`。
4. opencode：`npm i --prefix out/<platform>/app opencode-ai@1.18.31 --os <os> --cpu <arch> --omit dev`，再删非目标平台的 `opencode-*` 包（体积）。
5. 拷 `graphs/_reference` → `app/graphs/_reference`。
6. 写 `app/bin/harness.cmd` / `app/bin/harness`：设 `WH_HOME`、把 `runtime` 与 `node_modules/.bin` 塞进 PATH、`exec runtime/node dist/src/cli.js "$@"`；Linux 置 0755。
7. 建 `data/` 骨架。
8. 出件：Linux `tar.gz` + `install.sh`；Windows 交给 NSIS；两者都出 `SHA256SUMS`。
9. 自检：解包后 `harness doctor` 必须过，否则打包失败。

## 5. 安装器

- **NSIS**（当前用户级）：装到 `%LOCALAPPDATA%\workHarness`，开始菜单项、PATH 追加 `bin`、卸载器**默认保留 `data/`** 并给勾选项。
- **Linux**：`install.sh` 解到 `~/.local/lib/workHarness`，`~/.local/bin/harness` 建软链，`data/` 建在 `~/.local/share/workHarness/data`（`WH_DATA` 由启动器带上）。

## 6. CI 出件

job `package`，matrix = `windows-latest` / `ubuntu-latest` / `ubuntu-24.04-arm`；tag `v*` 触发 release 汇总 artifact + `SHA256SUMS`。非 tag 的 PR 只跑打包冒烟（不发布）。

## 7. 验收（全部真机，逐条记结果）

1. 本机跑 NSIS 安装器 → 开始菜单起 `harness doctor`，全绿。
2. 首次 `harness run graphs/_reference/...`（seed 后在 `data/graphs`）跑通参考图。
3. 升级：装下一版 → `data/runs` 还在，旧 run 还能 `harness board`。
4. 卸载时选"保留 data" → 重装后 data 仍在。
5. linux-x64 容器解 `tar.gz` → `harness doctor` 通过、按矩阵打印 ACL/job 降级；参考图跑通。
6. linux-arm64 容器 → `harness doctor` 打印 dsh-native 关闭且不崩。

## 8. 已知洞（先写清楚，别事后找补）

- 无签名：Windows 首次运行会吃 SmartScreen。
- 无自动更新：升级 = 重装下一版安装包。
- Linux 没有 ACL，`inbox` 只读降级为权限位；以 root 跑会失真。
- arm64 没实机验过的项标 `needs-verify`，不按"可用"宣传。
- `data/` 里的插件目录是用户信任边界，校验在 M4 落。
