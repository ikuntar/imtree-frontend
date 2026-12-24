# 后端交接：桌面端 / 移动端在软件内配置服务与共享目录

- 前端仓库：`~/project/imtree-frontend`，基线 `e772ad5`（本交接文档随其后的 docs 提交落盘）
- 后端仓库：`~/project/imtree`，基线 `82883e7`（工作区另有未跟踪 `BACKEND-HANDOFF-20261112.md`，未动，不影响本结论）
- 日期：2026-12-24
- 需求口径（用户原话）：桌面端和移动端要能在**软件内**配置（注册 / 声明）服务与共享目录，而不是只在节点配置文件里写。
- 结论：**当前后端（到 `82883e7`）不满足这个需求。** `82883e7` 新增的是节点 LAN 转发入口与客户端自动回落（数据面优化），没有新增资源声明 / 节点身份入口。下面给出可复现证据、目标模型、最小改动清单与验收线。
- 改契约要先说：新增 HTTP 端点 / 字段 / 错误码请先落 `docs/API.md`、`docs/PROTOCOL.md`、`docs/DESIGN.md`、`docs/ERRORS.md`/`PARAMS.md`，前端按快照同步；本文的字段名都是草案。

## 1. 现状事实（逐条带 file:line）

### 1.1 服务/共享目录只能由节点在节点口经 mTLS + `SVC_REG` 声明

- 生产装配强制节点 mTLS：`cmd/imtreed/main.go:424` 调 `apiSrv.SetRequireNodeMTLS(true)`。
- `SVC_REG` 的 mTLS 闸门：`internal/api/stream.go:580` `handleSvcReg`，`:594-600` `requireNodeMTLS && sess.NodeCN()==""` → `ERR_SCOPE_DENIED`；证书 CN 必须等于 `SVC_REG.node_id`（`:601-608`）。
- 节点鉴权仅节点口可用：`internal/api/server.go:364-367` `AUTH(method=node_cert)` → `handleNodeCertAuth`（定义在 `:411`）；`:415-445` 要求 `sess.NodeCN()` 非空、`device_id` 必须是 `node:<CN>`；`device_id` 不符 → `ERR_SCOPE_DENIED`。
- 注册落库：`internal/api/stream.go:663` `persistNodeRegistration` 写 `nodes`/`services`/`shares` 三表；属主解析 `internal/api/shares.go:214-238`（`node_cert` 必须显式 `owner`；不存在 / 停用 → `ERR_SCOPE_DENIED`）。
- 节点侧入口是命令行/配置文件，不是登录态账号：
  - 独立节点：`cmd/imtree-node/main.go:212-216` 读 `-owner` / `-svc` / `-cert` / `-key`（`owner` 必填，旧的 `-user/-pass` 已在 `5031d5c` 移除）。
  - 同机内置节点：`config.json` 的 `node` 节（`internal/config/node_embedded.go`、`cmd/imtreed/embedded_node.go`）由 imtreed 进程内自动签节点证书 + 本机 `:8445` 自注册。
- 节点证书没有 HTTP 签发入口：目前只有 `cmd/imtree-certgen`（离线工具，需 CA 私钥 / 数据目录访问权限）与 `config.node` 自动签；`docs/PROTOCOL.md §3.3`、`§6.1` 也明确“节点证书签发须由管理员控制”。
- `nodes` 表已经有承接字段（`db/schema.sql:276-295`：`id`、`owner_id`、`pubkey`、`cert_serial`、`cert_expires_at`、`tunnel_status`），但 Schema 里没有“自助注册 / 吊销”的接口语义。

### 1.2 没有任何 HTTP 端点可声明服务/共享目录，也没有节点身份接口（实测）

起开发网关（`python3 scripts/dev/gateway.py start`，后端 `82883e7`），用管理员 L2 `access_token` 实测（2026-12-24）：

