# imtree-frontend 安全漏洞与业务逻辑审计报告（2026-12-18）

- **仓库**：`/opt/imtree-frontend`
- **分支 / 基线提交**：`main` @ `9ec192d`
- **审计日期**：2026-12-18
- **审计范围**：`packages/core-ts/`、`apps/web/`、`apps/desktop/`、`apps/android/`、`scripts/`、`docs/` 及 Git 跟踪资产
- **说明**：本文档仅做防御性分析与整改追踪，供压缩上下文后按优先级逐项修复。

---

## 一、安全漏洞与高危风险（SEC-01 ~ SEC-09）

### SEC-01 [High] 登出未停本机引擎、未删 `engine.json` 与未卸挂载

- **位置**：
  - `apps/web/src/lib/stores/session.svelte.ts:380-440`（`SessionStore.logout`）
  - `apps/desktop/app.go:67-71`（`App.shutdown`）
- **根因与影响**：
  聊天会话（WebView / `core-ts`）与本机转发引擎（Go `imtreeclient`）是两套独立会话与凭证。`SessionStore.logout()` 仅清理了聊天侧 IndexedDB、`localStorage` 与 `blobUrls`，**完全没有调用 `UnmountDrive`、`StopMount`、`StopEngine`、`StopProxy`，也未清理 `%APPDATA%\imtree\engine.json`（桌面）或 `filesDir/engine.json`（Android）**；桌面端 `App.shutdown()` 也未卸载 `W:`。用户登出甚至切换其他账号登录后，前一个用户的转发引擎、明文凭据文件、已映射本地端口及共享盘符仍持续存活，存在跨账号/登出后数据面泄露风险。
- **修复方案**：
  1. 在桌面壳与 Android 壳新增统一的 `LogoutCleanup()` / `ResetEngine()` 接口，按序执行：`UnmountDrive` → `StopMount` → `StopEngine` → `StopProxy`（桌面按需）→ 原子删除 `engine.json`。
  2. 在 `SessionStore.logout()` 中检测壳模式并调用上述清理接口。
  3. 在 `App.shutdown()` 中补充卸载已挂载盘符。
- **验收方式**：
  在桌面端/Android 端启动引擎并映射服务后执行登出，确认引擎进程状态为停止、监听端口全部关闭、`engine.json` 已删除、桌面 `W:` 已断开，切换新账号登录不会复用旧引擎会话。

---

### SEC-02 [High] Android `imtree://share` 深链零确认强杀主引擎、本地 SSRF、Scheme 劫持与 Query 泄露 Ticket

- **位置**：
  - `apps/android/app/src/main/AndroidManifest.xml:16-33`
  - `apps/android/app/src/main/java/com/imtree/app/MainActivity.kt:261-320,369-370,405-416`
  - `apps/desktop/cmd/android-shell/forward.go:67-117,181-249`
  - `apps/desktop/cmd/android-shell/main.go:339-355`（`validateBackendURL`）
- **根因与影响**：
  1. `MainActivity` 导出并接收 `BROWSABLE` 自定义 scheme `imtree://share?server=...&ticket=...`。任何网页或本机第三方 App 都可在零用户确认下触发 `onNewIntent` → `/__shell/ForwardRedeem` → `clearForward(true)` → `c.mgr.Stop()`，直接强杀用户当前正常运行的转发引擎；随后按系统返回键退出 `forwardMode` 时，`onDestroy()` 会直接停止 `ShellProcess` 与 `EngineService`。
  2. `validateBackendURL()` 允许任意 `https://` 以及 `http://127.0.0.1` / `localhost` / `::1`，外部深链可诱发本机回环 POST SSRF 或驱动引擎连接攻击者控制的服务器。
  3. `imtree://` 属于未做域名数字资产校验的自定义 scheme，同机恶意 App 可抢注劫持 `ticket`；且 `ticket` 经由 Intent query 传递，易留在系统 Intent 转储与历史中。
