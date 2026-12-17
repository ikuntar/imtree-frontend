# 临时服务转发实现方案（2026-12-15）

范围：手机/网页上已登录的用户，把自己有**转发权**的一个服务临时分享给他人。
临时**登录**二维码另见 `QR-TEMPORARY-ACCESS-2026-12-15.md` §2，不复用这里的服务 ticket。

## 0. 拍板原则

1. 二维码/链接就是**服务器地址**：`https://<server>/s#<ticket>`（ticket 在 fragment，
   不进访问日志）。
2. 落地页不自动探测 App：固定有「在 imtree 中打开」；浏览器能承载时再显示
   「在浏览器打开」；不能承载只给 App 链接。
3. **浏览器不是转发引擎**：只有 `proto=http`（HTTP/WebDAV）走浏览器；TCP/UDP/SSH/WS
   只走 App。
4. 访客只拿**限定一个服务、短时、可撤销**的凭证，不拿 owner 的 L2 access/refresh。
5. 所有临时转发独立记录、独立审计、可手动停止；不混进普通 grant/share 生命周期。
6. 方向固定：**手机显示二维码，对方手机扫**；不需要电脑摄像头扫手机。

## 1. 权限：`svc:forward`

现有 `grants` 只有 `svc:connect`；临时转发需要单独权限，避免“能连接=能转发”。

- 资源属主天然拥有 `svc:forward`。
- 非属主必须有显式 `svc:forward` grant（`user:<id>` 或 `conv:<id>` 动态成员；TTL 沿用
  现有 user 2h / conv 长期规则）。`svc:connect` 不授予转发权。
- 签发临时分享时校验：服务存在且未软删 + 属主或 `svc:forward` grant。
- **每次 redeem / 每次开流 / 每次 `/proxy` 请求**都重新校验服务状态和转发权；
  服务下线、软删、转发权撤销 → 拒绝新请求。`/proxy` 的逐请求判定走 §6 进程内缓存 +
  撤销事件失效，不在热路径上查 SQLite，也不允许 TTL 宽限。
- 迁移：SQLite 不能改 CHECK，新增 schema_migrations v13 重建 `grants` 表，CHECK 加
  `svc:forward`；`store.grantPerms`、`POST /v1/grants` 服务 `perm` 校验同步放开
  （仅资源属主可签发）。

## 2. 数据模型

### `temp_shares`（一次分享一条）

| 字段 | 说明 |
|---|---|
| id | 应用生成主键 |
| issuer_user_id | 签发者（服务属主，或持有 `svc:forward` 的用户） |
| service_owner_user_id | 服务属主（管理视图判权用；以服务当前 owner 为准） |
| service_id | 只绑定一个服务 |
| ticket_hash | 只存 hash；明文只在创建响应出现一次 |
| mode | `browser` / `app` / `both`（签发时按 proto 决定） |
| forward_grant_id | 非属主签发时引用的 `svc:forward` grant id；属主为空 |
| expires_at | unix 秒；建议 5/10/15/30 分钟，上限 30 分钟 |
| max_uses | 默认 1（一次 redeem；浏览器之后靠 cookie，不重复核销） |
| used_count | 原子递增 |
| revoked_at / revoked_by | 手动或过期；revoked_by 记录 owner/issuer/admin/expired |
| created_at / last_used_at | 审计/管理 |

索引：`(issuer_user_id, expires_at)`、`(service_id, expires_at)`、`(forward_grant_id)`、`ticket_hash UNIQUE`。

### `temp_sessions`（一次 redeem 产生的转发会话）

| 字段 | 说明 |
|---|---|
| id | 应用生成主键 |
| share_id | 外键 temp_shares |
| kind | `browser_cookie` / `app_agent` |
| token_hash | 浏览器 cookie 的 opaque token；只存 hash |
| agent_id | App/代理解析用的临时 agent 主体 id（`tmp-<share_id>-<rand>`） |
| expires_at / revoked_at | 独立短时；≤ share.expires_at |
| created_at / last_seen_at | 管理/审计 |

App 的临时 agent token 由 `auth.IssueAgentToken` 签发，TTL 取
`min(share 剩余, 10 分钟, 1h 上限)`，scope 只用 `svc:connect`；**不写 grants 表**。
`temp_sessions(agent_id)` 是唯一授权记录；服务端 `canConnect` 先查临时授权器
（`TempForwardAuthorizer`：principal=`agent:<agent_id>` 时按 session/share 校验
未撤销、未过期、服务匹配、转发权仍在），命中才放行，否则才回落到原 grants 逻辑。
`/v1/*` 继续拒绝 agent；不创建用户、不写 devices、不写普通账号聊天库。

