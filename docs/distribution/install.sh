#!/bin/sh
# 官方 tar.gz 的自装脚本：解包目录里执行 `sh ./install.sh`。
# （Windows 上打的包没有执行位，所以别指望 `./install.sh`。）
# 装到 ~/.local/lib/workHarness（可用 PREFIX 改），软链到 ~/.local/bin/harness。
# 升级只换 app/，data/ 原样保留。
set -eu

here=$(cd "$(dirname "$0")" && pwd)
prefix=${PREFIX:-$HOME/.local/lib/workHarness}
bindir=${BINDIR:-$HOME/.local/bin}

if [ ! -f "$here/app/dist/src/cli.js" ]; then
  echo "没在 $here 看到 app/，先解包整个 tar.gz 再跑。" >&2
  exit 1
fi

# Windows 上打的包没有执行位（bsdtar 读的是 ACL），这里自己补。
chmod +x "$here/app/bin/harness" "$here/app/runtime/node" \
  "$here/app/node_modules/opencode-ai/bin/opencode.exe"

mkdir -p "$prefix" "$bindir"

rm -rf "$prefix/app"
cp -R "$here/app" "$prefix/app"
chmod +x "$prefix/app/bin/harness" "$prefix/app/runtime/node" \
  "$prefix/app/node_modules/opencode-ai/bin/opencode.exe"
mkdir -p "$prefix/data"
for dir in runs cas graphs providers logs; do
  mkdir -p "$prefix/data/$dir"
done

ln -sf "$prefix/app/bin/harness" "$bindir/harness"

echo "已装到 $prefix"
"$prefix/app/bin/harness" doctor || {
  echo "自检没过，先别用。" >&2
  exit 1
}
echo "入口：$bindir/harness（确认 $bindir 在 PATH 里）"