- **修复方案**：
  1. 收到 `imtree://share` 深链后先展示确认页（明确显示目标服务器域名与服务信息），**用户确认前绝不停止现有引擎**。
  2. 仅转发模式使用独立的 `engine.Manager` 实例，与主账号引擎隔离；退出仅转发模式时仅停临时引擎，不杀主 `EngineService`。
  3. 非 Debug 构建下 `ForwardRedeem` 禁止回环与私网地址。
  4. 后续在具备域名条件时迁移至 Android App Links（`https://` + `assetlinks.json`）。
- **验收方式**：
  主引擎运行状态下注入非法/外部 `imtree://share` 深链，确认未确认前主引擎不中断、回环地址被拒、取消后主引擎与 `EngineService` 仍存活。

---

### SEC-03 [High] 本机 WebDAV 聚合根与回环反代缺 `Host` 校验与鉴权（DNS Rebinding 读文件 / 同机越权 / Android 47821 抢占）

- **位置**：
  - `apps/desktop/internal/mount/mount.go:60-172`
  - `apps/desktop/internal/mount/browse.go:39-130`
  - `apps/desktop/internal/proxy/proxy.go:155-229`
  - `apps/android/app/src/main/java/com/imtree/app/ShellProcess.kt:22`
  - `apps/web/src/lib/DesktopEngine.svelte:260-266`
  - `apps/desktop/internal/engine/engine.go:204-206`
- **根因与影响**：
  1. `mount.Server` 与 `proxy.Server` **均未校验 `Host` 头**，且仅当 `Origin != ""` 时检查白名单。浏览器在 DNS Rebinding 场景下的同源 `GET` 请求（不携带 `Origin`），以及本机其他进程 / Android 第三方 App（不带 `Origin`），均可直接绕过 `Origin` 校验：对 `mount.Server` 可无鉴权读取 `/__list` 与任意共享文件（同机进程更可执行 `PUT/DELETE/MKCOL/MOVE/COPY`）；对 `proxy.Server` 可借反代绕过后端 `allowed_origins` 校验。
  2. `mount.Server.Set()`（`mount.go:69-72`）未校验 `sp.Upstream` 必须是回环地址，存在任意 HTTP 上游反代风险。
  3. Android 固定监听 `127.0.0.1:47821`：同机任意具备 `INTERNET` 权限的 App 可抢占该端口，迫使 `proxy.go:222-227` 静默退回随机端口，导致 WebView origin 变化、用户登录态与 IndexedDB 本地消息全部丢失。
  4. 引擎映射的本地服务端口（含 Android 局域网 `0.0.0.0` 模式）均无应用层鉴权，同机 App 或同网段设备可直接访问。
- **修复方案**：
  1. `proxy.Server` 与 `mount.Server` 所有路由强制校验 `Host` 为 `127.0.0.1:<实际端口>` / `localhost:<实际端口>`，否则返回 `403`。
  2. 内置文件浏览器的列表/读写操作优先走带能力令牌的控制接口或 Wails Go 绑定，减少无鉴权 HTTP WebDAV 暴露面。
  3. `mount.Server.Set()` 强制校验 `sp.Upstream` 主机必须为回环地址。
  4. Android 固定端口 `47821` 绑定失败时给出明确告警与恢复指引，避免静默切换随机端口覆盖/丢失登录态。
- **验收方式**：
  构造非本机 `Host` 头（如 `Host: evil.example:47821`）请求 `proxy`/`mount` 均返回 `403`；向 `mount.Set` 传入非回环 `Upstream` 返回错误。

---

### SEC-04 [High] 全平台高权凭证明文落盘 + Git 已提交测试私钥与脚本硬编码口令

