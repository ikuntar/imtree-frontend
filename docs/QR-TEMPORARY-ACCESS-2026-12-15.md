# 服务页与扫码临时访问设计（2026-12-15）

状态：§3（临时服务分享）已于 2026-12-17 按 `docs/TEMP-FORWARD-DESIGN-2026-12-15.md` 全部落地（后端 `POST/GET/DELETE /v1/temp-shares`、`POST /v1/temp-shares/{id}/stop`、`CloseByShare` 实时断流、UI 5/10/15/30 分钟可选 TTL，以及 2026-12-18 审计加固后的 Android `imtree://share` 显式确认页与独立转发引擎隔离）；§2（扫码临时登录）仍为待实现规划。
协议 v1 冻结；新增 HTTP 端点属于控制面扩展，不改帧格式。
> **生产证书提示**：裸公网 IP + Let's Encrypt 6 天短期证书容错窗口极窄，生产部署建议优先绑定域名 + 标准 90 天证书并配齐续期告警。

## 0. 方向约定（先纠正）

**二维码展示在要登录/要打开服务的网页或桌面端，手机 App 扫。**
不让电脑用摄像头扫手机，也不把用户名、口令或 refresh token 放进二维码。
二维码里只有高熵、短时、一次性的 request id/ticket。上一条把 A/B 写成通用
“设备”没说方向，容易被读成电脑扫手机，这里固定为“电脑显示、手机扫”。

## 0.1 审查发现（实现前必须先修正的点）

这份设计整体可行，但直接照抄会踩下面几处，默认修正如下：

1. **“有 App 就用 App”不能靠网页检测**：网页无法可靠知道 App 是否安装。
   修正：二维码/链接直接指向 **服务器地址** `https://host:8443/s#<ticket>`；落地页不自动
   检测 App，而是固定提供「在 imtree 中打开」按钮（`imtree://share?server=...&ticket=...`），
   浏览器能处理该资源类型时再显示「在浏览器打开」。用户自己选路径，不用网页猜。
   App 深链必须带 **server 地址**（ticket 本身不包含云端 host）和 CA 信任方式。
2. **`svc:forward` 目前不存在**：`grants` 的 DDL CHECK、`grantPerms`、agent scope 白名单
   都只有 `svc:connect`；不改 schema 就无法“只转发拥有转发权的资源”。
   修正：新增迁移重建 `grants` 的 CHECK 加 `svc:forward`，`POST /v1/grants` 允许
   属主签发 `svc:forward`；临时转发校验必须用 `svc:forward`，不能用 `svc:connect` 代替。
3. **访客不能拿完整 L2**：临时转发 token 必须限定 `service_id` + `svc:connect`。
   复用现有 agent 凭证：为 `agent:<share-id>` 写一条限时 grant，再 `IssueAgentToken`
   （TTL≤1h，实际≤10 分钟）；不要把 owner 的 L2/refresh 给访客。
   `/proxy` 的 verifier 需同时接受 `VerifyAgentToken`，但只允许 `/proxy/<该服务>/`；
   `/v1/*` 继续拒绝 agent。
4. **浏览器 cookie 与协议范围**：`/proxy` 现在只收 Bearer；某些服务 `proto=ws`/`tcp`/`udp`
   不能被浏览器当页面打开。修正：只有 `proto=http`（WebDAV/HTTP）走浏览器 cookie；
   `ws` 不在浏览器路径承诺；`tcp/udp/ssh` 只给 App 深链。落地页先用 ticket 查元数据
   （不消费），用户选路径时再 redeem；ticket 只在 redeem 时原子核销一次，避免“先试
   App 失败导致浏览器/App 二选一不可用”。
5. **撤销要能停活跃会话**：agent token 是自包含 JWT，撤 grant 只能阻止新 `STREAM_OPEN`；
   已在跑的 HTTP 请求/流不会自动断。修正：临时转发打开的流在绑定表记录 `share_id`，
   `DELETE /v1/temp-shares/{id}` 撤销时同时关闭该 share 的活跃流/代理请求；否则 UI
   “停止转发”只是名义上的。若实现成本超预算，至少给所有 guest 流加 10 分钟硬超时并
   在 UI 明确写出。
6. **手动管理边界**：属主看/撤销自己签发的临时转发；接收方只能停止本地转发，不能
   撤销别人的 ticket；管理员审计只读；所有 `temp_forward_*` 审计包含 share id/service，
   不写 ticket 明文。

> 结论：设计方向没有问题，但第 1–4 点必须先落实到 schema/鉴权/落地页契约，再写代码；
> 否则会出现“扫码只有 App 能开、`svc:forward` 无法校验、访客拿过高权限、撤销不生效”。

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

### 流程（桌面网页登录，手机 App 扫）

1. **桌面浏览器**（未登录）打开登录页，点「用手机扫码登录」：
   `POST /v1/qr/login/start`（无需登录）
   `{device_name:"Chrome · Windows", ua}` → `{request_id, expires_at, qr_url:"https://host/qr#<request_id>"}`