| 请求 | 状态码 | 返回摘要 |
|---|---|---|
| `GET /v1/shares` | 200 | 正常列表（仅发现） |
| `POST /v1/shares` `{"name":"x"}` | 405 | `ERR_BAD_REQUEST "method must be GET, got POST"` |
| `POST /v1/services` `{"id":"svc:x"}` | 405 | `ERR_METHOD_NOT_ALLOWED "method must be GET, got POST"` |
| `GET /v1/nodes` | 404 | `ERR_BAD_REQUEST "unknown route \"/v1/nodes\""` |
| `POST /v1/nodes` | 404 | 同上 |
| `POST /v1/nodes/enroll` | 404 | 同上 |

- 路由证据：`internal/adminapi/routes.go:101-137` 的 `shares` 只有 `listShares` 与 `shares/{id}/bind`（无 create）；`:203` 的 `services` 只走 `listServices`；`GET/POST /v1/nodes*` 落入默认 404（`routes.go:325-336, 365-367`）。
- 契约证据：`docs/API.md:77-94` 端点表只有 `GET /v1/shares`（§1.11 `docs/API.md:340`）、`GET /v1/services`（§1.20 `docs/API.md:572`）、`POST/DELETE /v1/shares/{id}/bind`（`docs/API.md:622-626`）；没有 `POST /v1/shares`、`POST /v1/services`、`/v1/nodes`。
- 一条命令复现（不需要起网关，直接看契约面）：
  ```bash
  grep -nE 'GET \| `/v1/(shares|services)`|POST/DELETE `/v1/shares|/v1/nodes' docs/API.md internal/adminapi/routes.go
  ```
  实测状态码的上表来自 `scripts/dev/gateway.py start` 后对 `https://127.0.0.1:8443` 的真实 HTTPS 请求（跳过证书校验，因为浏览器口是每进程自签叶，见 `gateway.py` 的 `browser_https_context()`）。

### 1.3 `82883e7` 实际改了什么（与本需求无关的数据面）

提交信息：`82883e7 feat: 新增节点 LAN 转发入口与客户端自动切换回落`。改动只涉及：

- 节点侧 opt-in LAN 转发监听：`config.node.lan_relay:{enabled,listen,advertise}`（内置节点）或 `imtree-node` 的 `lan_relay` / `IMTREE_NODE_LAN_RELAY_*` / flags；独立节点证书用 `imtree-certgen -server`（`docs/PARAMS.md` LAN 条目、`cmd/imtree-node/main.go`）。
- 协议新增 `STREAM_OPEN(lan_relay=true)`、一次性 ticket（TTL 15s）、`LAN_AUTH_REQ(0x92)`/`LAN_AUTH_RESP(0x93)`、`SVC_REG.lan_relay → SVC_LIST.node.relay`（`docs/PROTOCOL.md §6.4`）。
- 引擎 `pkg/imtreeclient` 自动先试 LAN、未转发业务字节前失败回落云端 relay（`pkg/imtreeclient/ops.go:482+`、`pkg/imtreeclient/events.go` 新增 `KindLanRelay`）。
- **没有**改 `internal/adminapi`、`docs/API.md`，没有新增任何注册/声明端点；服务的 `services`/`shares` 仍只能由节点在节点口注册（§1.1）。
- 对前端的直接影响：`apps/desktop/go.mod:44` `replace imtree => ../../../imtree` 会自动拿到新引擎；`apps/desktop/go test ./...` 在 `82883e7` 上通过，**无需改前端代码**；重新构建 exe/APK 即获得“优先 LAN 转发、失败回落云端”。`SVC_LIST.node.relay` 是只增字段，现有 UI 按未知字段忽略。它不改变“App 里没有节点/声明入口”的事实。

### 1.4 桌面壳 / Android 目前只是消费方，不能当节点