## 3. API 契约（控制面）

### `POST /v1/temp-shares`（需 L2，属主或 svc:forward）

```json
{ "service_id": "node:webdav", "ttl_secs": 600 }
```

响应：

```json
{
  "id": "ts_...",
  "ticket": "随机高熵一次性明文",
  "expires_at": "2026-12-15T...Z",
  "url": "https://host:8443/s#<ticket>",
  "service_id": "node:webdav",
  "proto": "http",
  "mode": "both"
}
```

- `mode`: `proto=http` 时 `both`（App 深链 + 浏览器），否则 `app`。
- `url` 由配置 `public_base_url` 生成（无配置时按请求 Host/scheme，反代场景必须配）。
- 限速：每用户/每服务并发活跃 share 数上限（默认 5）；`ttl_secs` 夹取 60..1800。

### `GET /v1/temp-shares`（需 L2）

只列**自己签发**的临时分享（含已过期/已撤销，默认 `active` 过滤可查询），返回
`id/service_id/proto/mode/expires_at/used_count/max_uses/revoked_at/created_at`；
不返回 ticket 明文。

### `DELETE /v1/temp-shares/{id}`（需 L2，签发者）

原子 revoke share + 所有 session；同时关闭该 share 的活跃流/
代理请求（见 §5）。重复撤销 200 幂等。**不读写 grants 表**（访客不进入 grants）。

### `POST /v1/temp-shares/inspect`（无需登录，严格限速）

```json
{ "ticket": "..." }
```

返回 `{service_id,name,proto,browser_ok,expires_at}`；**不消费 ticket**，让落地页
决定显示哪些按钮。无效/过期/撤销统一 `ERR_TEMP_SHARE_INVALID`，不泄露原因。

### `POST /v1/temp-shares/redeem`（无需登录，严格限速）

```json
{ "ticket": "...", "client": "browser" | "app", "device_id": "可选" }
```

- 原子核销：`UPDATE temp_shares SET used_count=used_count+1 WHERE id=? AND revoked_at IS NULL
  AND expires_at>? AND used_count < max_uses`，affected=0 → 失败。
- 重新校验服务/转发权/协议：`client=browser` 但 `proto!=http` → 拒绝。
- `client=browser`：创建 `temp_sessions(kind=browser_cookie)`，响应
  `Set-Cookie: imtree_temp=<opaque>; Path=/proxy/<service_id>/; HttpOnly; Secure;
  SameSite=Strict; Max-Age=<剩余>`，返回 `{redirect:"/proxy/<service_id>/"}`；
  **body 不返回 token**。
- `client=app`：创建 `temp_sessions(kind=app_agent)` + 签发 agent token（不写 grants）；
  返回 `{token, service_id, proto, expires_at, server}`（token 只在这一次响应出现）。
- 不在 URL/日志中记录 ticket；响应 `Cache-Control: no-store`。

### `GET /s`（落地页）

服务器地址本身返回的无登录 HTML（静态/服务端模板均可）：

1. 读 `location.hash` 的 `#ticket`；缺失显示“链接不完整”。
2. `POST inspect` 得到服务名/协议/过期时间。
3. 固定按钮「在 imtree 中打开」：
   `imtree://share?server=<encodeURIComponent(location.origin)>&ticket=<ticket>&ca=<self|public>`
   （`ca` 由服务端部署/响应告知，或 App 自行选择）。
4. 若 `browser_ok=true`，显示「在浏览器打开」：`POST redeem {client:"browser"}`
   → 跟随 `redirect`（cookie 已由响应设置）。
5. 若 `browser_ok=false`，只显示 App 按钮 + 下载链接；不显示“在浏览器打开”。
6. 页面不引用第三方脚本；`Referrer-Policy: no-referrer`；ticket 只存在内存/URL fragment。

### `/proxy/*` 的临时代理分支

- 现有 Bearer L2 路径保持不变。
- 新增 cookie 分支：无 `Authorization` 时按 **每个 share/session 唯一 cookie 名**
  （`__Secure-imtree-temp-<share_id>`）读取 cookie，按 hash 查 `temp_sessions`；
  **不能把所有服务共用一个 `imtree_temp` 名**（多 share/多服务会产生 Cookie 碰撞，
  服务端取到错误 session）。校验 kind=browser_cookie、未撤销、未过期、share 有效、
  服务匹配、转发权仍在；只允许 `session.service_id == path` 的 `<service_id>`。