- **位置**：
  - `apps/desktop/app.go:315-325`
  - `apps/android/app/src/main/java/com/imtree/app/ShellProcess.kt:55`
  - `packages/core-ts/src/credentials.ts:49-71`
  - `workspace/wintest-pki/ca.key`、`workspace/wintest-pki/server.key`（已入 Git）
  - `scripts/dev/gateway.py:41-45,191`
  - `scripts/windows/auto-login.ps1:82-83`、`scripts/windows/engine-start.ps1:1`、`scripts/dev/issue-invite.py:33-34`、`scripts/windows/trust-ca.cmd:20`
- **根因与影响**：
  1. 桌面端 `SecretStore` 仍为 `TODO(M6)`，设备私钥与 refresh 明文写入 `%APPDATA%\imtree\engine.json`；Android 同样将 `engine.json` 明文写入应用私有目录；Web 端将 refresh/access 明文存入 IndexedDB。
  2. `workspace/wintest-pki/ca.key` 与 `server.key` 已被 `git ls-files` 跟踪入库。
  3. 开发/自动化脚本硬编码口令，其中 `gateway.py:191` 以无盐纯 SHA-256 写入用户 `pass_hash`，`engine-start.ps1` 通过命令行参数传 L1 配对码（暴露于进程列表与历史），`trust-ca.cmd` 导入系统根存储前未打印证书指纹供人工核验。
- **修复方案**：
  1. 桌面端落地 Windows DPAPI / Credential Manager（Linux 接 Secret Service），Android 使用 Android Keystore 加密 `engine.json`。
  2. 从 Git 移除 `workspace/wintest-pki/*.key` 并轮换测试密钥，补充 `.gitignore` 规则防止 `*.key` 误提交。
  3. 脚本凭据改由环境变量或 stdin 读取；`trust-ca.cmd` 导入前先输出证书 SHA-256 指纹让用户核对。
- **验收方式**：
  `git ls-files | grep -E '\.key$'` 输出为空；桌面/Android 磁盘状态文件不再包含明文 refresh/私钥。

---

### SEC-05 [Medium] TLS 校验降级、绕过与前后矛盾

- **位置**：
  - `packages/core-ts/src/transport.ts:61-69`
  - `apps/desktop/app.go:77-158`
  - `apps/desktop/internal/proxy/proxy.go:238-268`
  - `apps/desktop/cmd/android-shell/main.go:46-47`、`forward.go:181-210`
  - `scripts/android-build.sh:50-61`
- **根因与影响**：
  1. `NodeTcpTransport` 未传 `caPem` 时静默设置 `rejectUnauthorized: false`（完全关闭 TLS 校验），且无条件覆盖 `checkServerIdentity: () => undefined`。
  2. 桌面端 `StartProxy` 未校验后端 URL scheme，允许将公网或内网地址以明文 `http://` 接入反代（加密降级 + SSRF）。
  3. Android 的 `dev-root-ca.pem` 依赖构建脚本在 `--release` 时清空磁盘文件，直接 `go build` 易误嵌开发根 CA；且 `forward.go:204-207` 遇 `x509.HostnameError` 时也会回退信任开发根 CA。
  4. 桌面端 `StartProxy` 公网模式使用系统根（注释明确指出不能只 pin `ISRG Root X1`），但 `StartEngine` 公网模式却仍硬编码 `isrgRootPEM`。
- **修复方案**：
  1. `NodeTcpTransport` 默认 `rejectUnauthorized: true`，未传 `caPem` 时走系统根证书池；仅在显式自签 CA 模式才放宽主机名校验。
  2. 桌面端 `StartProxy` 统一复用 `validateBackendURL`（仅允许 `https://`，`http://` 仅限回环）。
  3. Android 改用 Go build tag（如 `//go:build devca`）隔离开发根 CA，且 `isCertTrustError` 剔除 `x509.HostnameError`。
  4. 桌面端 `StartEngine` 公网模式改为 `UseSystemRoots: true`。
- **验收方式**：
  单测验证：桌面 `StartProxy("http://example.com", ...)` 被拒；`NodeTcpTransport` 不传 `caPem` 时拒绝自签证书；Release 构建不含开发根 CA。

---

