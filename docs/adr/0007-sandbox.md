# ADR-0007 沙箱：进程围栏 + 写保护（I2）

- 状态：**已采纳**（2026-12-09 批准，沙箱包已落地；**只实现 Windows**，Linux 暂缓）
- 日期：2026-12-09
- 前置：ADR-0004、ADR-0005、ADR-0006
- 依据：`docs/spikes/0001`（bash 一律绕得过权限闸门）

## 1. 问题

I1（`external_directory` 回调）只挡 read/write 工具。bash 是完整逃逸口：实测 `external_directory: 'deny'` 下 `echo hi > ../x` 照样写成，`Get-Content 任意绝对路径` 照样读。

所以只要节点有 bash（多数节点都需要），"看不见兄弟"就是空话。要真兑现，只能往进程和文件系统这一层下沉。

## 2. 先澄清 I2 到底买什么

**I2 = 写保护 + 进程围栏。它不买读隔离。**

这一点必须写死，否则又是一轮"文档说谎"：

| 目标                              | I1  | I2                |
| --------------------------------- | --- | ----------------- |
| 别人写不进我的 `out/`             | ❌  | ✅                |
| 我改不了 `inbox/`（自己或别人的） | ❌  | ✅                |
| 跨节点写坏对方的产物              | ❌  | ✅                |
| 在 `nodes/` 里伪造 sibling 节点   | ❌  | ✅                |
| 往 `cas/` 里塞自己的文件          | ❌  | ✅                |
| 内存/进程数硬顶，CPU 时间不设     | ❌  | ✅（CPU 靠墙钟）  |
| 超时/崩溃留一窝子进程             | ❌  | ✅                |
| 读别人的文件（bash `cat ../x`）   | ❌  | ❌（越界，见 §6） |

读隔离要等目录视图（junction 白名单），那是另一件事，见 §6。

## 3. Windows 落地

### 3.1 进程围栏（job object）

实现：`packages/sandbox/native/winjob.cc`（Node-API 绑定），TS 侧 `fence.ts`。

- 每个节点一个 Job Object，创建即设：

  | 限制                                          | 值                                       | 现状                        |
  | --------------------------------------------- | ---------------------------------------- | --------------------------- |
  | `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`          | 开                                       | 已设                        |
  | `JOB_OBJECT_LIMIT_JOB_MEMORY`                 | 常量 1 GiB（`MEMORY_BYTES`，暂不吃预算） | 已设（另设 PROCESS_MEMORY） |
  | `JOB_OBJECT_LIMIT_ACTIVE_PROCESS`             | 16                                       | 已设                        |
  | `JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION` | 开                                       | 已设                        |
  | `JOB_OBJECT_UILIMIT_HANDLES`                  | 开                                       | **未设**                    |

墙钟不设 job 时间上限，由调度器定时 `cancel` + `terminate` 兜：job 的 user-time 是 CPU 时间，不是墙钟，会误伤等 IO 的节点。

- acp 进程 spawn 后立刻 `AssignProcessToJobObject`，整棵子树被自动收编。
- 结束/失败/超时/取消一律 `TerminateJobObject`，**不靠 `child.kill()`**（kill 只杀一个）。
- 围栏由**执行器**按节点持有（`AcpExecutor.#fences`），节点跑完 `close()`，取消走 `kill()`；调度器只管在超时时发 `cancel`。

**实现备注（踩过的）**：

- 没有原生绑定时降级成 `taskkill /T /F`，只有"不留孤儿"这一条，没有内存/进程数上限。`fenceCapability()` 返回 `'taskkill'` 就是在说这件事，别当成功。
- `AssignProcessToJobObject` 在进程已经属于一个不允许嵌套的 job 时会 `ERROR_ACCESS_DENIED`（某些 CI）。现在它会冒成节点失败（`executor-spawn-failed`），**没有**静默降级；单独记一条 board 事件还没接。
- 编译期坑：VS2026 只有 `node-gyp >= 13` 认得出；源文件是 UTF-8 而控制台是 CP936 时，中文注释会把编译打坏，`binding.gyp` 里必须带 `/utf-8`。

### 3.2 写保护（ACL）

目录权限按节点一次性设置，`icacls` 走 SID 而不是用户名：

| 目录               | ACE                                                       | 现状                            |
| ------------------ | --------------------------------------------------------- | ------------------------------- |
| `nodes/<id>/inbox` | `(OI)(CI)(DENY)(WD,AD,DC)` 给当前用户 —— 内容不可改不可加 | 已接（`readOnly`）              |
| `nodes/<id>/out`   | `(OI)(CI)(M)` 允许（可写），收完产物再改 `DENY` 冻上      | 已接（`writable` → `readOnly`） |
| `nodes/<id>/work`  | 同 `out`                                                  | 已接（`writable`）              |
| `nodes/`（父）     | `(DENY)(WD,AD,DC)`，**不带继承位**：只在里面建不了条目    | 已接（`seal`，run 期间）        |
| `cas/`             | 同上；写 CAS 是宿主的活，agent 一份也不该塞进来           | 已接（`seal`，run 期间）        |

