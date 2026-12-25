#!/usr/bin/env bash
# 桌面壳产物的静态验收(不需要 Windows):能在 CI / 本机跑,失败即"这个 exe 不能拿去首跑"。
#
# 检查的都是真踩过的坑:
#   1. exe 存在且是 PE32+ GUI(交叉编译成功);
#   2. 内嵌的 index.html 用相对路径(绝对 /assets/* 在 WebView 自定义 scheme 下取不到);
#   3. 内嵌资源与 apps/web 当前构建一致(否则 exe 里是旧界面);
#   4. exe 里能找到引擎符号(imtreeclient 真被链进去了,不是空壳);
#   5. wails.json 不自己跑 npm(产物由脚本预备,否则会二次构建覆盖);
#   6. 公网证书根已内嵌(ISRG Root X1)。
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
EXE="$ROOT/apps/desktop/build/bin/imtree.exe"
FAIL=0

ok()   { printf '  PASS  %s\n' "$1"; }
bad()  { printf '  FAIL  %s\n' "$1"; FAIL=$((FAIL+1)); }

echo "== 桌面壳产物检查 =="

if [ -f "$EXE" ]; then
  ok "exe 存在:$(basename "$EXE")( $(stat -c%s "$EXE") 字节 )"
else
  bad "exe 不存在:$EXE(先跑 bash scripts/desktop-build.sh windows/amd64)"
fi

if [ -f "$EXE" ] && file "$EXE" | grep -q "PE32+ executable (GUI) x86-64"; then
  ok "PE32+ GUI x86-64(Windows 可双击)"
else
  bad "不是 Windows GUI 可执行文件"
fi

DIST="$ROOT/apps/desktop/frontend/dist"
if [ -f "$DIST/index.html" ]; then
  if grep -q 'src="\./assets/' "$DIST/index.html" && grep -q 'href="\./' "$DIST/index.html"; then
    ok "内嵌 index.html 使用相对路径(./assets/…)"
  else
    bad "index.html 含绝对路径 —— 桌面构建必须 VITE_BASE=./"
  fi
  LATEST_JS="$(basename "$(ls -t "$ROOT"/apps/web/dist/assets/*.js 2>/dev/null | head -1)")"
  if [ -n "$LATEST_JS" ] && grep -q "$LATEST_JS" "$DIST/index.html"; then
    ok "内嵌资源与 apps/web 最新构建一致($LATEST_JS)"
  else
    bad "内嵌资源不是 apps/web 的最新构建(先重跑 desktop-build.sh)"
  fi
else
  bad "缺少 $DIST(先跑 desktop-build.sh)"
fi

# 注意 pipefail + `grep -q` 会让 strings 收到 SIGPIPE(141)把整条判成失败 —— 先落临时文件再查。
SYMS="$(mktemp)"
[ -f "$EXE" ] && strings "$EXE" > "$SYMS" 2>/dev/null
if [ -s "$SYMS" ] && grep -q "imtree/pkg/imtreeclient" "$SYMS"; then
  ok "exe 内含引擎符号(imtreeclient)"
else
  bad "exe 里找不到 imtreeclient 符号 —— 引擎可能没链进去"
fi
if [ -s "$SYMS" ] && grep -q "imtree/pkg/nodecore" "$SYMS"; then
  ok "exe 内含节点符号(nodecore)"
else
  bad "exe 里找不到 nodecore 符号 —— 本机资源节点可能没链进去"
fi
rm -f "$SYMS"

if grep -q '"frontend:build": ""' "$ROOT/apps/desktop/wails.json"; then
  ok "wails.json 不自跑前端构建"
else
  bad "wails.json 的 frontend:build 非空(会二次构建,覆盖预备产物)"
fi

if [ -f "$ROOT/apps/desktop/ca/isrg-root-x1.pem" ] && grep -q "BEGIN CERTIFICATE" "$ROOT/apps/desktop/ca/isrg-root-x1.pem"; then
  ok "公网证书根已内嵌(ISRG Root X1)"
else
  bad "缺少 apps/desktop/ca/isrg-root-x1.pem"
fi

# 后端 Origin 白名单:壳里的页面 Origin 是 http://wails.localhost
CFG="$ROOT/workspace/dev-data/config.json"
if [ -f "$CFG" ]; then
  if grep -q "wails.localhost" "$CFG"; then
    ok "开发网关 allowed_origins 含 http://wails.localhost"
  else
    bad "开发网关 allowed_origins 缺 wails.localhost(壳里 WS 会被拒)"
  fi
else
  echo "  SKIP  网关配置未生成(先 python3 scripts/dev/gateway.py start)"
fi

echo
if [ "$FAIL" -eq 0 ]; then
  echo "RESULT: 全部通过 —— 可以拿去 Windows 首跑(docs/DESKTOP-FIRST-RUN.md)"
  exit 0
fi
echo "RESULT: $FAIL 项失败 —— 先修再上真机"
exit 1
