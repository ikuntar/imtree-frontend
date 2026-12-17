# Android 客户端(apps/android)

状态：2026-12-01 真机跑通（LG G8 / LM-G820，Android 10 / API 29，arm64-v8a，Magisk）。

## 形态

```
Kotlin 壳(MainActivity + EngineService 前台服务)
  └─ WebView ── http://127.0.0.1:47821 ──▶ 本机 Go 进程(libimtreeshell.so)
                                                   ├─ 静态界面(apps/web 构建产物,go:embed)
                                                   ├─ /v1 /files /ws → 反代到后端(Go TLS,pin 根 CA)
                                                   └─ /__shell/* 引擎控制面(StartEngine/MapService/…)
```

- **固定回环端口**（`--listen 127.0.0.1:47821`，`ShellProcess.DEFAULT_LISTEN`）：WebView 的 origin 就是
  `http://127.0.0.1:<端口>`，端口一变 localStorage / IndexedDB 全换新的空 origin，登录态和缓存每次都丢。
  端口被占（旧进程残留）时 Go 侧退回随机端口，壳仍能起来，只是这一次没有旧缓存。

- 一份 Web 界面（`apps/web`），桌面壳 / Android / 浏览器共用；Android 不写第二套 UI。
- 网页里的 `window.go`（Wails API）由构建时注入的 `shell-shim.js` 映射到 `/__shell/*`，界面代码无平台分支。
- 引擎复用桌面壳的 `internal/engine`（后端 `pkg/imtreeclient`），独立 device_id + 独立配对口令。

## 为什么不是 WebView 直连后端

1. 自签 CA 无法让 WebView 信任；让用户装根证书不可接受（与桌面壳同一结论）。
2. 页面与接口同源后，CORS / `allowed_origins` / 混合内容三个坑一起消失。
3. 引擎本来就要在本机常驻，顺手承担反代，架构与桌面壳一致（`internal/proxy`）。

## Android 10+ 的 exec 限制（M7 关键结论）

系统不允许 app 从可写数据目录 `execve`。做法：Go 二进制命名 `libimtreeshell.so` 放进
`jniLibs/arm64-v8a`，`packaging.jniLibs.useLegacyPackaging = true`（合并清单里
`extractNativeLibs=true`）→ 安装时解压到 `nativeLibraryDir`，从那里执行是允许的。

**实测**：LG G8（API 29）上 `ProcessBuilder` 直接拉起成功，日志
`LISTEN=http://127.0.0.1:39419`；进程随 App 前台服务存活。

## 构建

```bash
bash scripts/android-build.sh            # Web → Go 壳 → APK
bash scripts/android-build.sh --install  # 再装到第一台 adb 设备
```

前置：Android SDK（`ANDROID_HOME`，默认 `~/toolchains/android-sdk`）、JDK 17、后端克隆在
`../../../imtree`（`apps/desktop/go.mod` 的 replace）。Gradle 8.7（wrapper 已配腾讯镜像），
依赖走阿里云镜像（`~/.gradle/init.gradle` 或 settings.gradle.kts 里的仓库顺序）。

构建脚本会：① `VITE_BASE=./` 构建 Web；② 拷进 `cmd/android-shell/webdist` 并注入
`shell-shim.js`；③ 交叉编译 `GOOS=android GOARCH=arm64 CGO_ENABLED=0`；
④ Gradle 打包。`webdist/`、`dev-root-ca.pem`、jniLibs 的 `.so` 都不入库。

## 开发期真链联调（无公网）

```bash
python3 scripts/dev/gateway.py start          # WSL 本机 8443/8444
adb reverse tcp:8443 tcp:8443                 # 手机 127.0.0.1:8443 → WSL
adb reverse tcp:8444 tcp:8444                 # 引擎云端帧口
# 手机 App 登录页填 https://127.0.0.1:8443，证书选「自签 CA」（Android 默认已选）
```

- 安装包内置开发根 CA（构建时从 `workspace/dev-data/pki/root_ca.crt` 拷入；没有则该模式不可用）。
- 生产走公网证书（`caMode=public`，系统信任），不需要内置 CA。
- 服务转发联调：起 `imtree-node`（注册服务）→ 手机「服务 → 本机引擎 → 发配对口令 → 配对并启动」
  → 服务行点「映射」→ `adb forward tcp:18081 tcp:<映射端口>` → 从 WSL 访问验证。

## 真机自动化（WebView DevTools）

`WebView.setWebContentsDebuggingEnabled(true)`（debug 构建）后：

```bash
PID=$(adb shell pidof com.imtree.app)
adb forward tcp:9333 localabstract:webview_devtools_remote_$PID
node workspace/cdp.mjs dump|login|pair|engine|map|send|eval
```

Playwright 的 `connectOverCDP` 在 Android WebView 上会因 `Browser.setDownloadBehavior`
失败（不支持 browser 级 context 管理），所以要连页面级 CDP（脚本已按此实现）。

## API 34（Android 14）适配

