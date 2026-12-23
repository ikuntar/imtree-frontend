#!/usr/bin/env bash
# 桌面壳构建:Web 产物 → 嵌入 → Wails 交叉编译出 Windows exe(S5 已实测可行)。
#
# 前置:
#   - Go ≥ 1.25(GOTOOLCHAIN=auto 会自动拉;后端 go.mod 要 1.26)
#   - wails CLI:`go install github.com/wailsapp/wails/v2/cmd/wails@v2.17.0`
#   - 后端克隆在 ../../imtree(或改 apps/desktop/go.mod 里的 replace)
#
# 用法: bash scripts/desktop-build.sh [windows/amd64|linux/amd64]
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PLATFORM="${1:-windows/amd64}"
WAILS="${WAILS:-$HOME/toolchains/go/bin/wails}"

echo "==> 1/3 构建 Web 产物(Vite base 用相对路径:嵌入后没有 origin)"
cd "$ROOT/apps/web"
# 桌面壳里资源是从 FS 嵌入的,绝对路径 /assets/... 在自定义 scheme 下不可靠 → 相对路径
VITE_BASE="./" npm run build

echo "==> 2/3 拷进桌面壳(apps/desktop/frontend/dist)"
rm -rf "$ROOT/apps/desktop/frontend/dist"
mkdir -p "$ROOT/apps/desktop/frontend"
cp -r "$ROOT/apps/web/dist" "$ROOT/apps/desktop/frontend/dist"

echo "==> 3/3 Wails 编译 $PLATFORM(本地 third_party/wails 已含文件对话框焦点修复)"
cd "$ROOT/apps/desktop"
GOPROXY="${GOPROXY:-goproxy.cn,direct}" GOTOOLCHAIN="${GOTOOLCHAIN:-auto}" \
  "$WAILS" build -platform "$PLATFORM"

echo "OK: $ROOT/apps/desktop/build/bin/"
