# ADR-0002 分发形态与平台矩阵

- 状态：**已采纳**（2026-12-09）
- 前置：ADR-0001

## 1. 问题

需要"一个安装包"，主要部署 Windows，少量 linux-x64 / linux-arm64（仅 CLI，codex 形态）。Cordis 的插件是**运行时从磁盘加载的 npm 包**，插件树可变，"单文件二进制"因此不是天然选项。要定：运行时怎么带、包怎么出、哪些平台砍功能、CI 怎么出件。

## 2. 事实

- opencode 有 win32-x64 / linux-x64 / linux-arm64 预编译二进制（`opencode-ai@1.19.6` 的 optionalDependencies），三条目标线都能跑，无需编译。
- `node-addon-require-builtin` 有上述三平台 NAPI 预编译件，但原生件不能塞进单文件二进制后被凭空 require，必须随目录以文件形式存在。
- Cordis 插件安装走 pnpm（dsh 的 `dsh plugin add` 就是转发 pnpm）——**部署目录必须可写**，否则插件装不上。

## 3. 备选

| 方案 | 判 | 说明 |
| --- | --- | --- |
| 单文件二进制（bun compile / node SEA） | 否 | 与运行时可写插件目录冲突；NAPI 件要外挂；收益只是"看起来干净" |
| 只发 npm 包，`npx` 运行 | 否 | 目标机可能无 Node；Windows 无平滑升级与开始菜单 |
| **目录式应用 + 平台安装器**（采纳） | 是 | `app/`（自带 runtime + 依赖）+ `data/`（可写：插件、run、台账）+ `harness` 入口 |
| 容器镜像 | 部分 | 只作为 Linux 服务器可选产物，不作主路径（Windows 无原生容器） |

## 4. 决策

1. **分发单位是目录**：`app/` 只读、`data/` 可写，二者分离。升级只换 `app/`，`data/` 不动。
2. **自带运行时**：随包携带对应平台官方 Node 22 LTS 二进制，目标机零前置依赖。
3. **Windows**：NSIS 安装器（当前用户级安装，免管理员），提供开始菜单项、`harness` 进 PATH、卸载器保留 `data/` 选项。
4. **Linux**：`tar.gz`（含 `harness` 启动脚本）+ 可选 `.deb`，systemd user unit 用于 M3 自动化。仅 CLI，不出 TUI 之外的界面。
5. **平台功能矩阵**：

   | 能力 | win-x64 | win-arm64 | linux-x64 | linux-arm64 |
   | --- | --- | --- | --- | --- |
   | CLI / ACP | ✅ | ✅ | ✅ | ✅ |
   | TUI | ✅ | ✅ | ⚠️ 仅 CLI 模式 | ⚠️ 仅 CLI 模式 |
   | Web UI | ✅ | ✅ | ✅ | ✅ |
   | `opencode-acp` 执行器 | ✅ | ✅ | ✅ | ✅ |
   | `dsh-native` 执行器 | ✅ | ⚠️ 需验预编译件 | ✅ | ❌ 默认关 |
   | pwsh 围栏 | ✅ | ✅ | ➖ | ➖ |
   | bash/systemd 围栏 | ➖ | ➖ | ✅ | ✅ |

6. **CI 出件矩阵**：`windows-latest`、`ubuntu-latest`、`ubuntu-24.04-arm`。tag 触发，产物签名（Windows Authenticode 可后补，先 SHA256SUMS + 校验脚本）。
7. **不支持的组合要显式报错**，不静默降级：启动时按 `process.platform/arch` 校验能力表。

## 5. 后果

- 正面：零前置依赖可交付；插件可装；升级不动数据；arm64 不再需要原生工具链。
- 负面：包体大（runtime + opencode 各平台件约数百 MB）；需要为每个平台各出件；Windows 签名成本后置。
- 约束：`data/` 内的插件目录是**用户信任边界**，M4 的供应链校验必须在此落地。

## 6. 复核触发条件

bun/node 支持"可写插件目录 + 单文件"组合；或插件改为纯静态编译期集合。
