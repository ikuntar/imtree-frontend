# 服务页与扫码临时访问设计（2026-12-15）

状态：设计稿，后端 ticket/QR 端点尚未实现；本轮只改了服务页 UI 和 Android 返回黑屏。
协议 v1 冻结；下面新增的 HTTP 端点属于控制面扩展，不改帧格式。

## 1. 服务页为什么现在不清晰

当前 `ServicesPane` 把三种东西塞在同一视觉层：
- **我能用的服务**（owner / grant / conv_share / share_acl）
- **我签发出去的授权**（token / acl）
- **本机引擎**（配对、映射、启停）

同时每行用 `T/W/S` 单字母表示协议、来源徽标和节点 id 混在次要行，用户要读完
才明白“这是什么、我能不能用、为什么不能连”。网页又不能直连局域网，必须把
“可用”和“打开方式”分开讲。

### 本轮已落地的结构调整

- 顶部只留一句作用域说明 + 一个「发配对口令」主操作（demo 下隐藏）。
- 页签改为「可用服务 N / 我分享的 N / 本机引擎」，数量直接显示。
- 服务行改为：
  - 左侧 **协议标签**：`WebDAV` / `TCP` / `UDP` / `HTTP`，不再用 T/W/S；
  - 中间 服务名 + 来源徽标（我的/授权/群共享/共享目录）；
  - 第二行 节点 · 协议 · 在线/节点离线；
  - 第三行只在有局域网地址时显示「局域网 x.x.x.x:port · 仅同网段可用，网页不直连」；
  - 右侧只有属主显示「分享」；非属主离线时显示「等待节点」，不重复来源。
- 空态、加载、节点离线保留；分享页加一句生命周期说明，避免把“长期群授权”和
  “2 小时个人授权”混在一起。
- 页面级 `svcs__bar` 可换行，390px 下不横向溢出；协议标签固定 58px，避免服务名
  被挤成一条缝。

### 后续（未做）

- 每张 HTTP/WebDAV 服务卡加「扫码访问」；TCP/SSH 服务卡改为「用 App 打开」，
  不承诺浏览器能直连。
- 服务页顶部加一个「扫码临时登录」入口（或者放在「我的」页，见下）。

## 2. 扫码临时登录（推荐先做）

场景：设备 A 已登录（桌面 Web/Android），设备 B 只是临时用浏览器，不想在 B 上
输入长口令。A 生成一次性二维码，B 扫一下获得**短时、可撤销**的会话。

### 流程

1. A（已有 L2）打开「临时登录」→ `POST /v1/qr/tickets`
   `{kind:"login", ttl_secs:90, session_ttl_secs:7200, device_name:"B 浏览器"}`
   → `{ticket:"...", expires_at:"...", qr_url:"https://host/qr#<ticket>"}`
2. A 显示二维码 + 90 秒倒计时。二维码只放 **fragment**（`#ticket`），浏览器不会把
   fragment 发给服务器/日志；页面 JS 读取后 POST 兑换。
3. B 扫码打开 `https://host/qr#<ticket>`。页面 `POST /v1/qr/redeem`
   `{ticket, device_id, device_name}`：
   - 服务端原子地把 ticket 从 `pending` 置为 `consumed`（affected=0 即失败）；
   - 校验未过期、未撤销；
   - 给 B 签发一对新的 L2 凭证（独立 `device_id`，出现在 A 的设备列表里）；
   - 按 `session_ttl_secs` 限制这次登录的 refresh 生命周期（或到期自动吊销）；
   - 返回 `{access_token, refresh_token, expires_at, user}`。
4. B 把凭证存入本机（IndexedDB/凭据库），进入正常 Web 界面；A 看到「B 浏览器」
   设备，可随时吊销。B 自己也有正常登出。
5. ticket 过期/已用/撤销 → 统一 `ERR_QR_INVALID`（不泄露“过期还是不存在”）。

### 为什么不用现有 L1 码

