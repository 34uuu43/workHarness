# 分支保护（`main`）

`ruleset.json` 是仓库规则集的**唯一出处**，用 `gh api` 原样打上去，别在网页上点改完就完事 —— 改口径先改这个文件再重打。

```powershell
gh api -X POST repos/34uuu43/workHarness/rulesets --input docs/ci/ruleset.json
```

## 为什么仓库是公开的

分支保护（rulesets 和旧的 classic protection **都是**）在个人免费账号下只对公开仓库开放。私有仓库实测两条都回 403：

```
Upgrade to GitHub Pro or make this repository public to enable this feature.
```

于是选了转公开（Apache-2.0，无密钥入库）。要换回私有就得同时上 Pro，或退化成「Actions 守关任务只标红、拦不住」。

## 它在挡什么

| 规则                            | 效果                                                                                            |
| ------------------------------- | ----------------------------------------------------------------------------------------------- |
| `deletion` / `non_fast_forward` | `main` 删不掉、强推不覆盖历史                                                                   |
| `required_linear_history`       | 只收 squash / rebase，不收 merge commit                                                         |
| `pull_request`                  | 必须走 PR；0 个 reviewer（单人），但推送后旧评审自动作废、评论线程必须解掉                      |
| `required_status_checks`        | `verify (windows-latest)` 与 `verify (ubuntu-latest)` 必须双绿，且分支要先 rebase 到最新 `main` |

`bypass_actors` 故意留空：**admin 也一样走 PR**。改口径就让 `git push` 正常报错，而不是悄悄绕过去。

## 平台口径：只交付 Windows

2026-12-14 起产品平台收窄为 `win32-x64`（ADR-0002 §4）：

- `verify` 仍双平台跑测试。`verify (ubuntu-latest)` 只挡路径、大小写、行尾、Linux 分支一类问题，**不代表 ubuntu 是交付平台**，也正因为它不产出物，规则集不用改。（暂缓平台只放行 `cli` 面，`graph lint` / `boot` 冒烟在 ubuntu 腿照常跑；`run` / `resume` / `daemon` / `regression` 才拒。）
- `package` 只跑 `windows-latest`（workflow 里是单腿，不是矩阵），只出 zip + NSIS + `SHA256SUMS`；tag `v*` 才发版。
- 所以看到 ubuntu 腿全绿，不要推出"Linux 能用"；看到它红，先按测试腿处理，不要当成打包事故。
- `scripts/package.mjs --platform <其它>` 直接报"不在支持矩阵"并说明暂缓，不猜。

## 自己被卡住时怎么松

```powershell
# 临时降级成只观察，不拦
gh api -X PATCH repos/34uuu43/workHarness/rulesets/<id> -f enforcement=evaluate
# 或整个摘掉，修完再打
gh api -X DELETE repos/34uuu43/workHarness/rulesets/<id>
```

## 什么时候才算真生效

不是 `POST` 返回 201 就算。要实推一次 `main` 看它报 `GH006`/`protected branch`，再从分支开 PR 看双绿后合并通过 —— 两边都走通才算数，别只看网页上那个绿勾。

## 两个会让 CI 整片红的坑（已修，别回退）

1. **这是 SHA-256 仓库**（`.git/config` 里 `extensions.objectformat=sha256`）。`actions/checkout` 会先 `git init`，默认建出来的是 sha1 仓库，随后按 sha 取对象就报 `mismatched algorithms: client sha1; server sha256`，连 `refs/pull/*` 都拉不到。工作流里 checkout **之前**那句 `git config --global init.defaultObjectFormat sha256` 不能删。
2. **换行**：Windows runner 的 `autocrlf` 会把检出改成 CRLF，prettier 默认 `eol=lf`，于是整个仓库报格式错。`.gitattributes` 的 `* text=auto eol=lf` 就是干这个的，别删；新增文本文件不必做别的。

## 图回归的接线（M2 起）

真模型回归放在 `verify` 里跑（`verify (ubuntu-latest)` 本身就是 required check，不另动规则集），只对 `origin/main...HEAD` 改到的图逐张跑。

- `WH_CONNECTIONS_JSON`（**secret**，整张连接表原文，含 key）是前提。
- 回归不传 `--model`：跑的就是图里的绑定；表把图里同一个名字映到当前环境。`WH_MODEL` 只在手工临时改一跑时才用。
- 缺表（fork PR、dependabot）时降级为只跑确定性部分（lint、diff、迁移对账、fixture 哈希），并打 `::warning::`，不红。
- provider 在自己内网（RFC1918 私有地址），托管 runner 连不上，见下节。
- 确定性守关还得靠 `scripts/graph-gate-check.mjs`：临时目录里塞未知字段、删迁移条目、写坏模型名，断言 lint 非零退出 —— 门会不会拦，是被验过的。

### 模型连接怎么给

本地与 CI 都用**连接表**：`{ "<名字>": { baseURL | options, models, npm? } }`，形状见 [`connections.example.json`](connections.example.json)。名字是图里 `provider/model` 的前缀，地址与 key 只活在表里；本地放 `connections.json`（已 gitignore），整张表原文进 secret。

图里写 `deep/some-model` 这样的绑定，本地表可以把 `deep` 指到内网、CI 的 secret 把同名条目指到公网端点，图与迁移文件不用动。回归按当前绑定跑，fixture 里记的模型只是溯源；对不上只打 `fixture-model-drift` 提示，不拦。

只有一个连接时仍可用单条目 **provider JSON**（`name` / `baseURL` / `npm` / `models`，鉴权加 `options.apiKey`），走 `--provider`，条目名取文件里的 `name`；形状见 [`provider.example.json`](provider.example.json)。两种来源同名即错。

地址因此不进仓库，只活在 secret 的 `baseURL` 里。示例文件里的 `<内网地址>` / `<模型名>` 是占位。

### runner 得先能到 provider

本项目的 provider 是自建、跑在内网私有网段（`10/8`、`172.16/12`、`192.168/16` 之一），**托管 runner 到不了**。2026-12-10 用 `.github/workflows/probe-net.yml` 在 `ubuntu-latest` 实测：`tcp 不通`、`curl: (28) Connection timed out after 8002 milliseconds`、`http=000`；同一地址本机 `curl` 是 `http=200` —— 本机能连通 ≠ CI 能连通。

探针吃上面那份 secret，真发一次 `/chat/completions`，所以它探的是"这条链路通不通"，不是"IP 是否可达"：

```powershell
gh workflow run probe-net.yml
```

按推荐序（理由见 ADR-0008 §3.7）：自托管 runner → 公网隧道 → 换公网端点。接回归前先跑一次探针，别靠推断。