2. 桌面显示二维码 + 90 秒倒计时；二维码里**只有** `#request_id`，没有用户名/口令。
3. **手机 App**（已登录）扫码，App 通过深链拿到 request_id，调用
   `GET /v1/qr/login/{request_id}` 看到「允许这台浏览器登录？」以及桌面 UA/IP；
   用户点「允许」→ `POST /v1/qr/login/{request_id}/approve`（带手机自己的 L2）。
4. 服务端原子地把 request 从 `pending` 置为 `approved`（affected=0 即失败），
   记下批准用户/设备/时间；桌面通过 `GET /v1/qr/login/{request_id}/status` 轮询到 approved。
5. 桌面用自己的 request_id 兑换 `POST /v1/qr/login/{request_id}/redeem`：
   - 原子置 `consumed`；
   - 给桌面签发一对新的 L2 凭证（独立 `device_id`，出现在手机/账号的设备列表里）；
   - 按 `session_ttl_secs` 限制这次登录的 refresh 生命周期（默认 2 小时）；
   - 桌面存凭证，进入正常 Web 界面。
6. request 过期/已用/撤销 → 统一 `ERR_QR_INVALID`；手机可随时在设备列表吊销桌面。
7. 如果只是「已登录桌面给另一台手机开临时网页会话」，仍由桌面显示二维码、
   手机扫；这是同一 ticket 模型的另一种用途，不是电脑扫手机。

### 为什么不用现有 L1 码

L1 是帧面设备绑定码：首用要求 `proof={pubkey,sig}`（DPoP 式 Ed25519），浏览器没有
稳定的设备密钥，直接复用会把"设备绑定"语义搞乱。QR 登录用独立的一次性 HTTP
request，不碰 L1/L2 协议。

### 不能做什么

- 不在二维码里放用户名/口令/refresh token——二维码会被截图、拍照、转发；
- 不让桌面浏览器用摄像头扫手机（方向固定为电脑显示、手机扫）；
- 不把长期 refresh 复制给临时浏览器；默认登录 request 只换 2 小时会话；
- 不把 QR 端点放在无 TLS 的公网地址上。

## 3. 扫码临时使用某个服务

用户想“临时用一下服务”，要分协议，不能假装网页什么都能连。方向仍是
**桌面/网页服务页显示二维码，手机 App 扫**；服务页不会要求电脑摄像头扫手机。

### 3.0 先分两类接收方（拍板建议）

- **对方有 imtree 账号/已装 App**：优先复用现有 `POST /v1/grants` 给 `user:<id>`
  的 2 小时授权（群用 `conv:<id>` 长期授权）。手机发起分享，服务端记授权；二维码只做
  「打开这个服务」的深链，不承载授权本身。无需账号密码、无需 guest ticket。
- **对方没有账号/只来一次**：才用 **一次性 guest ticket**（下节）。只绑定一个
  `service_id`、短 TTL（建议 5–30 分钟）、一次或少量使用、可撤销；不让访客拥有
  整个账号，也不发邀请码/建临时账号。
- **同局域网**：可作为补充给 `http://手机IP:端口`，但这是服务自身鉴权、且需要显式
  局域网绑定；不作为默认方案，也不把地址当成 imtree 授权。

### 3.1 接收方路径（2026-12-15 拍板）

二维码/链接**直接是服务器地址**：`https://host:8443/s#<ticket>`（ticket 放 fragment，避免
进服务器访问日志）。落地页由服务器地址直接打开，不自动检测 App；页面固定给按钮：

1. **「在 imtree 中打开」**：跳 `imtree://share?server=<URL编码的服务器地址>&ticket=<ticket>`；
   有 App 的用户点它就进 **仅转发模式**（不登录聊天账号、不加载会话/文件/管理台）：
   - 只兑换这一张 ticket，拿到仅对该 `service_id` 有效的短时转发 token；
   - 只显示「临时转发 · 服务名 · 剩余时间 · 停止转发」，可映射到本机回环端口或打开
     浏览器可承载的 HTTP/WebDAV 页面；
   - 退出/过期即停止转发并销毁 token；不写普通账号的聊天库。
   - 阻止用临时转发 token 调消息/云盘/管理 API（服务端 scope 校验）。
2. **「在浏览器打开」**：只在浏览器能承载该资源类型（HTTP/WebDAV，即 `proto=http`）时显示。
   `/s` 落地页兑换 ticket → 设置 `/proxy/<service_id>/` 路径限定的 HttpOnly、Secure、
   SameSite=Strict 短时 cookie → 跳转 `/proxy/...`；不支持 TCP/SSH/UDP/WS 等。
3. **浏览器不能承载**（TCP/SSH/UDP/WS 等）：页面只显示说明和「在 imtree 中打开」以及
   App 下载/深链，不在网页伪装能直连，也不把端口和凭证塞进 QR。

### 3.2 转发权、审计与手动管理

- **转发权**：资源属主天然有 `svc:forward`；非属主必须有显式 `svc:forward` 授权
  （`svc:connect` 只代表能连接，不等于有转发权）。签发临时转发时校验一次，
  打开/重兑换时再校验一次；资源被软删/离线或转发权被撤销后，已有 ticket 立即失效。
