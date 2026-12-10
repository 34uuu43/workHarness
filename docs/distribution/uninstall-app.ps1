# 删 app/ 目录。刚跑过的 node.exe 常被扫描器短暂占住，直接 RMDir 会漏掉它，重试几次。
param([string]$Dir)
for ($i = 0; $i -lt 8; $i++) {
  if (-not (Test-Path -LiteralPath $Dir)) { exit 0 }
  Remove-Item -LiteralPath $Dir -Recurse -Force -ErrorAction SilentlyContinue
  if (-not (Test-Path -LiteralPath $Dir)) { exit 0 }
  Start-Sleep -Milliseconds 700
}
exit 1