### SEC-06 [Medium] Android WebView 能力面边界薄弱与写盘桥资源无上限

- **位置**：
  - `apps/android/app/src/main/java/com/imtree/app/MainActivity.kt:55-141,218-231`
  - `apps/desktop/cmd/android-shell/shell-shim.js:12-82`
- **根因与影响**：
  1. `shell-shim.js` 删除 `window.__imtreeBridge` 后立即暴露全局 `window.go.main.App.*`（自动附带 `X-Imtree-Shell-Token`），WebView 内任何脚本均可直接切换代理目标或开启局域网映射。
  2. `window.__imtreeSave` 无单文件大小、并发会话数与超时自动回收限制，未调 `saveFinish`/`saveAbort` 会导致 `ShellBridge.saves` 中 `OutputStream` 与临时文件永久泄漏。
  3. `imtree-open://mapping?port=` 未校验目标端口是否属于引擎当前已映射端口。
- **修复方案**：
  1. 为 `ShellBridge.saves` 增加单文件上限、并发上限及空闲超时自动 abort 清理。
  2. 校验 `imtree-open` 的 `port` 必须存在于引擎当前 `Addrs` 映射表中。
- **验收方式**：
  单测/真机验证超额或超时未结束的保存会话会被自动回收；未映射端口的 `imtree-open` 请求被忽略。

---

### SEC-07 [Medium] Service Worker 导航缓存投毒（未检 `res.ok` 与路径，覆写 `/index.html`）

- **位置**：`apps/web/public/sw.js:34-67`
- **根因与影响**：
  `isApi()` 未排除 `/s`、`/` 以外的特殊路径，且 `req.mode === "navigate"` 分支在收到响应后无条件执行 `cache.put("/index.html", fresh.clone())`，**未检查 `fresh.ok` 与响应类型**。一旦导航返回 500/502/404 或访问同源临时分享页 `/s`，会直接污染并覆盖离线壳 `/index.html` 缓存。
- **修复方案**：
  `isApi()` 补充排除 `/s` 与 `/__shell`；导航分支仅在 `fresh.ok && (fresh.headers.get("content-type") || "").includes("text/html")` 且路径为 SPA 壳路径时更新 `/index.html`。
- **验收方式**：
  模拟导航返回 502 或访问 `/s` 后离线刷新，确认 `/index.html` 缓存未被破坏。

---

### SEC-08 [Medium] CSP `<meta>` 中 `frame-ancestors 'none'` 无效 + 缺少 HTTP 安全头与请求体/服务端超时限制

- **位置**：
  - `apps/web/vite.config.ts:30-56`
  - `apps/desktop/internal/proxy/proxy.go`
  - `apps/desktop/cmd/android-shell/main.go:134-141`
  - `apps/desktop/internal/mount/browse.go:79`、`mount.go:208`
- **根因与影响**：
  1. 浏览器按规范忽略 `<meta>` 标签中的 `frame-ancestors`，静态站点未配反代头时无点击劫持防护；`proxy.go` 静态资源未下发安全响应头。
  2. `android-shell` 的 `decode()` 未加 `http.MaxBytesReader`，存在大包内存耗尽风险；`mount.Server` 的 `http.Server` 与 `browse.go` 的 `http.DefaultClient` 均无超时设置。
- **修复方案**：
  在生产反代与 `proxy.go` 响应头中下发 `Content-Security-Policy`（含 `frame-ancestors 'none'`）、`X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff`；为 `decode()` 增加 `http.MaxBytesReader`（如 1 MiB）；为 `mount` 的服务端与客户端配置合理超时。
- **验收方式**：
  检查响应头包含安全头；超大 JSON 请求 `/__shell/*` 返回错误；上游卡死时 `/__list` 按超时返回。

---

### SEC-09 [Low-Medium] 下载缺少客户端 SHA-256 校验、`resolveCA` 路径探测、`FrameReader` O(N²) 拼接、`store-node` 固定 `.tmp`

