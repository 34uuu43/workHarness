# 必须存成 UTF-8 with BOM：powershell.exe 5.1 无 BOM 时按 ANSI 读，
# 中文注释会把行尾换行吞掉，下面第一行赋值会并进注释里。
param([string]$Dir, [switch]$Remove)
# 只动当前用户的 Path；给安装器与卸载器共用。
$key = 'Path'
$current = [Environment]::GetEnvironmentVariable($key, 'User')
if ($null -eq $current) { $current = '' }
$trimmed = $Dir.TrimEnd('\')
$parts = @($current -split ';' | Where-Object { $_ -and $_.TrimEnd('\') -ne $trimmed })
if (-not $Remove) { $parts += $Dir }
$next = $parts -join ';'
# 空字符串会被 SetEnvironmentVariable 拒掉，得给 [NullString]::Value。
if ($next -eq '') { $next = [NullString]::Value }
[Environment]::SetEnvironmentVariable($key, $next, 'User')