父目录的 DENY 不继承是刻意的：`nodes/web/` 既是节点目录又是它子节点的父目录，继承下去宿主自己就建不了 `nodes/web/<child>`。宿主需要写明时走 `withWritableDir()` 开一个串行的短窗口（先 `unseal`、写完立刻 `seal`），窗口只在建节点目录和写 CAS 时出现。

**坑（必须写进实现备注）**：ACL 求值 DENY 优先于 ALLOW，且继承的 DENY 会压过子目录的显式 ALLOW。所以：

- `inbox` 上的 DENY 用**继承标记在 inbox 本身**，不加到 `nodes/`，否则 `out/` 会被一起锁死。
- 要放行某条，只能在**同一层**写 ALLOW 且保证没有上层的 DENY；跨层"父 deny 子 allow"不管用。
- `icacls` 传裸 SID 会报"账户名与安全标识间无任何映射"，**必须带 `*` 前缀**（`*S-1-5-...:(OI)(CI)(WD,AD,DC)`）。
- 只读要 `DENY(WD,AD,DC)` 而不是 `DENY(F)`：`F` 连删除和改属性一起 deny，宿主自己收产物都收不了。
- 顺序是**先物化再上锁**：ACL 一上，`inbox` 立刻写不进，包括宿主。
- 归档/拷机前 `icacls <runDir> /reset /t`，否则目标机没有同一 SID 会权限错乱。

### 3.3 必须开的例外

只读会把正常工具打死，下面这些不例外就跑不起来。**当前实现只封了 `inbox`、`cas/`、`nodes/`，`out`/`work` 显式 ALLOW，其余路径仍是继承权限**，所以这些例外是"自然成立"，不是逐条配置出来的：

- `%TEMP%`、`%LOCALAPPDATA%\opencode`：可写（缓存、LSP、日志）。
- `OPENCODE_CONFIG_DIR`：可写（会话状态要落盘）。
- `%USERPROFILE%\.gitconfig`、`node_modules/.cache`：按需只读放行。

另有一条同用户漏洞要记住：ACL 拦的是**当前用户**的写位，而 agent 的 bash 与之同用户，所以一个存心捣乱的节点可以自己 `icacls .. /grant` 把父目录解开。这挡的是"顺手写坏"，不是恶意。

## 4. Linux 落地（暂缓，仅 CLI）

随平台口径一起暂缓（ADR-0002 2026-12-14）。恢复时仍按下面的形状做，先有真机再动手。

`bwrap` 或 `unshare` + bind mount：`inbox` ro、`out`/`work` rw、`--unshare-net` 关网。节点目录必须非 git 仓库这条同样适用。行为差异进下表。

## 5. 平台差异表（Linux 一列是设计，未实现）

| 能力       | Windows（本期唯一实现）     | Linux（暂缓）        |
| ---------- | --------------------------- | -------------------- |
| 进程围栏   | Job Object（原生）          | cgroup v2            |
| 写保护     | NTFS ACL                    | bind mount ro        |
| 关网       | 见 §7，**不完整**           | `--unshare-net` 完整 |
| 失败可见度 | `TerminateJobObject` 返回码 | SIGKILL              |

## 6. 读隔离：M1 不做视图，读兄弟算越界

已定：**不建 `view/`，保持零链接。** 依据是"正常情况下节点本就不该读兄弟"——兄弟的产物要进来，走 `inputs` 复制。

于是 I2 之后仍留一个洞：bash 能 `cat` 到兄弟。处置方式是把它定性为**越界但不断言**：读到了算侥幸，读不到是正常，任何节点都不许把"读兄弟"当依赖。

将来真要收紧（节点需要探索、或存在敏感隔离），再加 `view/` + junction 白名单，届时需改这条 ADR。`share: level` 是例外，它本来就要求兄弟看见同一份文件。

## 7. 关网在 M1 只做到 `webfetch: deny`

Windows 上按进程关网要 WFP 或按路径的防火墙规则；`powershell.exe` 全机共用一条路径，按路径加规则会误伤并发节点。所以：

- depth ≥2：`mode` 关 `webfetch`、关 `websearch`。
- bash 里的 `curl`/`Invoke-WebRequest` **仍能出网**，记进已知洞，别写"已关网"。
- M3 再评估 WFP 或给节点注入一个死掉代理的环境变量（`HTTPS_PROXY=127.0.0.1:9`），逼直连失败。

## 8. 后果

- 正面：`inbox` 真的不可写，跨节点写坏不再可能；超时/崩溃不再留孤儿进程；内存有硬顶。
- 负面：
  - 要写原生绑定（`node-windows-job` 类）或走 napi；Linux 一套随平台暂缓。
  - 建/收 ACL 有毫秒级开销，50 节点量级可忽略，但每个节点多一轮 `icacls` 调用。
  - 残留 ACL 会让"把 run 目录拷到别的机器"后权限错乱（SID 不存在）——归档前要 `icacls /reset`。
  - 只读会持续制造"某某工具要写缓存"的失败，例外清单会长。
- 不做：网络完全隔离（§7）、读隔离视图（§6）、跨平台一致行为（差异表兜）。

## 9. 复核触发条件

例外清单超过 10 条；或出现必须关网才能跑的节点类型。