- **位置**：
  - `apps/web/src/lib/stores/files.svelte.ts:140-190`
  - `apps/desktop/app.go:134-138`、`apps/desktop/cmd/android-shell/main.go:324-333`
  - `packages/core-ts/src/frame.ts:136-172`
  - `packages/core-ts/src/store-node.ts:92-100`
- **根因与影响**：
  1. 下载附件未对照 `attachment.sha256` 校验完整性，且 `URL.createObjectURL(blob)` 保留原始 MIME（建议下载强制使用 `application/octet-stream`）。
  2. `resolveCA` 对任意传入 `caPath` 执行 `os.ReadFile` 并透出底层错误，可探测本机文件存在性。
  3. `FrameReader.push` 每次分片均全量拷贝重组 `Uint8Array`，极端小包下呈 O(N²) CPU/GC 开销。
  4. `store-node.ts` 固定使用 `${this.path}.tmp`（无随机后缀 / 无 `O_EXCL`），存在符号链接竞争隐患。
- **修复方案**：
  下载完成后按 `sha256` 校验并重置下载 Blob MIME；收敛 `resolveCA` 错误文案；`FrameReader` 改用游标/倍增缓冲；`store-node.ts` 使用随机临时文件名 + `O_EXCL`。

---

## 二、不符合常识 / 非主流的应用行为与业务逻辑（BIZ-01 ~ BIZ-07）

### BIZ-01 [P0 核心功能缺陷] 桌面端每次重启自动清空全部本地聊天缓存、离线待发队列与断点续传账本

- **位置**：
  - `apps/desktop/app.go:102`、`apps/desktop/internal/proxy/proxy.go:108`
  - `apps/web/src/lib/stores/session.svelte.ts:90-92,250-266`
  - `packages/core-ts/src/service.ts:248-262`
- **现象与根因**：
  前端特意按逻辑服务器地址隔离了 IndexedDB 库名（`errors.ts:48-58`），以防桌面壳每次启动随机反代端口导致换库。但传给 `ChatService.open()` 的 `httpBaseUrl` 仍是随机端口 `http://127.0.0.1:<随机端口>`，而 `ChatService.bootstrap()` 用 `ownerKey = "${this.opts.httpBaseUrl}|${this.self.userId}"` 判定是否切换账号——**每次重启端口变化必然触发 `prev !== ownerKey`，随即执行 `store.clearAll()` 并删除 `outbox` 与全部上传续传账本**。
- **修复方案**：
  在 `ChatServiceOptions` 增加 `logicalServer?: string`，`bootstrap()` 改用 `${this.opts.logicalServer ?? this.opts.httpBaseUrl}|${this.self.userId}` 作为 `account_owner`。

---

### BIZ-02 [P1] Web 裸访根路径 `/` 默认进入硬编码虚假演示聊天页，依赖 `?server=` 或反代跳转才能进登录页

- **位置**：
  - `apps/web/src/lib/stores/session.svelte.ts:69-109`
  - `apps/web/src/lib/Login.svelte:25-27,165-167`
  - `apps/web/src/lib/FilesPane.svelte:196`、`apps/web/src/lib/ServicesPane.svelte:121`
- **现象与根因**：
  普通浏览器裸访 `/`（不带 `?server=` 且反代未重定向加参）时，`boot()` 直接走 `this.enterDemo()` 进入写死的“陈墨 / 家里那台 NAS”演示聊天页；仅当带 `?server=...` 或在壳模式（`window.go` 存在）下才停在登录页（底部显示「查看离线演示」按钮）。此外，生产 UI 文案多处直接提示 `?server=dev`。
- **修复方案**：
  浏览器无 `?server=` 时默认进入登录页（服务器地址可预填 `location.origin` 或留空），仅在显式 `?demo=1` 或用户主动点击登录页「查看离线演示」时才进入演示模式；清理生产文案中的 `?server=dev`。

---