- 路径必须是规范形式：`/proxy/<service_id>/...` 中 `<service_id>` 只允许
  `[A-Za-z0-9][A-Za-z0-9:._-]*`（禁止 `/`、`..`、`%2f/%5c`）；`rest` 禁止 `.`/`..`、
  `//`、反斜杠、编码分隔符和 NUL；解码后必须等于 `path.Clean` 的规范路径，否则 400/404，
  **不静默 clean 后放行**，防止 `/proxy/<svc>/../other` 或编码 `/` 逃出服务根路径。
- 用该 session 关联的临时 agent 主体走 `TempForwardAuthorizer`（不是 grants 表）
  再走与 STREAM_OPEN 相同的连接判定；`/proxy` 的响应不得暴露 session/token。
- 仅 `proto=http` 可走；其他协议回 404/426，不泄露服务存在性。
- 代理请求和流绑定记录 `share_id`，供撤销时关闭。

### App 仅转发模式

- Android 增加 `imtree://share` intent filter / 深链解析；收到后启动**独立、内存态**
  的 ForwardOnly 模式（不登录、不加普通账号库、不加载会话/文件/管理台）。
- App 调用 `POST /v1/temp-shares/redeem {client:"app"}` 拿 agent token；在 `pkg/imtreeclient`
  增加以 agent token 进行 `AUTH(method=agent_token)` 的入口（不新增协议方法），引擎只按
  `STREAM_OPEN` 打开 ticket 指定的 `service_id`：
  - HTTP/WebDAV：本机回环 HTTP 代理/映射，WebView 打开本机 URL；
  - TCP/UDP/SSH：本机回环端口映射，页面显示地址/端口与剩余时间；
  - 只显示「临时转发 · 服务名 · 剩余时间 · 停止转发」。
- 停止/过期/进程退出：关闭本地监听、清内存 token、调用 `POST /v1/temp-shares/{id}/stop`
  （用临时 agent token 或本地 share id）；服务端 revoke session/grant。

## 4. 三条路径的选择

| 接收方 | 结果 |
|---|---|
| 有 App，点「在 imtree 中打开」 | App 仅转发模式，支持该服务协议 |
| 无 App，`proto=http`，点「在浏览器打开」 | 服务端 `/proxy` + 路径限定 cookie |
| 无 App，`proto!=http` | 只显示「在 imtree 中打开」/下载链接；不伪装网页可连 |
| App 深链失败/未安装 | 不自动循环；留在落地页，HTTP 可点浏览器按钮，否则下载 App |

## 5. 审计、手动管理与撤销

- 审计动作（全部带 `share_id`、`service_id`、`mode`，不写 ticket/token 明文）：
  - `temp_forward_issue`（签发）
  - `temp_forward_open`（redeem/打开）
  - `temp_forward_denied`（无效/无权/过期）
  - `temp_forward_revoke`（属主撤销/接收方停止/GC 过期）
  - 临时流 `STREAM_OPEN` 的 detail 追加 `via=temp_forward, share_id=...`（或独立
    `temp_forward_stream_open`，二者取一但统一过滤）。
- **视图隔离（必须按此实现）**：
  - `GET /v1/temp-shares?view=mine`：只返回 `issuer_user_id = 当前用户` 的记录；每个用户
    都可用，非属主转发者也只能看到自己发出的，不能看到属主或其他人的。
  - `GET /v1/temp-shares?view=managed&service_id=...`：仅服务属主可调用，返回该服务
    全部签发记录（含非属主 issuer），显示 issuer 和状态；非属主调用 403。
  - 前端：服务卡属主看「服务管理 / 全部临时分享」；非属主只在自己的「我发出的临时分享」
    看自己记录；两者都显示 issuer/剩余时间/模式/撤销者。
  - `DELETE /v1/temp-shares/{id}`：仅 **服务属主或该 share 的 issuer** 可撤销；属主可撤销
    任何人的，非属主只能撤销自己发出的；非属主不能撤销属主或其他人的（403）。
    撤销审计写 `temp_forward_revoke`，detail 带 `by_role=owner|issuer|admin|system`、
    `reason`，不写 ticket/token。
  - 属主始终有最高撤销权；非属主停止自己记录后，属主视图仍能看到该已撤销记录。