- 桌面壳引擎只构造客户端：`apps/desktop/internal/engine/engine.go:102-137`（`imtreeclient.Client{...}`，没有 `noded` / `NodeCore` / `SVC_REG`）。
- 全局搜索 `apps/desktop`（排除 `third_party`）与 `apps/android`、`apps/desktop/cmd/android-shell` 无 `noded` / `embeddednode` / `SVC_REG` / `node_cert` 代码。
- 后端 `internal/noded` 是 Go internal 包，前端模块（`apps/desktop` 是独立 module，靠 `replace imtree => ../../../imtree` 只引 `pkg/imtreeclient`）不能 import；必须后端提供公共包或由前端分发 `imtree-node` 二进制。
- 前端能做的只有消费/授权（`packages/core-ts/src/http.ts:543 services()`、`:614 shares()`、`:661/:666 bind/unbind`；`apps/web/src/lib/ServicesPane.svelte:132` 空态文案与行内只有“分享 / 临时分享”；`AccountPane.svelte:581` 只列共享目录并挂载；`ConvResources.svelte` 只能 bind/unbind）。没有创建服务或共享目录的表单，也没有 `POST` 端点可调。

## 2. 目标模型与不变量（建议方案，待后端确认）

- **一个已登录真实账号可以拥有 N 个“本机节点”**（每个 App 实例一个 node）。节点身份仍是 mTLS 客户端证书（`AUTH(method=node_cert, device_id=node:<CN>)`，仅节点口 `:8445`），**保留现有 `SVC_REG` / `node_cert` / 节点口 8445 协议与旧节点兼容**，服务端不改资源鉴权语义。
- **认证与授权**：只有登录用户能为**自己**领取节点证书；服务端在签发时把 `node_id → user_id` 绑定落库（`nodes.owner_id` 已有）；注册时若该节点是自助签发的，强制 `SVC_REG.owner` 与绑定账号一致（或用绑定账号覆盖），不采信客户端任意声明。不能让自助签发破坏现有 `PROTOCOL §6.1` 的“节点证书=哪台机器在注册，`owner` 单独声明”的边界——自助后证书不再由管理员独占，必须由服务端绑定 owner，否则任意登录用户可拿证书声明 `owner=他人` 并抢占新资源。
- **私钥不进服务端**：App 本机生成密钥对与 CSR，`POST` 给服务端签叶证书；服务端只存 `pubkey/cert_serial/cert_expires_at`（`nodes` 表），响应只回证书 PEM（不回私钥）。
- **资源模型不变**：`services`/`shares` 仍由节点经 `SVC_REG` 全量声明；`services.registered_by`、`shares.owner_id`、三层模型（资源/授权/引用）、`bind_conv`/`public`、`GET /v1/shares` 可见性、grants/temp-share、审计 `node_register` 全部沿用。v1 不做“云端在线编辑节点本机路径/证书”（原设计边界保留）。
- **LAN relay 不是本需求**：`82883e7` 已落地；App 若打开 `lan_relay`，还需要一张 ServerAuth-only、CN/DNS=`node_id` 的节点入口证书（`imtree-certgen -server` 同款）。建议在同一个 enroll/续期接口里按 CSR 一并签发（或独立端点）。
- **平台边界**：Web 浏览器不能当节点（既有 D6 边界不变）；桌面壳（Wails Go）与 Android App（Go 进程 `libimtreeshell.so`）内嵌节点；Android 的目录选择（SAF DocumentsProvider 仍未做）、前台服务保活、nativeLibraryDir exec 规则沿用现有实现边界。
- **不用改的**：`SVC_REG`/`SVC_LIST`/`STREAM_OPEN` 帧格式（无需新帧）；`node_cert` 鉴权；`imtree-node`/`config.node` 的既有配置方式；`/v1/shares/{id}/bind`；`/files`、`/proxy`。前端 TS 核心无需改协议，只要后端先给 HTTP 端点，Web 壳由前端加 UI。

## 3. 改动清单（P0/P1/P2，每项可独立交付）

### P0-1 后端：节点自助领取与生命周期 HTTP 端点（必须先做）