### BIZ-03 [P1] 多标签页“在这里接管”直接绕过 Web Locks 诱发全端吊销；`spentRefresh` 仅存内存导致刷新触发重放

- **位置**：
  - `apps/web/src/lib/stores/session.svelte.ts:146-175`
  - `apps/web/src/App.svelte:31-44`
  - `packages/core-ts/src/client.ts:154,320-331`
  - `apps/web/src/lib/Login.svelte:47-48`
- **现象与根因**：
  1. 设计文档承诺的 `BroadcastChannel` 未实现；点击“在这里接管”仅跳过 Web Locks 检查，**并未通知旧标签页断开**，导致两个标签页共用同 `device_id` 与同一份一次性 `refresh_token`，互相顶号并大概率触发旧 refresh 重放 → 服务端吊销该账号全部设备会话。
  2. `spentRefresh` 仅在内存中：网络抖动超时后本页要求重登，但用户若按 `F5` 刷新，内存清空后会重放 IndexedDB 里的旧 refresh，同样触发全端吊销。
- **修复方案**：
  接入 `BroadcastChannel`：接管前先广播通知旧标签页立即 `dispose()` 并释放 Web Lock，再由新标签页正常获取锁；将已提交的 refresh 标记/状态持久化，避免刷新后重放。

---

### BIZ-04 [P1] 同一客户端拆分两套设备与登录态（聊天会话 vs 本机转发引擎）的心智割裂

- **位置**：
  - `DESIGN-FRONTEND.md:36,58-59`
  - `apps/web/src/lib/DesktopEngine.svelte:222-255`
  - `apps/desktop/internal/engine/engine.go:6-7`
- **现象与根因**：
  桌面/Android 客户端登录后仅登录了聊天控制面，必须再手动配对启动本机引擎才能用共享目录/服务转发，同一台设备在“我的设备”中出现两条记录，且生命周期未与主账号登录/登出联动。
- **修复方案**：
  在壳模式下登录成功后支持自动/一键静默完成本机引擎配对，并在登出时统一回收（配合 SEC-01）。

---

### BIZ-05 [P2] Android 伪装 Go 进程为 `libimtreeshell.so` + 固定端口 `47821` + 全量 Blob Base64 同步桥接写盘

- **位置**：
  - `apps/android/app/build.gradle.kts:39-44`
  - `apps/android/app/src/main/java/com/imtree/app/ShellProcess.kt:15-22`
  - `apps/web/src/lib/android-save.ts:23-48`
  - `apps/web/src/lib/stores/files.svelte.ts:169-174`
- **现象与根因**：
  通过 `jniLibs/libimtreeshell.so` + `useLegacyPackaging = true` 绕过 Android 10+ `execve` 限制（存在上架合规与未来系统兼容风险）；同时 Android 下载将最大 100 MiB 文件整包读入 JS `Blob`，再按 512 KB 切片 Base64 编码经同步 `@JavascriptInterface` 写盘，易引起主线程卡顿与 OOM。
- **修复方案**：
  Android 下载改为流式消费 `res.body.getReader()`（或由本机 Go 壳直接流式下载落盘）；中长期评估原生打包/合规替代方案。

---

### BIZ-06 [P1/P2] 消息重发破坏幂等、乐观 `seq` 竞态、云盘上传误设 `expect_message`、时间戳未在边界层归一化

- **位置**：
  - `apps/web/src/lib/stores/chat.svelte.ts:83-123,308-323`
  - `apps/web/src/lib/stores/session.svelte.ts:344-352`
  - `packages/core-ts/src/files.ts:204`
  - `apps/web/src/lib/stores/files.svelte.ts:21,103-120`
  - `apps/web/src/lib/format.ts`