- **签发隔离**：`POST /v1/temp-shares` 记录 issuer 和 `forward_grant_id`；非属主每次
  redeem/开流都按 `issuer_user_id` 当前持有的 `svc:forward` 判定，不能借别人的 grant
  或服务属主身份通过；`svc:connect` 仍不算转发权。
- 接收方：App 仅转发页/浏览器页的「停止转发」只停止自己的 session；属主撤销是
  服务端权威。
- 活跃流：`streamBinding`/`HTTPProxy` 记录 `share_id`；`DELETE` 或接收方 stop 时
  关闭所有关联连接；agent JWT 自包含不能单靠撤授权断已开流，必须做这步。
- 过期 GC：定时把过期 share/session revoke，删 session；审计 `temp_forward_revoke`
  reason=`expired`；不操作 grants。
- **`svc:forward` 管理视图**：`GET /v1/grants` 的 `issued`/`grants` 要包含
  `svc:forward` 行（可按 perm 过滤），`GET /v1/services` 给属主标 `can_forward`；
  前端「我分享的」区分「普通连接授权」与「转发授权」，临时分享列表单独一栏；
  管理端审计只看 `temp_forward_*`，不把访客写进 grants 表。
- **级联撤销闭环**：
  - 服务软删/摘除/节点离线：所有该服务 temp_share revoke，关闭活跃流；redeem/代理
    每次重查服务状态与转发权。
  - **属主收回某人的 `svc:forward` grant**：同一撤销事务里查出
    `temp_shares.forward_grant_id = grant_id` 的全部记录（含已 redeem 的 session），
    逐条 revoke share/session → 调用 `CloseByShare(share_id)` 掐断所有活跃长连接 →
    清 auth 缓存 → 写 `temp_forward_revoke`。**不能只靠“下次重查转发权”**，否则已建立的
    长连接/SSE/WebDAV 流会继续传；重查只用于兜底新请求。
  - 群/会话型 forward grant：解散时所有引用该 grant 的 share 全量级联；成员退群/被踢时
    只级联 `forward_grant_id=该 grant AND issuer_user_id=该成员` 的 share（其他成员不受
    影响），并立即 `CloseByShare`；每次新请求再动态校验成员资格。
  - 撤销 grant 的实现必须接入通用 `Store.RevokeGrant` 钩子/服务层（不能只改 grants 行）；
    管理员/属主/群解散任何入口撤销 grant 都走同一级联，测试覆盖。
  - 管理员停用用户：该用户作为 owner 的 temp_share 全部 revoke/session 关闭；被停用
    用户作为接收方的 session 也拒绝。
  - 所有级联在同一事务/任务里落 `temp_forward_revoke` 审计；不能只删行或只置 grant。

## 6. `/proxy` 每请求鉴权：不走 SQLite

每次 `/proxy` 请求都查 `temp_shares`/`temp_sessions`/`grants` 会与写入争 SQLite 读锁，
增加尾延迟；改为**进程内授权缓存 + 事件失效**：

- 缓存键：cookie/agent token 的 hash；值：`{share_id, service_id, issuer, expires_at,
  forward_grant_id}`，不含明文 token；`RWMutex` 保护，读路径 O(1)。`/proxy` 命中缓存
  不查数据库；未命中（首次/重启/刚失效）才做一次只读查询并回填。
- 撤销/级联统一走失效函数：`RevokeTempShare` 删除该 share 的全部缓存并 `CloseByShare`；
  `RevokeGrant` 级联删除引用该 grant 的 share 缓存并逐个 `CloseByShare`；服务摘除、
  用户停用、群成员变化同样调用；过期由定时器在内存中判断并淘汰。缓存条目带到期时间，
  命中时先判到期，绝不返回宽限期。
- 撤销路径是单进程内同步失效：当前 `imtreed` 单进程部署下，撤销后新请求立即 403、
  已开流立即关闭，无“等 TTL 才失效”的窗口。若未来多实例，必须改用共享失效（如
  版本号/消息总线）或每请求查共享状态；**不能让每个实例各自缓存且假设能即时失效**。
- 服务在线状态/引擎注册表本来就在内存，放同一套变更事件里；不要把 `/proxy` 做成
  每请求一次服务表 + 会话表 + grant 表三次查询。
