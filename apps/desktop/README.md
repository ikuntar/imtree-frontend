# apps/desktop —— Windows 桌面壳

Wails v2 + 后端 `pkg/imtreeclient` 引擎 + **同一份 Web 界面**(嵌入 `apps/web` 的构建产物)。
spike 结论见 `archive/SPIKE-S5-20261030.md`。

## 构建

```bash
# 一次性:go ≥1.25 会自动拉(GOTOOLCHAIN=auto)
GOPROXY=goproxy.cn,direct GOTOOLCHAIN=auto \
  go install github.com/wailsapp/wails/v2/cmd/wails@v2.17.0

# 每次:Web(相对路径)→ 拷进壳 → 交叉编译
bash scripts/desktop-build.sh windows/amd64
# 产物:apps/desktop/build/bin/imtree.exe
```

前置:后端克隆在 `../../imtree`(`go.mod` 里的 `replace`);或改用 `go.work`。

## 结构

| 文件 | 作用 |
|---|---|
| `main.go` | Wails 窗口 + `//go:embed all:frontend/dist` |
| `app.go` | 壳层 API:`StartEngine/StopEngine/EngineStatus/OpenLocalMapping`,事件经 `engine:*` 推给界面 |
| `wails.json` | 前端 install/build 置空(产物由脚本预备),输出名 `imtree` |

## 必须记住的边界

- **引擎是独立会话**:`DeviceID` / L1 与聊天会话分开,共用 refresh 会触发全端吊销。
- **界面资源用相对路径**:`VITE_BASE=./`(脚本已带),否则 WebView 里 `/assets/*` 取不到。
- **后端 `allowed_origins` 要放行 Wails 的 Origin**,否则 `/ws` 升级被拒(真机首跑第一步)。
- 目标机需要 **WebView2 Runtime**(Win10 1803+ 一般自带)。