- 前台服务声明 `android:foregroundServiceType="dataSync"`，清单加
  `FOREGROUND_SERVICE_DATA_SYNC` 权限；`startForeground` 在 API 29+ 传三参（带
  `ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC`），否则系统直接抛异常。
- 网页上传：WebView 自己不会弹选择器，`MainActivity` 用 `WebChromeClient.onShowFileChooser`
  拉起 `ACTION_OPEN_DOCUMENT`（`CATEGORY_OPENABLE`、`*/*`、`EXTRA_MIME_TYPES`、
  `EXTRA_ALLOW_MULTIPLE`），`onActivityResult` 回填单选/多选 URI；取消/页面销毁时回 `null`，
  否则网页的上传分支永远等不到结果。

## 2026-12-01 真机验收记录

| 项 | 结果 |
|---|---|
| WebView 载入本机壳界面 | 通过（`http://127.0.0.1:42767`） |
| 登录 alice（经 adb reverse → 本机网关） | 通过，历史消息渲染 |
| 手机发消息 | 后端库确认落库（seq=120） |
| 对端实时推送 | 通过（bob → 手机，界面显示已发） |
| 引擎配对启动 | `state=online`（cloud 127.0.0.1:8444） |
| 按需映射 | `node-dev:webdav → 127.0.0.1:38337` |
| 数据面 | `adb forward 18081→38337` 取上游内容 HTTP 200，标记串一致 |
| 「打开」入口 | 拉起系统 Chrome，页面显示上游内容与 `127.0.0.1:38337` |
| 息屏 30 分钟存活 | 通过（2026-12-01 16:20–16:50）：pid 19335 全程未变，映射监听持续存在，结束时经 adb forward 取上游仍 HTTP 200 |

## 2026-12-11 真机复测(C3)

设备仍是 LG G8(LM-G820,Android 10 / API 29,arm64)。

| 项 | 结果 |
|---|---|
| 固定回环端口 47821 | 通过:force-stop 冷启动、整机重启后端口不变 |
| 会话/历史保持 | 通过:冷启动与重启后均无需重登,会话列表与历史正常 |
| 文件选择器上传 | 通过:`c3-upload.txt`(33B)选中后上传、落库并发出 |
| FileBrowser/附件下载 | 失败(2026-12-12 已补,见下节) |

- 上传首测失败的原因不在 App:该机开发者选项「不保留活动」(always_finish_activities) 为开启状态,从
  DocumentsUI 返回时 Activity 被 `always-finish` 销毁重建,WebView 重载导致文件 input 回调丢失并触发
  重复标签页接管。把该选项关掉并重启后,上传稳定通过。真机测试前应确认此选项为关。
- 下载失败是产品缺口:下载走 `URL.createObjectURL(blob)` + `<a download>`,WebView 没有
  `DownloadListener`/保存桥,点击后静默无操作。需要补下载通道(DownloadListener + MediaStore/SAF,
  或由原生壳接收 blob 落盘),不能只靠网页 a 标签。
- `targetSdk=34`,但本次只在 API 29 验证;API 33+ 的 `POST_NOTIFICATIONS` 运行时权限、API 34 的
  FGS `dataSync` 强校验仍未在真机/API 34 环境验证。

## 2026-12-12 补齐与复测

| 项 | 结果 |
|---|---|
| 附件/FileBrowser 下载落盘 | 通过:LG G8 上 `c3-upload.txt`(33B)保存到 `/sdcard/Download/imtree/`,内容一致 |
| 映射可选局域网监听 | 通过:引擎页开启后 `node:webdav → 0.0.0.0:37731`,同网段(WSL)PROPFIND 返回 207;关闭后回到 `127.0.0.1`,原局域网端口拒绝连接 |
| Android 13+ 通知权限 | 通过(API 34 模拟器):启动弹 `POST_NOTIFICATIONS` 授权,允许后 granted=true |
| API 34 前台服务类型 | 通过:`EngineService isForeground=true, types=1(dataSync)`,无异常 |

- 下载实现:WebView 仍不能直接用 Blob URL 下载;Android 壳新增 `ShellBridge.saveStart/saveChunk/saveFinish/saveAbort`
  (`__imtreeSave`,不暴露 token),网页分 512KiB 片经 base64 写入 MediaStore `Downloads/imtree`(API 29+),
  旧系统退回应用外部 Downloads 目录。`FileBrowser` 与聊天附件下载共用。
- 局域网监听是显式 opt-in:引擎页复选框默认关,只在 Android 壳出现;开启后新映射监听 `0.0.0.0`,UI 显示
  「局域网 0.0.0.0:<端口>」并提示用 `http://手机IP:端口` 访问;已有映射需先停止再映射。默认仍是回环。
- 移动端布局修复:非聊天页(`data-view="section"`)在窄屏下被 `.chat{display:none}` 误隐藏,服务/文件/我的
  页面只剩底栏;已补 `.shell[data-view="section"] .chat{display:flex}`,LG 真机服务页恢复可见。
