# M1.5 分发：实施记录（只做 Windows）

落地 ADR-0002 的「目录式应用 + 平台安装器」。方案先定，再动代码；验收以真机安装为准，不以「脚本能跑」为准。**平台口径：只有 `win32-x64`。**

## 0. 目标 / 非目标

目标：win32-x64 一键装、装完能跑；升级只换 `app/`，`data/` 不动；其余平台/能力当场报错。

非目标（暂缓，不是"已支持"）：linux-x64、linux-arm64、win32-arm64、代码签名、macOS、自动更新通道、安装器里做 Web/TUI 引导（沿用 CLI）。

## 1. 布局

```
<install>/
  app/                 只读，每版整体替换
    runtime/node       随包官方 Node 22 LTS（nodejs.org 压缩包 + SHASUMS256 校验）
    node_modules/      生产依赖（opencode-ai 只留 win32-x64 二进制）
    dist/              编译产物（tsc，含声明）
    bin/harness.cmd    Windows 启动器
    bin/path-user.ps1  安装/卸载时改用户 PATH
    bin/uninstall-app.ps1 卸载时带重试删 app/
    graphs/_reference  随包的参考图（首跑 seed 进 data/graphs）
  data/                可写，升级不碰
    runs/  cas/  graphs/  providers/  logs/
```

`<install>` 是 `%LOCALAPPDATA%\workHarness`（当前用户级，免管理员）。

`data/` 就在 `<install>/data`，卸载器给「保留 data」的勾选，路径只有一个概念。

## 2. 根路径解析

- 启动器设 `WH_HOME=<install>`；CLI 只认 `WH_HOME`，`data` 取 `WH_DATA ?? <home>/data`，图取 `WH_GRAPHS ?? <data>/graphs`。
- `WH_HOME` 缺失（源码直跑）回落仓库根（`package.json` 所在目录），开发习惯不变。
- `WH_HOME` 指向的目录缺 `app/` → `bad-home`，不猜。
- `graphs/`、`data/` 一律从 home 解析，不再吃 cwd；`--data` 仍可覆盖（测试与探针要用）。

## 3. 启动自检

`run` / `resume` / `daemon` / `regression` 起手断言 `cli`、`executor.opencode-acp`、`sandbox.job`、`sandbox.acl`、`sandbox.pwsh`；其余命令（`board` / `trace` / `graph` / `queue` / `plugin` / `skill` / `boot`…）只断言 `cli`。`win32-arm64` / `linux-*` 是暂缓平台：`cli` 面放行（只读 / 离线命令照常），起执行面的命令报"暂缓"；未知平台 → `unsupported-platform` 并列出支持项。

`executor.dsh-native` 还没实现（M5），**不进断言**。

## 4. 打包（`scripts/package.mjs --platform win32-x64`）

1. `pnpm install --frozen-lockfile`、`tsc -b`（`--no-install` 跳过，本地复用）。
2. `pnpm deploy --filter @wh/kernel --prod`，用 hoisted linker；`.gitignore` 会滤掉 `dist/`、`build/`、`*.node`，所以每个包都带 `files` 名单。
3. 把 `@wh/*` 的 `exports` 改成 `dist/` 产物，删掉随包的 `src`、`test`、`dist/test` 与 `pnpm-lock.yaml`。
4. 下载官方 Node 22 LTS，比对 `SHASUMS256.txt`，只留 `runtime/node`。
5. `npm i opencode-ai@1.18.31 --os win32 --cpu x64`，留 `bin/` 那份二进制，删掉平台包与 `postinstall.mjs`（省 ~170 MB）。
6. 铺 `app/graphs/_reference`，写启动器与两个 ps1 辅助脚本。
7. 建 `data/` 骨架。
8. 出件：`zip` + NSIS 安装器 + `SHA256SUMS`。
9. 自检：跑一遍装好的 `harness doctor` 和 `graph lint`，不过就打包失败。

本地实测：`app/` 257 MB，zip 90 MB，安装器 62 MB。

## 5. 安装器

- **NSIS**（当前用户级）：装到 `%LOCALAPPDATA%\workHarness`，开始菜单项、PATH 追加 `app\bin`、卸载器默认保留 `data/`（静默也默认保留）。已装过就沿用旧路径，不装两份。
- **zip**：解包直接跑 `app\bin\harness.cmd`，只用于验包与免安装场景，不做 PATH/开始菜单。

## 6. CI 出件

- `verify`：`windows-latest` + `ubuntu-latest` 双跑测试（required check 不动）。ubuntu 腿只挡路径/大小写/行尾一类问题，**不代表该平台可交付**。
- `package`：只在 `windows-latest` 上跑（workflow 里就是单腿，不是矩阵）；PR 上只验脚本、不发布；tag `v*` 由 `release` job 校验 `SHA256SUMS` 并断言 tag 与 `package.json` 版本一致后发版。
- 产物只有 `zip` + `exe`（NSIS）+ `SHA256SUMS`；`install.sh` / `tar.gz` 跟着平台一起留在 §9 的设计里。

## 7. 验收（真机逐条，2026-12-11 已走通）

Windows 本机（`win32-x64`）：

1. NSIS 静默装到临时目录 → 目录齐全，`PATH` 从 13 条变 14 条且含目标。
2. 装好的 `harness doctor` 正常（node v22.24.0、矩阵全绿），首次启动把参考图 seed 进 `data/graphs/_reference`。
3. zip 解包后直接跑 `doctor` 也正常。
4. 卸载 → `app/` 全清、开始菜单与注册表清掉、`PATH` 回到 13 条、`data/runs` 里的探针文件保留。
5. 卸载后残留只有 `data/`。

复验时的前提照旧：`inbox` 在 run 中写不进去、`data/` 能整棵删净、`harness doctor` 不带红色。

## 8. 已知洞

- 无签名：Windows 首次运行会吃 SmartScreen。
- 无自动更新：升级 = 重装下一版安装包。
- `opencode-ai` 版本钉在 `scripts/package.mjs` 里，不在 `package.json` 的 dependencies，所以 `scripts/check-locks.mjs` 看不到它；改版本得改脚本。
- **`.ps1` 必须存 UTF-8 with BOM**：`powershell.exe` 5.1 无 BOM 时按 ANSI 读，中文注释会把行尾换行吞掉，紧跟的一句赋值会并进注释，表现为 `SetEnvironmentVariable` 报「字符串的长度不能为零」。去掉 BOM 就复现。
- 卸载器先删 `app/`、被占住时改 PowerShell 重试（最多约 6 秒），仍失败的文件交给 `Delete /REBOOTOK`。
- `data/` 里的插件目录是用户信任边界，校验在 M4 落。
- 沙箱是**同用户**的：agent 能自己 `icacls /grant` 解开父目录，挡的是顺手写坏（ADR-0007 §3）。

## 9. 暂缓的平台（保留设计，不再当验收项）

- linux-x64 / linux-arm64：`tar.gz` + `install.sh`、`~/.local/lib/workHarness`、systemd user unit。WSL 里曾经跑通装/升级/`doctor`/参考图，但 Linux 上没有 ACL（`inbox` 只读只剩权限位，以 root 跑会失真），`session/set_mode` 还会偶发 `mode not found`（执行器重试 3 次兜住，别删）。恢复顺序与条件见 ADR-0002 §6，先有真机再谈产物。
- win32-arm64：只有交叉打包、从未真机安装，按「未验」对待；交叉打包现已停，恢复时照 ADR-0002 §6、先把打包参数抄回 `scripts/package.mjs`。