- **一律记为临时转发**：`temp_shares` 表记录签发人、service_id、ticket hash、模式
  (`app|browser`)、TTL、最大使用次数、使用记录、撤销时间；审计事件用
  `temp_forward_issue` / `temp_forward_open` / `temp_forward_denied` / `temp_forward_revoke`
  （不是普通 `grant_issue` / `stream_open`），`GET /v1/admin/audit` 可按动作过滤。
- **手动管理**：
  - 属主在服务卡「临时分享」里看到当前临时转发列表（目标模式、剩余时间、已用次数），
    可一条或全部「停止转发」；`GET /v1/temp-shares`、`DELETE /v1/temp-shares/{id}`。
  - App/浏览器接收方页也有「停止转发/退出」，本地立即断开；服务端记录撤销。
  - 到期自动失效；已撤销/过期 ticket 再次扫描统一 `ERR_TEMP_SHARE_INVALID`。
- **QR 内容**：只有随机 ticket（高熵，只存 hash）；不放用户名/口令/L2 refresh。

### 3.3 操作面

- 手机服务卡：`临时分享` → 选择 5/10/15/30 分钟（默认 10）→ 显示二维码 + 倒计时 +
  「复制链接」；QR 由手机显示，对方手机扫。
- 对方的落地页：显示服务器地址页，固定按钮「在 imtree 中打开」；浏览器能处理时再显示
  「在浏览器打开」；不能处理时只给 App 按钮/下载链接。不做自动检测。
- 手动管理入口：服务页「临时转发」列表（属主）+ 「我的」页汇总；接收方 App 的
  仅转发模式页只保留「停止转发」。

### HTTP / WebDAV 服务（已按 `TEMP-FORWARD-DESIGN-2026-12-15.md` 落地）

1. 资源属主或有 `svc:forward` 授权的人在服务卡点「临时分享」：
   `POST /v1/temp-shares {service_id:"node:webdav", ttl_secs:600}`（UI 可选 5/10/15/30 分钟）
   → `{id, ticket, url:"https://host/s#<ticket>", expires_at, mode}`。
2. B 扫码打开 `/s#<ticket>`，落地页可选择「在 imtree 中打开」（`imtree://share?server=...&ticket=...`，App 弹出显式确认框，确认后以独立转发引擎运行，不影响主账号引擎）或「在浏览器打开」（仅 `proto=http`）：
   - 浏览器路径在 `/proxy/<service_id>/` 上设置 **HttpOnly、Secure、SameSite=Strict** 的唯一短时服务 cookie，并跳转 `/proxy/<service_id>/`；
   - 撤销或停止转发时后端通过 `CloseByShare` 实时断开活跃流与代理会话（不再存在 10 分钟撤销滞后）。
3. `/proxy/*` 的服务 cookie 分支只对指定 service、指定短时 scope 放行，不变成全局 L2 登录态。

### TCP / SSH / 任意四层服务（已按 `imtree://share` 仅转发模式落地）

- 统一使用 `https://<host>/s#<ticket>` 落地页 → 「在 imtree 中打开」跳 `imtree://share?server=<encoded>&ticket=<ticket>`；
  Android App 经用户确认后以独立仅转发引擎和临时 `agent_token` 建立单服务回环映射，不写主账号聊天库或 `engine.json`。
- Web 端不承诺浏览器直连四层服务。

### 安全边界（已落实）

- ticket 只存 hash，一次性核销；有效时间 5–30 分钟可选，可随时停止并通过 `CloseByShare` 实时断流；按用户/IP 限速；审计 `temp_forward_*`；
- 二维码只放 fragment，避免 Referer/日志/截图之外的服务端日志泄露；
- 服务 cookie 的 scope 限定 `/proxy/<service_id>/`，不能读聊天 API；
- 二维码等同于临时 bearer：UI 显示倒计时、关掉即作废；截图警告；
- 二维码本身不提供 E2EE；传输仍是 TLS 1.3，服务端仍可见明文（当前 DESIGN 非目标）；
- 公共证书/S1 仍然是“手机扫码打开 https URL 零安装”的部署前置，不是 QR 逻辑本身。

## 4. 建议的落地顺序

1. **先做本轮的**：服务页层级 + 状态文案 + Android 返回黑屏（已做）。
2. **P1** 后端 `qr_tickets` 表 + `/v1/qr/tickets` + `/v1/qr/redeem`（login kind），
   前端「临时登录」对话框 + QR 生成/倒计时；两个浏览器互扫验证。
3. **P2** 临时服务转发：`temp_shares` + `svc:forward` 权限 + `temp_forward_*` 审计；
   服务页「临时分享」与管理列表；HTTP/WebDAV 走 `/proxy` 服务 cookie；扫码落地页
   「App 优先 → 浏览器支持则 Web → 否则 App 链接」。
4. **P3** Android 仅转发模式（`imtree://share/<ticket>`，只兑换该 ticket、只映射/打开
   该服务、停止即销毁）与二维码生成/扫描入口。

QR 编码器选型：可在前端加一个成熟的小型 qrcode 依赖，或沿用零依赖原则自写
（容量/纠错表约 300 行）；这是实现细节，不改变上面的安全模型。