- API 34 验证用的是临时 `linux/amd64` 壳二进制(仅为模拟器测试,不入库、不进发布 APK);正式 APK 仍只带
  arm64-v8a。Android 14 真机/OEM(小米 HyperOS)后台策略仍未覆盖。

## 已知边界

- 映射端口默认监听 `127.0.0.1`；显式打开局域网开关后监听 `0.0.0.0`，同网段任何设备都能连（服务自身鉴权负责访问控制，界面必须提示风险）。Android 没有「按 App 隔离回环」——回环映射期间同机任何 App 也能连（对策=随机端口/用完即关）。
- 内置开发 CA 只应出现在 debug 包；发布包不要带。
- 尚未做：SAF DocumentsProvider（把共享目录暴露给系统文件选择器）、开机自启、通知栏快捷操作、正式签名与分发。

## 2026-12-17 仅转发模式（`imtree://share`，临时分享）

- **入口**：Manifest 给 `MainActivity` 增加 `ACTION_VIEW` + `DEFAULT` + `BROWSABLE` 的 `imtree://share` intent-filter，`launchMode=singleTask`；`onCreate/onNewIntent` 解析 `server` 与 `ticket`（空/超 512 字节拒绝，不打印 ticket）。正常桌面图标启动不受影响，退出深链后再从图标启动会回到普通登录/聊天入口。
- **兑换与引擎**：Kotlin 调本机壳 `POST /__shell/ForwardRedeem {server,ticket}`（带壳能力令牌/同源头）。Go 壳先用系统根证书请求 `POST /v1/temp-shares/redeem {ticket, client:"app"}`；仅当证书信任失败且安装包带开发根 CA（Debug 构建）时用内置根重试。成功后停掉旧引擎，以 `AgentToken`（`method=agent_token`，无 refresh/设备密钥持久化）+ `OnlyService` + `StatePath=""` 启动单服务引擎；`pkg/imtreeclient` 在 `MapBind/startMapping` 双重拒绝映射非目标 service；所有临时转发只存在于内存，不覆盖 `engine.json`、不写聊天库。
- **界面**：WebView 载入 `/?forward=1`，`App.svelte` 直接渲染 `ForwardOnly.svelte`（不 boot 聊天/登录，不加载会话/文件/管理台）。显示服务名、协议、状态、本地回环地址、剩余时间；`proto=http` 显示「在浏览器打开」（复用 `imtree-open://mapping` 由系统浏览器打开本机端口），其它协议显示地址复制。`/__shell/ForwardStatus` 不下发 token；`/__shell/ForwardStop` 关闭引擎并调用 `POST /v1/temp-shares/{id}/stop`（Bearer 临时 agent token，撤销即 `CloseByShare`）。
- **生命周期**：引擎定时器到 `expires_at` 自动停止；停止/到期/Activity 正常退出（`onDestroy + isFinishing`）都会清本地映射、清内存 token 并尽量撤销远端 share；新深链先停旧转发再兑换新 ticket，失败页面不会留下后台转发。agent token 过期被服务端拒绝时 `authRejected` 使 `Run` 直接结束，不退避死循环。
- **Vite 代理坑**：开发期 `vite.config.ts` 的 `/s` 落地页代理必须用正则锚定 `^/s(?:\?|$)`；字符串 key 会前缀匹配 `/src/main.ts`，导致 Vite 开发页面 404 空白。
- **真机验收（LG G8 LM-G820，Android 10，arm64 debug 包）**：
  - 网页 alice 生成临时分享（`node:webdav`，默认 app 模式），`imtree://share?server=https%3A%2F%2F127.0.0.1%3A8443&ticket=…` 经 `adb shell am start -a android.intent.action.VIEW` 注入（注意 `adb shell` 外层要再包一层引号，否则 `&ticket` 被设备 shell 当后台符截断）。
  - WebView CDP 确认进入 `/?forward=1`，显示「已就绪 / node:webdav / TCP / 127.0.0.1:42839 / 剩余 09:52」；`adb forward tcp:41581 tcp:42839` 后 `curl PROPFIND` 得 **207 Multi-Status**（真实 WebDAV 数据）。
  - 点「停止转发」→ 界面显示「已停止」，本地端口拒绝连接；`temp_shares.revoked_by=recipient, revoked_reason=recipient_stop`，审计 `temp_forward_revoke` actor 为临时 agent 主体；再用同一 ticket 深链打开显示「兑换临时分享失败: 分享不存在或已失效」。
  - 正常图标启动 → `http://127.0.0.1:47821/` 登录页，确认退出仅转发模式后不残留 `forwardMode`/转发界面。
  - 未做按键实测：LG 当时熄屏，`input keyevent 4` 不会真正回放，返回键 `finish()` → `onDestroy` 清理路径未按物理按键验收（UI 停止按钮与代码路径已验证）；真机相机扫二维码也未测（本次用 adb 注入相同深链），`proto=http` 的「在浏览器打开」按钮未在 dev 网关（`node:webdav` 注册为 TCP）上出现，需真实 HTTP 服务补测。