- `POST /v1/nodes/enroll`（L2 Bearer）：请求 `{ node_id?, name?, csr_pem, lan_csr_pem? }`，服务端校验 `node_id`（`[A-Za-z0-9._-]{1,64}`，全局唯一；不传则服务端生成），解析 CSR、用现有 CA 签 `ClientAuth` 叶证书；响应 `{ node_id, owner: "user:<uid>", cert_pem, ca_pem?, cert_expires_at, lan_cert_pem? }`。落库 `nodes` 行，`owner_id` = 当前 uid，`pubkey/cert_serial/cert_expires_at` 写入；审计 `node_enroll`（安全事件）。
- `GET /v1/nodes`：只列表本人节点（`id/name/owner/online/tunnel_status/last_seen/cert_expires_at/created_at`）；admin 可看全部（或加 `?all=1` 仅 admin）。
- `POST /v1/nodes/{id}/renew`：到期前窗口内重签（同 CSR 流程），审计 `node_renew`。
- `DELETE /v1/nodes/{id}`：本人或 admin 吊销：写 `nodes` 吊销/删除，踢节点隧道并清理该节点内存服务条目与注册表（复用 `UnregisterProvider` 语义），审计 `node_revoke`。停用用户时级联吊销其全部自助节点。
- 安全：`handleSvcReg` 对“有 enroll 绑定记录的节点”强制 `SVC_REG.owner` 解析结果 == 绑定 uid（不符回 `ERR_SCOPE_DENIED`，审计 `svc_reg_denied`）；老节点（无绑定记录，靠 `config.node` 自签/静态证书）行为不变。复用 `KindLogin`/`KindHTTP` 限速，加每用户节点数上限（建议先 8，写入 PARAMS）。
- 现有 `nodes` 表已够用；如加列（如 `enrolled_by`/`revoked_at`）只增，走 v18 迁移。

### P0-2 后端：给 App 可嵌入的节点核心（二选一，请拍板）

- **方案 A（推荐，免分发二进制）**：把 `internal/noded` 的稳定出口迁/包装到 `pkg/nodecore`（或 `pkg/imtree-node`）公共包，暴露 `NodeCore` 构造（cloud addr、CA PEM、node_id、cert/key PEM 或内存凭据、owner、services、shares、lan_relay 配置）、`Run(ctx)` 与状态事件。`cmd/imtree-node` 改成这层包装。Wails 与 Android Go 壳走 `replace imtree` 直接 import（与 `pkg/imtreeclient` 同一路径）。
- **方案 B（前端分发二进制）**：前端把 `imtree-node` 二进制随桌面壳/APK 打包（Android 按 `lib*.so` 放 `jniLibs` 走现有 nativeLibraryDir exec 方案），App 写 `node.json` 拉起子进程。后端不迁包，但版本同步、签名校验与 APK 体积由前端承担。
- 需要的能力：节点证书/私钥从 App 凭据库（Windows DPAPI / Android Keystore，现有 `internal/secretstore` 同款即可）读入而非写盘；节点状态可被 UI 查询；停止时优雅断开。

### P0-3 前端（后端 P0-1/P0-2 落地后）

- 桌面壳与 Android 壳新增「本机资源 / 成为资源节点」页面：节点启停与状态（是否已 enroll、online、lastErr）、本机服务表（service_id、名称、协议 tcp/http/ws、本机 host:port、可选 bind_conv、LAN relay 显式开关）、共享目录表（name、选择本机目录、可选 bind_conv）；保存 = 本地配置 + 重启/SVC_REG 重注册（不落云端在线编辑表）。
- 首次进入登录态下自动/手动 enroll，证书存凭据库；登出/停用清证书并停节点；多节点用名称区分；Android 目录选择若 SAF 未落地（见 `docs/ANDROID.md` 待办）需先补选择器，桌面用原生目录对话框。
- 现有服务页/共享目录页无需重做：`owner` 来源徽标、`share`、`bind` 已经支持；文档快照已同步到 `82883e7`（本轮另提交）。

### P1

- 证书续期（到期前 30 天自动 renew）、吊销界面、节点管理页（与设备列表并列）；
- LAN relay ServerAuth 证书签发（P0-1 的可选 `lan_csr_pem` 或独立端点）+ UI 显式风险提示（`lan_relay` 默认关）；
- 管理员节点列表/强制吊销；审计动作筛选 label 补 `node_enroll`/`node_renew`/`node_revoke`。

### P2

