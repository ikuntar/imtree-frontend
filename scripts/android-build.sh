#!/usr/bin/env bash
# Android 客户端构建:Web 产物 → 嵌入 Go 壳(反代+引擎)→ 打成 lib*.so → APK。
#
# 前置:
#   - Android SDK(默认 $HOME/toolchains/android-sdk,可用 ANDROID_HOME 覆盖)
#   - JDK 17(默认 PATH 上的 java)
#   - 后端克隆在 ../../imtree(apps/desktop/go.mod 的 replace)
#
# 用法: bash scripts/android-build.sh [--install] [--release]
#   --install  构建完 adb install -r 到 $ANDROID_SERIAL(默认第一台设备)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ANDROID_DIR="$ROOT/apps/android"
SHELL_DIR="$ROOT/apps/desktop/cmd/android-shell"
JNI_DIR="$ANDROID_DIR/app/src/main/jniLibs/arm64-v8a"
export ANDROID_HOME="${ANDROID_HOME:-$HOME/toolchains/android-sdk}"
SERIAL="${ANDROID_SERIAL:-$(adb devices | awk 'NR>1 && $2=="device" {print $1; exit}')}"

INSTALL=0
VARIANT="Debug"
for arg in "$@"; do
  case "$arg" in
    --install) INSTALL=1 ;;
    --release) VARIANT="Release" ;;
    *) echo "未知参数: $arg" >&2; exit 2 ;;
  esac
done

echo "==> 1/5 构建 Web 产物(相对 base:页面由本机壳按目录提供)"
cd "$ROOT/apps/web"
VITE_BASE="./" npm run build

echo "==> 2/5 拷进 Go 壳并注入 shell-shim.js"
rm -rf "$SHELL_DIR/webdist"
cp -r "$ROOT/apps/web/dist" "$SHELL_DIR/webdist"
cp "$SHELL_DIR/shell-shim.js" "$SHELL_DIR/webdist/shell-shim.js"
python3 - "$SHELL_DIR/webdist/index.html" <<'PY'
import sys, pathlib
p = pathlib.Path(sys.argv[1])
s = p.read_text()
tag = '<script src="./shell-shim.js"></script>\n'
assert s.count("<head>") == 1, "index.html 里 <head> 不唯一,拒绝注入"
assert "shell-shim.js" not in s, "index.html 已经注入过"
s = s.replace("<head>", "<head>\n" + tag, 1)
p.write_text(s)
print(f"    injected shell-shim.js into {p}")
PY

# 开发期自签根 CA:仅 Debug 构建带上 -tags devca(自签联调),Release 强制禁嵌开发根。
BUILD_TAGS=""
if [ "$VARIANT" = "Debug" ] && [ -s "$ROOT/workspace/dev-data/pki/root_ca.crt" ]; then
  cp "$ROOT/workspace/dev-data/pki/root_ca.crt" "$SHELL_DIR/dev-root-ca.pem"
  BUILD_TAGS="-tags devca"
  echo "    内置开发根 CA(仅 Debug, -tags devca): workspace/dev-data/pki/root_ca.crt"
else
  : > "$SHELL_DIR/dev-root-ca.pem"
  if [ "$VARIANT" = "Release" ]; then
    echo "    Release 构建: 不启用 devca tag(绝不内置开发根 CA)"
  else
    echo "    !! 没有 workspace/dev-data/pki/root_ca.crt:自签模式不可用(先起一次开发网关)"
  fi
fi

echo "==> 3/5 交叉编译 Go 壳(android/arm64 → jniLibs/libimtreeshell.so)"
mkdir -p "$JNI_DIR"
cd "$ROOT/apps/desktop"
GOPROXY="${GOPROXY:-goproxy.cn,direct}" GOTOOLCHAIN="${GOTOOLCHAIN:-auto}" \
  CGO_ENABLED=0 GOOS=android GOARCH=arm64 \
  go build $BUILD_TAGS -trimpath -ldflags="-s -w" \
  -o "$JNI_DIR/libimtreeshell.so" ./cmd/android-shell
ls -lh "$JNI_DIR/libimtreeshell.so"
file "$JNI_DIR/libimtreeshell.so" | sed 's/^/    /'

echo "==> 4/5 Gradle 打包 APK($VARIANT)"
cd "$ANDROID_DIR"
if [ ! -x ./gradlew ]; then
  echo "    gradlew 缺失:先生成 wrapper(见 README)" >&2
  exit 1
fi
./gradlew "assemble$VARIANT" --no-daemon

APK="$ANDROID_DIR/app/build/outputs/apk/$(echo "$VARIANT" | tr 'A-Z' 'a-z')/app-$(echo "$VARIANT" | tr 'A-Z' 'a-z').apk"
echo "==> 5/5 产物:$APK"
ls -lh "$APK"

if [ "$INSTALL" = "1" ]; then
  if [ -z "$SERIAL" ]; then echo "没有已连接设备(adb devices)" >&2; exit 1; fi
  echo "==> 安装到 $SERIAL"
  adb -s "$SERIAL" install -r "$APK"
  echo "==> 完成。启动: adb -s $SERIAL shell am start -n com.imtree.app/.MainActivity"
fi