- **现象与根因**：
  1. `retryFailed()` 重新调用 `svc.sendText(conv.id, m.body)` 生成新 `client_msg_id`，违背幂等重试约定，可能发出重复消息。
  2. 发送消息时前端先猜 `seq = lastSeq + 1`，与服务端推送按 `seq` 合并存在竞态覆盖。
  3. `FileUploader.initiate()` 无条件传 `expect_message: true`，纯云盘上传（不进会话）也会带上；且前端全局只有一个 `uploading` 进度槽。
  4. 秒 / 毫秒 / RFC3339 三种时间格式未在 `core-ts` 边界层统一归一为毫秒，各组件散落手工 `* 1000` / `/ 1000`。
- **修复方案**：
  `UiMessage` 保留 `clientMsgId` 供 `retryFailed` 复用；乐观消息单独按 `localId` 渲染不猜 `seq`；`uploadFile` 区分是否发附件传 `expect_message`；`core-ts` 出口统一归一为 epoch 毫秒。

---

### BIZ-07 [P2] Windows 硬编码 `W:` 盘、断开不关服务、同名目录覆盖、帧端口写死 `:8444`（IPv6 截断出错）、文档漂移

- **位置**：
  - `apps/web/src/lib/AccountPane.svelte:59-112`、`FilesPane.svelte:44-49`
  - `apps/desktop/internal/mount/mount.go:64-104`
  - `apps/desktop/cmd/android-shell/main.go:214-220`、`apps/web/src/lib/Login.svelte:88-90`
  - `docs/QR-TEMPORARY-ACCESS-2026-12-15.md`（与 2026-12-17 已落地的后端 `CloseByShare` 及 `docs/TEMP-FORWARD-DESIGN-2026-12-15.md` 存在文档口径漂移）
- **现象与根因**：
  1. 盘符写死 `W:`；`unmountAll()` 只执行 `net use W: /delete`，不调 `StopMount()` 和 `UnmapService()`。
  2. 多节点存在同名共享目录时，`mount.Server.Set()` 中 `next[p] = rp` 静默覆盖前者，而 `order` 保留重复项。
  3. 帧端口硬编码 `:8444`，且 `android-shell` 的 `DefaultCloud` 用 `strings.IndexByte(h, ':')` 截断会损坏 IPv6 字面量。
  4. `QR-TEMPORARY-ACCESS-2026-12-15.md` 仍残留旧版 90s / ≤2 分钟 / 10 分钟撤销滞后等口径，与 2026-12-17 实际落地的 `CloseByShare` 和 UI 5~30 分钟选项不一致。
  5. 裸公网 IP + Let's Encrypt 6 天短期证书方案容错窗口极窄，续期偶发失败即全网不可用。
- **修复方案**：
  盘符支持配置且断开时联动 `StopMount` + `UnmapService`；同名共享目录自动加节点前缀去重；使用 `net.SplitHostPort` / `URL` 解析主机并支持自定义帧端口；同步更新临时分享文档消除口径漂移。

---

## 三、已有良好实践（回归保护基线）

- 全仓 Svelte 组件未发现 `{@html}`、`innerHTML`、`eval`、`javascript:` URL 或 `window.open` 注入点，文本与错误均走默认转义。
- Android `AndroidManifest.xml` 显式设置 `allowBackup="false"`、`EngineService` `exported="false"`，`network_security_config.xml` 全局禁明文仅放行 `127.0.0.1`，`MainActivity` 关闭 `allowFileAccess` 且仅 Debug 开启 WebView 调试。
- 群解散/踢人、设备吊销、授权撤销、管理员停用/降级/重置口令等均具备二步确认与“防停用自己/最后一个管理员”护栏。

---

## 四、推荐分阶段修复顺序

1. **P0（安全止血与严重功能缺陷）**：`SEC-01`、`BIZ-01`、`SEC-02`、`SEC-03`、`SEC-04`
2. **P1（中危安全与核心业务缺陷）**：`BIZ-02`、`BIZ-03`、`SEC-05`、`SEC-06`、`SEC-07`、`BIZ-06`
3. **P2（加固、体验与文档收敛）**：`SEC-08`、`SEC-09`、`BIZ-04`、`BIZ-05`、`BIZ-07`