- 云端在线编辑节点服务/目录声明（可省略：App 本地改配置重注册即可）；
- 局域网发现/二维码配对等。

## 4. API 草案（最终命名/字段由后端定）

```http
POST /v1/nodes/enroll          # L2 Bearer；只为自己签发
{ "node_id": "win-laptop-7f3a", "name": "笔记本", "csr_pem": "-----BEGIN CERTIFICATE REQUEST-----..." }
→ 200 { "node_id": "win-laptop-7f3a", "owner": "user:u-alice",
        "cert_pem": "...", "ca_pem": "...", "cert_expires_at": "2027-01-25T...",
        "lan_cert_pem": "..."? }
错误：400（CSR/字段非法）、401、409 `ERR_CONFLICT`（node_id 已占用）、
      429 `ERR_RATE_LIMITED`、403 `ERR_SCOPE_DENIED`（超节点数上限可用 ERR_BAD_REQUEST 或新码，新增码请先写 ERRORS.md）

GET /v1/nodes                  # 列表本人节点（admin 可选全部）
→ 200 { "nodes": [{ "id": "...", "name": "...", "owner": "user:u-alice",
                    "online": true, "tunnel_status": "up", "last_seen": 176..., 
                    "cert_expires_at": "2027-01-25T...", "created_at": 176... }] }

POST /v1/nodes/{id}/renew      # { "csr_pem": "..." } → 同 enroll 响应（无 lan_cert_pem 时）
DELETE /v1/nodes/{id}          # 本人或 admin → 200 { "id": "...", "revoked": true, "kicked": true }
```

- 不新增错误码也行（复用 `ERR_BAD_REQUEST` / `ERR_SCOPE_DENIED` / `ERR_CONFLICT` / `ERR_RATE_LIMITED`）；若加 `ERR_NODE_LIMIT` 等请先写 `docs/ERRORS.md` + `conformance/errors.json` 对拍。
- 审计动作：`node_enroll`、`node_renew`、`node_revoke`（安全事件，必录）；参数（node 数上限、CSR 大小上限）写 `docs/PARAMS.md`。

## 5. 迁移（只增不改语义）

- `nodes` 表已有 `id/owner_id/pubkey/cert_serial/cert_expires_at/tunnel_status/last_seen/created_at`（`db/schema.sql:276-295`），可先不加列：enroll 成功即插/更新该行，`owner_id`=当前 uid，`pubkey`=CSR 公钥，`cert_serial`/`cert_expires_at`=签出值。
- 若需“吊销/来源”区分，新增列（`enrollment_source`/`revoked_at`）走新迁移（当前最高 v17，`internal/store/migrations.go:75`），只增不删；旧 `imtree-node` 静态证书节点（无 enroll 行）继续走原逻辑（`SVC_REG.owner` 显式声明）。
- `services`/`shares`/`grants` 表结构不用改；`SVC_REG`/`SVC_LIST` 帧不用改。

## 6. 可脚本化验收线

- **后端脚本（必过）**：
  1. alice L2 请求 `POST /v1/nodes/enroll`（本地生成 CSR）→ 200，`cert_pem` 可被 `openssl x509` 解析出 CN=node_id、EKU=ClientAuth、issuer=imtree Root CA；`GET /v1/nodes` 恰有 1 条且 `owner=user:u-alice`。
  2. bob 用自己的 L2：不能 `DELETE`/`renew` alice 的节点（403/`ERR_SCOPE_DENIED`）；bob 用相同 `node_id` enroll → 409 `ERR_CONFLICT`；bob 拿自己证书起节点，`SVC_REG.owner="alice"` → `ERR_SCOPE_DENIED`。
  3. 用 alice 的证书+私钥启动节点（独立 `imtree-node` 或 `pkg/nodecore`），声明服务 + 共享目录（`owner=alice`）→ `GET /v1/services` 出现 `source=owner`、`node_online=true`；`GET /v1/shares` 出现 `visible_reason=owner`；bob 列表看不到未授权资源。
  4. alice `DELETE /v1/nodes/{id}` → 节点连接断开、`SVC_LIST` 不再含该节点服务、用旧证书重连被拒；`nodes.tunnel_status` 与审计出现 `node_revoke`。
  5. 管理员停用 alice → 她的自助节点被吊销且重连失败；审计包含 `user_disable` + 节点级联记录。
  6. 既有 dev 网关 `python3 scripts/dev/gateway.py start --with-node` 与旧 `imtree-node`（静态证书/`owner` 配置）回归不变。