L1 是帧面设备绑定码：首用要求 `proof={pubkey,sig}`（DPoP 式 Ed25519），浏览器没有
稳定的设备密钥，直接复用会把"设备绑定"语义搞乱。QR 登录用独立的一次性 HTTP
ticket，不碰 L1/L2 协议。

### 不能做什么

- 不在二维码里放用户名/口令/refresh token——二维码会被截图、拍照、转发；
- 不把 A 的长期 refresh 复制给 B；
- 不做“扫码即永久登录”；默认登录 ticket 只换 2 小时会话，设备列表可撤销；
- 不把 QR 端点放在无 TLS 的公网地址上。

## 3. 扫码临时使用某个服务

用户想“临时用一下服务”，要分协议，不能假装网页什么都能连。

### HTTP / WebDAV 服务（可以扫码进浏览器）

1. 服务属主或有 `svc:connect` 授权的人在服务卡点「扫码访问」：
   `POST /v1/qr/tickets {kind:"service", service_id:"node:webdav", ttl_secs:90}`
   → `{ticket, qr_url:"https://host/s#<ticket>"}`。
2. B 扫码打开 `/s#<ticket>`，JS POST `/v1/qr/redeem`；服务端校验**同一套**
   `owner / grant / conv_share / share_acl` 判定（与 `STREAM_OPEN`/`/proxy` 共用，
   不能另写一套），然后：
   - 在 `/proxy/<service_id>/` 路径上设置一个 **HttpOnly、Secure、SameSite=Strict**
     的短时服务 cookie（TTL 10–30 分钟，绑定 user + service + ticket 签发者）；
   - 302 到 `/proxy/<service_id>/`；
   - 浏览器后续请求只带这个 cookie，不再把 ticket 放进 URL。
3. `/proxy/*` 增加“服务 cookie”分支：只对指定 service、指定短时 scope 放行；
   不把 cookie 变成全局 L2 登录态。服务 cookie 到期/撤销即失效。
4. 只在 WebDAV/HTTP 服务上显示「扫码访问」；其他协议不显示“网页可连”。

### TCP / SSH / 任意四层服务（不能扫码进网页）

- 二维码只编码 **App 深链** `imtree://service/<service_id>?ticket=...`；
  Android App 解析后用自己的 L2 + 本机引擎执行 `STREAM_OPEN`/映射，不经过浏览器。
- Web 端显示「需要手机 App 打开」，不提供“点开就能连”。
- 如果用户没有安装 App，退回显示连接地址/端口与所需凭证，不把秘密塞进 QR。

### 安全边界（必须写进实现和 UI）

- ticket 只存 hash，一次性核销；TTL ≤ 2 分钟；按用户/IP 限速；审计
  `qr_issue`/`qr_redeem`/`qr_denied`；
- 二维码只放 fragment，避免 Referer/日志/截图之外的服务端日志泄露；
- 服务 cookie 的 scope 限定 `/proxy/<service_id>/`，不能读聊天 API；
- 二维码等同于临时 bearer：UI 显示倒计时、关掉即作废；截图警告；
- 二维码本身不提供 E2EE；传输仍是 TLS 1.3，服务端仍可见明文（当前 DESIGN 非目标）；
- 公共证书/S1 仍然是“手机扫码打开 https URL 零安装”的部署前置，不是 QR 逻辑本身。

## 4. 建议的落地顺序

1. **先做本轮的**：服务页层级 + 状态文案 + Android 返回黑屏（已做）。
2. **P1** 后端 `qr_tickets` 表 + `/v1/qr/tickets` + `/v1/qr/redeem`（login kind），
   前端「临时登录」对话框 + QR 生成/倒计时；两个浏览器互扫验证。
3. **P2** 服务页 `扫码访问`（仅 HTTP/WebDAV）+ `/proxy` 服务 cookie 分支；
   TCP 服务只出 App 深链。
4. **P3** 原生扫码入口（相机 Intent/ZXing/ML Kit 任选）与 Android 深链处理。

QR 编码器选型：可在前端加一个成熟的小型 qrcode 依赖，或沿用零依赖原则自写
（容量/纠错表约 300 行）；这是实现细节，不改变上面的安全模型。
