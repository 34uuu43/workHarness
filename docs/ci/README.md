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

## 自己被卡住时怎么松

```powershell
# 临时降级成只观察，不拦
gh api -X PATCH repos/34uuu43/workHarness/rulesets/<id> -f enforcement=evaluate
# 或整个摘掉，修完再打
gh api -X DELETE repos/34uuu43/workHarness/rulesets/<id>
```

## 什么时候才算真生效

不是 `POST` 返回 201 就算。要实推一次 `main` 看它报 `GH006`/`protected branch`，再从分支开 PR 看双绿后合并通过 —— 两边都走通才算数，别只看网页上那个绿勾。