- **前端/壳脚本（后端落地后）**：
  1. 桌面壳（Wails）：登录 alice → 进入「本机资源」→ 添加本机服务（本地起测试 HTTP `127.0.0.1:<port>`）→ 启动节点 → 用另一账号（经分享授权）或同一账号在 `/v1/services` 看到并映射连接成功；添加共享目录（选临时目录）→ 绑定测试群 → 另一设备经云端流式拉取文件校验字节一致。
  2. 重启 App：无需重新 enroll（证书/节点配置在凭据库/本地）；节点状态自动重连在线；登出清证书并停止节点。
  3. Android 真机（LG G8/Android 10）：同上 + 证书存 Keystore + 前台服务存活；`imtree://share` 仅转发模式不被本改动影响。
- 采信口径：两端脚本的实际输出 + 状态码/条目数写进回执；不以“代码已写”代替。

## 7. 风险与边界（必须写进协议/设计）

- **越权 / 归属伪造（最高优先）**：当前节点证书由管理员控制，所以 `SVC_REG.owner` 可以为任意活跃账号（`docs/PROTOCOL.md §6.1` 明说这是攻击面）；一旦允许用户自助领证，必须在服务端把 `node_id` 与签发账号绑定并在 `SVC_REG` 强制校验，不能让 App 自报 `owner`。这是本需求最重要的设计变更点，需要改 PROTOCOL/DESIGN 说明。
- **审计放大**：enroll/renew/revoke 与 `SVC_REG` 都可被登录用户触发；需每用户节点数/重注册频率限速，但 enroll/revoke 仍必录审计；证书序列号/公钥可查。
- **Android 平台**：私钥必须进 Keystore（现有 DPAPI/Keystore 经验见 TASKS 安全整改）；前台服务保活/Android 14 FGS 类型沿用现有实现；共享目录选择依赖 SAF DocumentsProvider（当前仍是待办，见 TASKS）；节点服务只监听 `127.0.0.1`，LAN relay 显式 opt-in。
- **兼容**：旧节点（静态证书 + `node.json`/`config.node`）行为不变；`SVC_REG/SVC_LIST` 不改帧；新增 HTTP 端点为只增。`82883e7` 的 LAN relay 独立于本需求，不阻塞。
- **不做**：浏览器（Web）作为节点；云端在线改节点本机路径/证书；UDP 与 `/proxy/` 走 LAN relay（`82883e7` 已明确边界）。

## 8. 需要后端拍板的最小问题（请逐条回执）

1. 嵌节点核心走 **方案 A（公开 `pkg/nodecore` 包）** 还是 **方案 B（App 分发 `imtree-node` 二进制）**？
2. enroll 走 **CSR 签发（私钥不出 App，推荐）** 还是服务端生成并回传私钥？
3. `node_id` 客户端指定（唯一性冲突 409）还是服务端统一分配？
4. 自助节点的 `SVC_REG.owner`：强制等于绑定账号 / 忽略客户端值用绑定账号 / 其他？
5. LAN relay 的 ServerAuth 证书是否在 enroll 里一并签发（还是单独端点）？
6. 新错误码是否必要（建议先复用现有码；若加请更新 `conformance/errors.json` 对拍流程）？

---

附：本轮快照同步依据 `docs/PROTOCOL.md §6.4`（LAN relay）、`docs/PARAMS.md`（`lan_relay` opt-in）、`docs/DESIGN.md`（LAN 节点转发裁决）；前端基线提交 `e772ad5` 已包含对 `83f7cd0` 的契约同步（消息不可编辑/邮件配置/能力探测等）。