- 缓存未命中时只允许单次读取 + 回填，不递归查询；失败按拒绝处理（fail closed）；
  `/proxy` 对同一 session 的并发首请求合并回填，避免缓存击穿。
- 测试：在 1.6GB SQLite 上跑 `/proxy` 高频请求，证明请求路径无 `SELECT`；
  撤销后 100ms 内新请求 403、活跃流被关闭；进程重启后从 DB 恢复仍正确。

## 7. 安全清单

- ticket 256bit 随机、只存 hash、一次性、短 TTL；inspect 不消费；redeem 原子核销。
- 不在 QR/URL query 放 ticket（fragment 除外）；不把 ticket/agent token 写日志/审计。
- 临时 token 只 scope `svc:connect` + `temp_sessions` 单服务授权（不写 grants）；`/v1/*`
  拒绝 agent；不能读聊天/文件/管理；不创建用户/邀请码/长期 refresh。
- 浏览器 cookie：**每个 share/session 唯一名**（`__Secure-imtree-temp-<share_id>`）+
  HttpOnly + Secure + SameSite=Strict + Path=/proxy/<service_id>/；服务端只按 cookie
  值查 session，不靠 cookie 名/Path 推断服务；不能访问 `/v1` 或其他服务。
- `/proxy` 路径必须严格规范化：service_id 白名单、禁止 `/..`/编码分隔符/反斜杠/`//`；
  解码后与 `path.Clean` 不一致即拒，禁止静默 clean 放行（根路径逃逸/跨服务绕过）。
- 落地页无第三方脚本、无自动跳转循环；`Referrer-Policy: no-referrer`。
- 所有临时转发独立于普通 grant；服务/转发权/账号状态变化即时拒绝。
- 仍不做 E2EE：临时 HTTP/WebDAV 代理处明文可见；文档与 UI 必须写明。

## 8. 实施顺序（每步独立可验）

1. **DB/权限**：schema_migrations v13 重建 grants（svc:forward）+ temp_shares/temp_sessions
   v14；`svc:forward` 校验/API/单测；agent scope 不变。
2. **后端签发/管理**：`POST/GET/DELETE /v1/temp-shares`（mine/managed 视图隔离）、
   inspect、redeem；临时 agent token + `TempForwardAuthorizer`（不写 grants）；
   `/proxy` 授权缓存 + 失效钩子；审计；GC；测试。
3. **浏览器路径**：`/s` 落地页、cookie、`/proxy` 临时分支、路径隔离测试；HTTP/WebDAV 真链。
4. **前端**：服务卡「临时分享」QR/倒计时/复制链接、临时转发管理列表、我的页汇总；
   QR 编码器可以加小依赖或自写（D7 放宽）。
5. **Android 仅转发模式**：`imtree://share` intent、`AgentToken` 登录入口、ForwardOnly UI、
   本地映射/代理、停止/过期；普通聊天库不触碰。
6. **撤销收口**：活跃流登记/`CloseByShare`、撤销 `svc:forward` 的 grant→share 级联、
   服务/群/用户停用级联、stop 端点、过期 GC、审计过滤、管理员查询。

当前状态（2026-12-17）：**阶段 1–6 + Android 仅转发模式均已落地**；后端/前端/Android 均提交并通过验证。
Android 实现与上文设计一致：`imtree://share?server=&ticket=` → `MainActivity` 调本机壳
`/__shell/ForwardRedeem`（按系统根/内置开发根 CA 重试 redeem，client=app）→ 以内存态
`AgentToken` 启动单服务引擎（`OnlyService` 纵深校验，`StatePath` 为空，不碰聊天/engine.json）
→ WebView 载入 `/?forward=1` 的 ForwardOnly 视图（只显示服务/协议/本地地址/倒计时/停止）。
本地映射统一走回环 TCP 端口；`proto=http` 额外给「在浏览器打开」（经 `imtree-open://mapping`），
其余协议显示地址供调用方使用。停止/到期/返回退出均关闭本地引擎并调用
`POST /v1/temp-shares/{id}/stop`（接收方 agent token）；`ForwardStatus` 不下发 token。
已用 LG G8（Android 10，arm64 debug 包）实测：深链进入仅转发、`node:webdav` 本地映射
PROPFIND 207、停止后数据库 `temp_forward_revoke` + `recipient_stop` 且分享不可再用；
撤销/已用 ticket 返回「分享不存在或已失效」。
