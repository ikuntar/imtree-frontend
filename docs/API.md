# imtree HTTP API 参考(v1)

> 适用范围:云节点 `imtreed` 暴露的 HTTP/WS 面。
> 实现依据:`internal/adminapi`(`/v1/*`)、`internal/files`(`/files/*`)、`internal/api/httpproxy.go`(`/proxy/*`)、`internal/transport/ws.go`(`/ws`)、`cmd/imtreed/main.go`(路由装配)。
> 与 `docs/PROTOCOL.md` 冲突时:帧/协议语义以 PROTOCOL 为准;HTTP 字段级契约以本文件为准(本文件只记录**当前实现实际行为**,包括已知偏差)。

## 0. 通用约定

### 0.1 Base URL 与传输

- HTTP 面:`https://<host>:8443`(`listen_addr`,默认只绑 `127.0.0.1:8443`)。
- 服务端使用自签叶证书(TLS 1.3);客户端应 pin 根 CA 的 SPKI SHA-256。
- 帧面另有 `tls://<host>:8444`(裸 TCP,首字节 `0x49` 协商)与 `:8445`(节点 mTLS 隧道);见 PROTOCOL §1/§6。
- 所有请求/响应体为 UTF-8 JSON(下载与缩略图除外),`Content-Type: application/json; charset=utf-8`。

### 0.2 鉴权

| 标记 | 含义 |
|---|---|
| 无 | 不需要 `Authorization`(邀请核销)。 |
| L2 | 请求头 `Authorization` 使用 `Bearer` 方案,值为 access token;任意角色可用。缺失/无效/过期一律 401 `ERR_NOT_AUTHENTICATED`,不区分原因。 |
| Admin | 同上,且 `users.role='admin'`;非管理员 403 `ERR_SCOPE_DENIED`。 |

`access_token` 来自帧面 `AUTH`(method=`password` / `email_code` / `access_token` / `l1_token` / `agent_token`)成功后的 `AUTH_OK`。HTTP 面不接受设备头、Cookie 或 query 参数传凭证。

### 0.3 错误信封

`/v1/*`(`internal/adminapi/errors.go`):

```json
{ "error": { "code": "ERR_BAD_REQUEST", "message": "…", "retryable": false } }
```

`/files/*`(`internal/files/errors.go`)同构,但**附加字段平铺在 `error` 内**(不是嵌套 `extra`):

```json
{ "error": { "code": "ERR_HASH_MISMATCH", "message": "…", "retryable": true,
             "bad_chunks": [2,5], "expected_sha256": "…", "actual_sha256": "…" } }
```

`/proxy/*` 与 `/healthz` 不使用上述信封:代理错误只回状态码 + 标准短语(`http.Error`)。

码 → 状态 → retryable 的完整对照见 **[ERRORS.md](ERRORS.md)**。

### 0.4 通用限制

| 项 | 值 |
|---|---|
| `/v1/*` JSON 体上限 | 64 KiB(`bodyLimit`) |
| `/files` initiate/complete JSON 体 | 64 KiB / 1 MiB |
| 未知 JSON 字段 | `/v1/*` 拒绝(`DisallowUnknownFields`,400);`/files` initiate **忽略**;complete 解析失败按空体处理 |
| 帧上限 | 16 MiB(含 8B 帧头,不含 4B 长度前缀) |
| HTTP 服务端超时 | ReadHeader 10s / Read 120s / Write 300s / Idle 120s |
| 逐请求限速 | `KindHTTP` 240/分钟,按操作者(principal)计;`/files` initiate 另用 `KindUpload` 10/分钟 |

### 0.5 契约来源标记

| 标记 | 含义 |
|---|---|
| **[P§3.5]** | 已在 `PROTOCOL.md` §3.5(账号自助与数据面 HTTP)契约内;本文件补字段级细节。 |
| **[P§5]** | 已在 PROTOCOL §5.1/§5.2/§5.4(分片、hold/GC、下载鉴权)契约内。 |
| **[P§2.1]** | 已在 PROTOCOL §2.1(WS 绑定/连接序)契约内。 |
| **[EXT]** | PROTOCOL 未定义,**本文件即契约**;改动需同步本文件。 |

### 0.6 端点总览

| 方法 | 路径 | 鉴权 | 契约 |
|---|---|---|---|
| POST | `/v1/invites/redeem` | 无 | [P§3.5] |
| GET | `/v1/auth/capabilities` | 无 | [P§3.5] |
| POST | `/v1/auth/email-code` | 无 | [P§3.5] |
| POST | `/v1/account/email-code` | L2 | [P§3.5] |
| GET | `/v1/devices` | L2 | [P§3.5] |
| DELETE | `/v1/devices/{id}` | L2 | [P§3.5] |
| POST | `/v1/password` | L2 | [P§3.5] |
| POST | `/v1/email` | L2 | [P§3.5] |
| POST | `/v1/auth/l1` | L2(见 §1.5) | [EXT] |
| POST | `/v1/admin/users` | Admin | [EXT] |
| POST | `/v1/admin/convs` | Admin | [EXT] |
| POST | `/v1/admin/invites` | Admin | [EXT] |
| DELETE | `/v1/admin/invites/{id}` | Admin | [EXT] |
| GET | `/v1/admin/audit` | Admin | [EXT] |
| GET | `/v1/admin/mail` | Admin | [EXT] |
| PUT | `/v1/admin/mail` | Admin | [EXT] |
| DELETE | `/v1/admin/mail` | Admin | [EXT] |
| POST | `/v1/admin/mail/test` | Admin | [EXT] |
| GET | `/v1/shares` | L2 | [EXT] |
| POST | `/v1/grants` | L2(须资源属主) | [P§3.5] |
| GET | `/v1/grants` | L2 | [P§3.5] |
| DELETE | `/v1/grants/{id}` | L2(须签发者) | [P§3.5] |
| GET | `/v1/convs` | L2 | [EXT] |
| POST | `/v1/convs/{id}/name` | L2(群 owner/群 admin) | [EXT] |
| GET | `/v1/convs/{id}/files` | L2(会话成员) | [EXT] |
| GET | `/v1/services` | L2 | [EXT] |
| GET | `/v1/nodes` | L2(本人;admin 可 `?all=1`) | [EXT] |
| POST | `/v1/nodes/enroll` | L2 | [EXT] |
| POST | `/v1/nodes/{id}/renew` | L2(本人或 admin) | [EXT] |
| DELETE | `/v1/nodes/{id}` | L2(本人或 admin) | [EXT] |
| POST | `/v1/convs` | L2 | [EXT] |
| GET | `/v1/me` | L2 | [EXT] |
| GET | `/v1/users` | L2 | [EXT] |
| POST | `/v1/logout` | L2 | [EXT] |
| POST | `/files` | L2 | [P§5.1] |
| PUT | `/files/{id}/chunks/{idx}` | L2 | [P§5.1] |
| POST | `/files/{id}/complete` | L2 | [P§5.1] |
| POST | `/files/{id}/hold` | L2 | [P§5.2] |
| POST | `/files/{id}/release` | L2 | [P§5.2] |
| GET | `/files/{id}` | L2(属主或会话成员) | [P§5.4] |
| GET | `/files/{id}/thumb?size=256\|1024` | 同下载 | [P§3.5] |
| ANY | `/proxy/{service_id}/{path...}` | L2 | [EXT] |
| GET | `/ws` | 升级后 AUTH 帧 | [P§2.1] |
| GET | `/healthz` | 无 | [EXT] |

**应用自助节点(2026-12-24 拍板,修正版)**:`POST /v1/nodes/enroll`(L2)请求 `{name?, csr_pem, lan_csr_pem?}`,服务端**统一分配** `node_id="app-"+16位小写hex`(≤59 字节,禁客户端指定,防抢内置/静态节点),校验 Ed25519 CSR 后签 ClientAuth-only 叶(CN=node_id,397 天);可选 `lan_csr_pem` 另签 ServerAuth-only 叶(CN/DNS SAN=node_id);私钥只在 App 本机生成,服务端不存不回传。响应 `{node_id,name,owner:"user:<uid>",cert_pem,ca_pem,cert_serial(hex),cert_expires_at(RFC3339),lan_cert_pem?,lan_cert_serial?,lan_cert_expires_at?}`。`POST /v1/nodes/{id}/renew` 同上 CSR 流程(旧证书序列号立即失效并踢旧节点会话);`DELETE /v1/nodes/{id}` 仅软吊销(保留 `nodes` 墓碑,不物理删行),同事务软摘除 `services`、删 `shares`、撤销关联 `grants`/`temp_shares`,提交后踢节点隧道、注销内存服务并清 `lan_tickets`(按 `node_id`),审计 `node_enroll`/`node_renew`/`node_revoke`;停用用户级联吊销其 `enrollment_source='self'` 节点(不误伤内置/静态节点)。`GET /v1/nodes` 只列本人自助节点(admin `?all=1` 可全量):`{nodes:[{id,name,owner,online,tunnel_status,last_seen,cert_expires_at,lan_cert_expires_at?,created_at}]}`(时间为 unix 秒,`cert_*_expires_at` 为 RFC3339)。每个用户活跃自助节点上限 8;enroll/renew 按用户+IP 双键限速;所有错误复用现有码(`ERR_BAD_REQUEST` 超限、`ERR_CONFLICT` 冲突、`ERR_SCOPE_DENIED` 越权、`ERR_RATE_LIMITED`)。

### 0.7 字段时间单位表

前端在边界层归一化时间字段时以本表为唯一依据(同一字段在不同面单位不同,不要按名字猜):

| 字段 | 单位 | 面 |
|---|---|---|
| `users.last_seen` / `devices.last_seen` | unix **秒** | DB / `GET /v1/devices` |
| `grants.exp` | unix **秒** | `POST/GET /v1/grants` |
| `messages.msg_ts` | epoch **毫秒** | 帧面 MSG / PULL_RESP |
| `/v1/convs/{id}/files` 的 `msg_ts` | epoch **毫秒** | `GET /v1/convs/{id}/files` |
| `/v1/convs` 的 `updated_ts` | epoch **毫秒** | `GET /v1/convs` |
| L1 的 `expires_at` | RFC3339 UTC 字符串 | `POST /v1/auth/l1` |
| 审计 `entries[].ts` / `since_ts` | unix **秒** | `GET /v1/admin/audit` |

---

## 1. `/v1/*` 管理面与自助面

路由是手写前缀解析:`/v1/` 后按固定段匹配;未命中 → `404` + `ERR_BAD_REQUEST`。方法不符 → `405` + `ERR_METHOD_NOT_ALLOWED`(2026-10-29 起;此前复用了 `ERR_BAD_REQUEST`)。

### 1.1 POST `/v1/invites/redeem` — 核销邀请码建号 [P§3.5]

无需登录(邀请码即一次性凭证)。按**来源 IP** 走独立严格档 `KindInvite`(**10/分钟/IP**)——核销是账号创建入口,曾经挂在 `KindHTTP` 240/分钟下,等于允许穷举(黑盒红队 D6)。失败尝试同样落审计 `invite_denied`。

请求:

```json
{ "invite_code": "CROCKFORD-BASE32", "username": "alice", "password": "alice-pass",
  "email": "alice@example.com", "email_code": "123456" }
```

- `invite_code` 必填;归一化容忍 Crockford 大小写与分隔符。
- `username` / `password` **必填**(注册只经邀请码建号,2026-10-21 拍板):先建 `member` 账号,再单事务核销(`invites.redeemed_by` 需要真实 user id);核销失败会回补删除本次新建账号。`username` **禁止包含 `@`**(与密码登录标识路由区分),且**禁止为 32 位十六进制**(大小写均拒,保留给用户 ID),违规 → 400 `ERR_BAD_REQUEST`。
- `email` / `email_code` **选填**,但须**成对提交**(只给其一 → 400 `ERR_BAD_REQUEST`):`email` 去首尾空白并转小写;填了必验 `purpose="register"` 的 6 位邮箱验证码(经 `POST /v1/auth/email-code` 获取;不存在/过期/已消费/超尝试次数 → **401 `ERR_NOT_AUTHENTICATED`**);不填则账号邮箱未绑定(空串)。
- 邮箱重名(已被其他用户绑定)→ **409 `ERR_CONFLICT`**(部分唯一索引 `ux_users_email`)。
- **已移除「只核销不建号」模式**:该模式核销记录无主体(FK 必失败),现直接 400 `ERR_BAD_REQUEST`。
- 用户名重名 → 409 `ERR_CONFLICT`(见 §1.6 的用户名唯一口径)。

响应 `200`:

```json
{ "status": "redeemed", "login_hint": "使用 method=password 以 username/password 登录(§2.3)", "user_id": "…" }
```

`user_id` 仅在本次新建账号时出现。

错误:

| 状态 | 码 | 场景 |
|---|---|---|
| 400 | `ERR_BAD_REQUEST` | JSON 非法/未知字段/缺 `invite_code`/用户名口令只给一个/`username` 含 `@` 或为 32 位十六进制/`email` 与 `email_code` 不成对;以及**不存在、过期、用完、已吊销、字符非法**统一此响应 |
| 401 | `ERR_NOT_AUTHENTICATED` | `email_code` 无效、过期、已消费或超过尝试次数 |
| 409 | `ERR_CONFLICT` | 用户名或邮箱已被占用 |
| 429 | `ERR_RATE_LIMITED` | 固定键限速 |
| 500 | `ERR_INTERNAL` | 建号落库失败(如磁盘/约束错误) |

### 1.2 GET `/v1/devices` — 设备列表 [P§3.5]

请求:无参数。

响应 `200`:

```json
{ "devices": [ { "id": "dev-1", "last_seen": 1760000000, "ua": "imtree-cli/1", "current": true } ] }
```

空列表为 `[]`(不是 `null`)。`last_seen` 为 unix 秒,未知为 0;`ua` 未知为空串。`current` 标记本次请求所用凭证的设备(G-8),前端据此禁用「吊销自己」。

错误:401;405(`ERR_METHOD_NOT_ALLOWED`);429。

### 1.3 DELETE `/v1/devices/{id}` — 吊销单设备 [P§3.5]

请求:无 body。`{id}` 仅允许 `[0-9A-Za-z_-]`、长度 ≤64(防路径注入),否则 400。

语义:

- 该设备全部活跃凭证置 `revoked`(jti 黑名单)、清 `devices.token_hash`、`revoked=1`;若装配了 SessionKicker,尽力立即踢线。
- **不能吊销当前会话所在设备** → 400(请用登出或改密)。
- 不存在或属于他人 → **404 `ERR_NOT_FOUND`**(防枚举;不再错报 401)。

响应 `200`:`{ "id": "dev-1", "status": "revoked" }`

错误:400(id 非法/当前设备);401;404;405;429。

### 1.4 POST `/v1/password` — 改密 [P§3.5]

请求(**二选一互斥**):

```json
{ "old_password": "…", "new_password": "…" }
```

或

```json
{ "email_code": "123456", "new_password": "…" }
```

- `new_password` 必填且至少 8 位字符(`auth.ValidatePassword`);`old_password` 与 `email_code` 必须且只能给一个(都给/都不给 → 400 `ERR_BAD_REQUEST`)。
- `old_password` 路径校验当前口令;`email_code` 路径使用当前账号**已绑定邮箱**收到的 `purpose="change_password"` 6 位验证码(经 `POST /v1/account/email-code` 获取),未绑定邮箱 → 400 `ERR_BAD_REQUEST`,验证码无效/过期/已消费/超尝试次数 → **401 `ERR_NOT_AUTHENTICATED`**(与旧口令错误同口径)。

响应 `200`:`{ "user_id": "…", "status": "changed" }`

副作用:**除当前设备外,全部设备凭证吊销**并清 token_hash;当前会话保留。旧口令错误 → 401 `ERR_NOT_AUTHENTICATED`(与登录同口径,不区分"无此人/口令错")。

错误:400(字段组合非法/口令不足 8 位/JSON 非法/未绑定邮箱);401(旧口令错误/邮箱验证码无效/未认证);429。

### 1.5 POST `/v1/auth/l1` — 签发 L1 一次性核销码 [EXT]

鉴权:任意登录用户;非 admin 只能为本人签发(省略 `user_id` 即本人;显式给出他人 → 403 `ERR_SCOPE_DENIED`);admin 可为他人签发。请求:

```json
{ "user_id": "目标用户 id", "ttl_secs": 900 }
```

- `user_id` 省略 = 为本人签发;显式给出时必须真实存在(否则 400,防悬空码),且非 admin 签发他人 → 403。
- `ttl_secs` 先夹进 `[15min, 2h]`:≤0 或过短 → 15min;过长 → 2h。注意夹取边界取自 `config.Default()`,不是当前运行配置。

响应 `200`:

```json
{ "code": "CROCKFORD-BASE32", "expires_at": "2026-10-19T12:00:00Z" }
```

`expires_at` 为 RFC3339 UTC;**明文 code 只在此响应出现**,服务端只存 hash。

错误:400(`user_id` 缺失/不存在/JSON 非法);401;403(非 admin 为他人签发);429;500。

备注(引擎隔离):**引擎必须使用独立 `device_id` 与独立 L2 会话**,不得与聊天会话共用 refresh——共用会触发 TV-07 的全端吊销(同 device_id 顶号 + refresh 重用检测),把用户聊天端一起踢下线。审计 `actor=签发者`、`target=l1:<被签发人>`。

### 1.6 POST `/v1/admin/users` — 管理员建号 [EXT]

鉴权:Admin。请求:

```json
{ "name": "alice", "password": "…", "role": "member", "email": "alice@example.com" }
```

- `name` / `password` 必填;`name` 禁止包含 `@`,且禁止为 32 位十六进制(大小写均拒,保留给用户 ID),违规 → 400 `ERR_BAD_REQUEST`;`role` 省略时 `member`,只接受 `admin|member`。
- `email` 可选:省略/空串 = 未绑定;非空时去首尾空白并转小写,格式非法 → 400;已被其他用户占用 → 409 `ERR_CONFLICT`(部分唯一索引 `ux_users_email`)。
- 口令以 argon2id 编码存储。

响应 `200`:`{ "user_id": "…" }`

错误:400(字段非法,含 `name` 含 `@` 或为 32 位十六进制);401;403;**409 `ERR_CONFLICT`(用户名或邮箱已存在)**;429;500(落库失败)。用户名唯一由 `users.name` 的 UNIQUE 索引保证(2026-10-21 拍板,G-17),重名直接 409,不会建出同名账号。

### 1.7 POST `/v1/admin/convs` — 管理员建会话 [EXT]

鉴权:Admin。请求:

```json
{ "conv_id": "可空", "type": "grp", "members": ["u1", "u2"] }
```

- `members` 必填且每个 id 必须已存在;第一个成员被写为 `owner`,其余 `member`。
- `type` 省略 = `grp`,只接受 `p2p|grp`。
- `conv_id` 省略时生成 `c-<32hex>`;显式给出则必须全局唯一。

响应 `200`:`{ "conv_id": "…" }`

错误:

| 状态 | 码 | 场景 |
|---|---|---|
| 400 | `ERR_BAD_REQUEST` | 成员为空/成员不存在/type 非法/JSON 非法 |
| 409 | `ERR_CONFLICT` | `conv_id` 或成员行唯一键冲突(原始 SQL 串只进日志) |
| 401/403/429 | 鉴权/限速 | |
| 500 | `ERR_INTERNAL` | 其它落库失败 |

### 1.8 POST `/v1/admin/invites` — 签发邀请码 [EXT]

鉴权:Admin。请求(**必须是合法 JSON 对象**,空体是 400):

```json
{ "note": "给 alice" }
```

`note` 可空。邀请码默认 7 天有效(见 `tokens.invite_ttl`),每周签发有配额。

响应 `200`:

```json
{ "code": "XXXX-XXXX-…", "id": "invite-id" }
```

`code` 是**明文一次性凭证**,之后不可再取。

错误:400(JSON 非法);401;403;429(端点限速,或每周邀请配额超限——后者由 auth 层映射为 `ERR_RATE_LIMITED`);500。

### 1.9 DELETE `/v1/admin/invites/{id}` — 吊销邀请 [EXT]

鉴权:Admin。`{id}` 白名单同设备 id([0-9A-Za-z_-],≤64)。

语义:已 `revoked` 再撤 → **200 幂等**;已核销 → 400;不存在 → 404。

响应 `200`:`{ "id": "…", "status": "revoked" }`

错误:400(id 非法/已核销);401;403;404;405;429。

### 1.10 GET `/v1/admin/audit` — 审计查询 [EXT]

鉴权:Admin。Query:

| 参数 | 默认 | 约束 |
|---|---|---|
| `since_ts` | `now - 7d` | unix 秒,`>=0`;非法/负数 400 |
| `limit` | 100 | 正整数,`>500` 夹到 500;`<=0`/非整数 400 |
| `action` | 空(全部) | 按词表透传;未知动作返回空结果,不报错 |

响应 `200`:

```json
{
  "entries": [
    { "seq": 42, "ts": 1760000000, "actor": "user:u1",
      "action": "admin_op", "target": "invite:…", "is_security_event": true }
  ],
  "chain_ok": true,
  "chain_broken_at": 0,
  "chain_reason": "",
  "since_ts": 1759395200,
  "limit": 100
}
```

- `entries` 只含窗口内业务行;`chain_ok` 是**整条哈希链**的重算结果,不受 `since_ts` 影响(否则可用窗口掩盖断链)。
- 查询面不投影 `detail` / `prev_hash` / `entry_hash`。

错误:400(参数);401;403;429;500(审计器未注入、查询失败、链校验失败)。

### 1.11 GET `/v1/shares` — 可挂载共享目录发现 [EXT]

鉴权:L2。请求:无参数。

返回 `mode='dir'` 且满足 ACL 的共享行:`bind_conv` 为空(对全体可见),或当前用户是该会话成员。过滤在 SQL 完成。

响应 `200`:

```json
{ "shares": [
  { "id": "share:node-1:media", "node_id": "node-1", "node": "客厅主机",
    "name": "media", "path": "/srv/media", "mode": "dir",
    "bind_conv": "c-…", "online": true }
] }
```

- `node` 来自 `nodes.name`;`bind_conv` 省略表示未绑定会话;`online` 由 `nodes.tunnel_status='up'` 派生。
- 空列表为 `[]`。

错误:401;405(`ERR_BAD_REQUEST`);429;500(共享数据面未装配/查询失败)。

### 1.12 `/v1/grants` — 服务共享授权 [P§3.5]

`principal` 三形态:`user:<id>` / `agent:<id>` / `conv:<conv_id>`。`conv:` 表示"把服务分享到会话":该会话全体成员可用,成员资格在使用时动态判定(入群生效/退群失效)。资源当前只支持 `svc:<id>`,权限只支持 `svc:connect`。

#### POST `/v1/grants` — 签发(仅资源属主)

请求:

```json
{ "resource": "svc:node-1:web", "principal": "conv:c-…",
  "perm": "svc:connect", "exp_seconds": 0, "device_pubkey": "" }
```

| 字段 | 规则 |
|---|---|
| `resource` | 必填,必须以 `svc:` 开头;属主取自服务注册表 `Entry.Owner` |
| `principal` | 必填;不含 `:` 时自动补 `user:` 前缀 |
| `perm` | 省略 = `svc:connect`;其它值一律 400 |
| `exp_seconds` | `conv:` 型:≤0 → 默认 3650 天,**无上限**;`user`/`agent` 型:≤0 或 >7200 → 夹到 7200 秒 |
| `device_pubkey` | 可选 cnf 设备绑定;接受 base64url 裸 32B Ed25519 公钥或 64 位 hex 指纹;非法值 400(不静默降级) |

额外校验:

- 只有资源属主可签发(`owner` 与当前 uid 归一比较),否则 400。
- `conv:` 型还要求签发者**是该会话成员**,且成员判定面必须已装配,否则 400/500。

响应 `200`:

```json
{ "id": "grant-id", "exp": 1791536000, "principal": "conv:c-…", "cnf_pubkey": "…" }
```

`cnf_pubkey` 仅在绑定时回显。

错误:400(资源/权限/属主/会话成员/公钥非法);401;429;500(grants 面未装配/写库失败)。

#### GET `/v1/grants` — 列出持有与签发

响应 `200`:

```json
{
  "grants": [ { "id": "…", "principal": "user:u1", "resource": "svc:…",
                "perm": "svc:connect", "exp": 1760000000, "jti": "…",
                "revoked": false, "cnf_pubkey": "…" } ],
  "issued": [ … ]
}
```

- `grants` = `principal` 命中当前用户的行(注意:`conv:` 行按 principal 字面列出,不展开"我是否在群")。
- `issued` = `issued_by` 是当前用户的行(含分享到会话的 `conv:` 行,供撤销)。
- 空集合为 `[]`。

错误:401;429;500。

#### DELETE `/v1/grants/{id}` — 撤销(仅签发者)

响应 `200`:`{ "id": "…", "revoked": true|false }`

**幂等**:不存在、已撤销、或不是签发者 → 仍 200,`revoked=false`(SQL 条件下沉,不泄露存在性)。每次调用都落审计。

错误:400(id 为空/含 `/`);401;429;500。

### 1.13 GET `/v1/convs` — 会话列表 [EXT]

鉴权:任意登录用户(`Authorization: Bearer` L2 access)。

Query:

| 参数 | 默认 | 约束 |
|---|---|---|
| `limit` | 100 | 夹取到 1~500;非整数 400 |
| `offset` | 0 | `>=0`;负数/非整数 400 |

响应 `200`:

```json
{
  "convs": [
    { "conv_id": "c-…", "type": "grp", "name": "研发群",
      "members": ["u1", "u2"], "members_read": { "u1": 105, "u2": 98 },
      "members_roles": { "u1": "owner", "u2": "member" },
      "max_seq": 105, "last_read_seq": 98, "updated_ts": 1760000000123,
      "rev": 3, "my_role": "member", "frozen": false }
  ],
  "has_more": false
}
```

字段与语义:

- `max_seq` = 会话 seq 水位(会话当前最大 seq)。
- `last_read_seq` = **本人**已读水位(`conversation_members` 按用户存)。
- `updated_ts` = 该会话最后一条**非墓碑**消息的时间(epoch **毫秒**);会话内无消息时 = 会话创建时间 × 1000。
- 排序:`updated_ts` DESC;同值按 `conv_id` ASC。
  **分页注意**:排序键是"最近活跃",翻页期间若有新消息,`updated_ts` 会变 → 用 `offset` 翻页可能重复或漏行。会话数很少(自用 <100),正确做法是**一次拉完**(`limit=500`);必须分批时按 `conv_id` 去重,不要假设两次请求的集合互补。
- `members` 顺序:角色 owner > admin > member,同角色内按 `user_id` 升序。
- **未读 = `max_seq − last_read_seq`,由客户端本地计算**(不另设未读接口;墓碑不计入 `max_seq`)。
- `name` = 群名(G-4);空串 = 未命名。**p2p 会话恒为空串**,仅 grp 有意义。
- `members_read` = 各成员已读水位(G-6):`user_id → last_read_seq`(与 `members` 同集合);用于「对端已读」显示。头像仍为二期。
- `rev` = 会话**变更计数**(第三批 #2):消息撤回 +1;**改名与成员变动(加人/踢人/退群)也 +1**(2026-10-29 统一:客户端拿 rev 当"有无变更"的游标时,不能漏掉这些)。客户端存本地游标,与 `since_rev` 对比即知有无变更,不用逐会话探测。(消息编辑已于 2026-12-24 移除。)
- `members_roles` = 各成员角色映射(`user_id → owner|admin|member`,与 `members` 同集合,字段只增;仅本人所在会话可见)。
- `my_role` = **我在该会话**的角色(`owner|admin|member`)。群管理员(`admin`)可由群主经 `POST /v1/convs/{id}/members/{uid}/role` 授予/撤销,权限为**改名/加人/踢出普通成员**;不可解散、不可转让群主、不可改角色、不可踢其他 admin/owner(比 `owner` 少:解散、转让、角色授予、踢 admin)。前端据此决定按钮显隐,不必先点一次吃 403。
- 已读上报(`NOTE type=read`)的 `seq` 会被**夹到会话当前 `max_seq`**(自报 1e9 不会污染未读计数)。
- `frozen` = 会话被管理员**冻结**(只读):客户端据此显示「已冻结」并禁掉输入框;发送/加人/踢人/改名会回 `ERR_CONV_FROZEN`,撤回仍允许(消息不可编辑)。
- 新会话发现:重连或打开列表时重拉;**服务端不推会话事件**。

错误:400(参数非法);401;429。

### 1.14 POST `/v1/convs` — 建会话 [EXT]

鉴权:任意登录用户。请求:

```json
{ "type": "p2p", "members": ["u2"] }
```

- `type`:`p2p` | `grp`,缺省 `grp`。
- `p2p`:`members` 必须恰好 1 个且**非自己**;同两人已有 p2p 会话 → 幂等返回既有会话,`created=false`。
- `grp`:`members` ≥1,含自己后总数 ≤50 人;每次新建,`created=true`。
- 成员不存在 → 400;`members` 含自己(p2p 显式列出自己 / grp 重复列出)→ 400。

响应 `200`:`{ "conv_id": "c-…", "type": "grp", "created": true }`

副作用:审计 `conv_create`(`actor`=发起人,`target`=conv_id)。

错误:400(成员为空/含自己/成员不存在/type 非法);401;429。

### 1.15 GET `/v1/me` — 当前身份 [EXT]

鉴权:任意登录用户。请求:无参数。

响应 `200`:

```json
{ "user_id": "u1", "name": "alice", "email": "", "role": "member", "device_id": "dev-1",
  "storage": { "used_bytes": 123456, "quota_bytes": 2147483648,
               "max_file_bytes": 104857600, "hard_cap_bytes": 4294967296 } }
```

`device_id` = **当前 access token** 所属设备(不是请求头传入值)。

`email` = 当前绑定邮箱(小写规范,字段只增);**未绑定为空串**。

`storage`(第三批 #3,字段只增,未装配时可缺省):`used_bytes` 口径与 initiate 预检一致(**含 `uploading`,不含已删文件**);`quota_bytes` 取 `users.quota_bytes`,为空时回落全局 `files.user_quota_bytes`;`max_file_bytes`/`hard_cap_bytes` 来自配置。客户端据此在**上传前**提示并画配额条,不必等 `POST /files` 回 413/507。

错误:401;429。

### 1.16 GET `/v1/users` — 用户查找 [EXT]

鉴权:任意登录用户。`q` 与 `ids` **二选一**:同时给出 → 400;都不给 → 400。

| 参数 | 语义 |
|---|---|
| `q` | `name` 子串匹配,大小写不敏感,最多返回 50 条 |
| `ids` | 逗号分隔 user_id 列表,≤100 个;不存在的 id 静默忽略 |

响应 `200`:

```json
{ "users": [ { "user_id": "u1", "name": "alice" } ] }
```

**只返回 `user_id` / `name` 两个字段**(不投影 role/device/last_seen)。限速沿用用户自助面档位(`KindHTTP` 240/分钟)。空结果为 `[]`。

错误:400(两个参数同时给或都不给/`ids` 超 100);401;429。

### 1.17 POST `/v1/logout` — 登出 [EXT]

鉴权:任意登录用户。请求:无 body(当前 access token 即会话标识)。

语义:作废**当前会话**的 refresh 链与 access jti。响应 `200`:`{ "status": "logged_out" }`

**幂等**:重复登出仍 200(已失效的 jti 再进黑名单视为成功)。其它设备的会话不受影响(全端下线用改密或管理员吊销)。

错误:401;429。

### 1.18 CORS 与 Origin 白名单 [EXT]

配置项:`allowed_origins`(顶层字符串数组;环境变量 `IMTREE_ALLOWED_ORIGINS`,逗号分隔;**空数组 = 严格同源模式**)。启动校验会把每一项归一化为 `scheme://host[:port]`(小写、去尾斜;含路径/查询/非法项直接启动失败)。

| 配置 | 行为 |
|---|---|
| 空(默认) | **不下发 CORS 响应头**;`/ws` 仅放行**严格同源**浏览器升级(`Origin == 当前 scheme://Host` 或 `== public_url` 的 scheme://host),跨站一律拒;非浏览器客户端无 `Origin` 不受影响 |
| `["*"]` | CORS 与 `/ws` 全放行 |
| 显式列表 | 仅列表内 Origin 放行(**同源也必须在列表内**——未命中即拒,不回退同源;部署时把前端自身 Origin 加进去) |

- 预检:`OPTIONS` **免鉴权**,命中放行规则时返回 **204**(空体,带 `Access-Control-Allow-*`)。
- `Access-Control-Allow-Headers`:`Authorization`, `Content-Type`, `If-Match`, `Range`, `X-QR-Poll-Secret`。
- `Access-Control-Expose-Headers`:`Retry-After`, `ETag`, `Content-Range`, `Content-Length`(否则浏览器读不到 `Retry-After` 与断点续传所需头)。
- 桌面壳(Wails)的 WebView Origin 形如 `http://wails.localhost`、`wails://wails`,**必须显式列入** `allowed_origins`;浏览器里打开的网页同理必须列出自身 Origin。
- 凭证仍只走 `Authorization` 头,不启用 Cookie,故不需要 `Access-Control-Allow-Credentials`。

**边界:纯网页用户没有服务转发能力。** `/proxy/*` 保持 `Authorization: Bearer` 头鉴权,供脚本与原生客户端使用;Web 前端只承载"发口令 / 授权 / 一键打开本地映射"三类动作,不代为转发流量。CORS 放行不等于给网页开代理通道。

### 1.19 POST `/v1/convs/{id}/name` — 改群名 [EXT]

鉴权:任意登录用户,但**仅该群 `owner` 或群 `admin`(conversation_members.role)可通过**;普通成员 403 `ERR_SCOPE_DENIED`,非成员 404 `ERR_NOT_FOUND`(不泄露会话是否存在)。

请求:

```json
{ "name": "研发群" }
```

- `name` 必填,去首尾空白后长度 **1~64 字符**(按 rune 计);空/超长 → 400。
- 仅 `grp` 会话可命名;p2p 会话 → 400。
- 副作用:审计 `conv_rename`(actor=操作者,target=conv_id)。

响应 `200`:`{ "conv_id": "c-…", "name": "研发群" }`

错误:400(名空/超长/p2p);401;403(群内非管理角色);404(非成员或会话不存在);429。

### 1.20 GET `/v1/services` — 我能用的服务清单 [EXT]

鉴权:任意登录用户(`Auth` + Bearer L2 access;GET only)。**只返回我有权使用的服务**,无来源的服务不出现(不泄露他人服务是否存在)。

响应 `200`:

```json
{
  "services": [
    { "service_id": "node1:webdav", "node_id": "node1", "node_online": true,
      "name": "webdav", "proto": "tcp", "direct_hint": "lan",
      "lan": "192.168.1.5:8080", "source": "owner", "via": "" }
  ]
}
```

字段与语义:

- `node_online` = 节点隧道是否在线(活表会话位优先,DB `nodes.tunnel_status` 兜底)。
- `direct_hint` = `lan` 当且仅当该服务有可用的局域网候选地址;否则 `relay`,且 `lan` 为空串。**LAN 地址只来自注册表活表**(`services` 表无 per-service LAN 列),没拿到就报 relay,不编造。
- `source` / `via`(四选一,优先级 owner > grant > conv_share > share_acl):
  - `owner`:我是该服务属主(注册表 Owner;节点离线时用 DB `registered_by` 兜底),`via` 空串。
  - `grant`:存在生效中的 `svc:connect` 授权(`principal=user:我` 或 `conv:<我会话>`,`revoked=0` 且未过期),`via`=grant id。
  - `conv_share`:该服务 `bind_conv` 是我是成员的会话,`via`=conv_id。
  - `share_acl`:共享目录按会话 ACL(或 `file:read`/`dav:mount` 授权)对我开放且能对应到该服务,`via`=share id。
- 同一 `service_id` 只出一行;排序 `node_online` 优先,再 `node_id` ASC、`service_id` ASC;空结果 `[]`。
- 与 `/v1/shares` 的分工:`/v1/shares` 是**共享目录**(挂载发现),本端点是**可连接服务**(含转发类服务);WebDAV 挂载点 URL 见 docs/WINDOWS-MOUNT.md。
- 已知边界(2026-10-22 更新):SVC_REG 注册会把服务写进 `services` 表(含软摘除与复活);`bind_conv` 已随协议 v1.1 可选字段落地,**`conv_share` 来源已可用**(服务绑定到会话后,该会话成员可连,SVC_LIST 同样放行)。绑定到不存在会话时注册仍成功、绑定被丢弃(不因一条坏绑定拖垮整批)。node 在线/LAN 仍以活表为准。

错误:401;405(非 GET);429;500。

---


#### GET `/v1/convs/{id}/resources` — 会话资源聚合(2026-11-15)
需是该会话成员;已解散按不存在(404 `ERR_CONV_NOT_FOUND`)。

```json
{ "services": [{ "service_id": "node:webdav", "node_id": "node-dev", "name": "",
                 "proto": "tcp", "direct_hint": "relay", "bind_conv": "c-1",
                 "via": "bind | grant:<id>" }],
  "shares":   [{ "id": "share:node:docs", "name": "docs", "node_id": "node-dev",
                 "online": true, "bind_conv": "", "visible_reason": "grant",
                 "via": "grant:<id>" }] }
```

数据来源二选一合并:`services.bind_conv`/`shares.bind_conv` 直接指向该会话,或
`grants` 里 `principal='conv:<id>'` 的 `svc:connect` / `dav:mount|file:read` 授权行。
只做聚合,不改变鉴权路径。

#### POST/DELETE `/v1/shares/{id}/bind` — 目录挂到会话 / 解绑(2026-11-15)

```
POST   /v1/shares/{id}/bind   {"conv_id":"c-…"}  → 200 {"id":"…","bind_conv":"c-…"}
DELETE /v1/shares/{id}/bind                      → 200 {"id":"…","bind_conv":""}
```

- 权限:目录 `owner_id` 或 `role=admin`;目标会话必须存在、未解散,且调用者是成员;
- 幂等:重复绑定/解绑均 200;绑定只改 `bind_conv`,不触碰授权行;
- 审计:`share_bind` / `share_unbind`(detail: conv_id);
- 错误:目录不存在 404、会话不存在/已解散 404、非成员或非属主 403。

#### `GET /v1/shares` 的可见性(2026-11-15 变更)

可见来源有四类,按 `owner > public > bind_conv > grant` 判定并回填
(属主恒可见:解绑后仍能看见自己的目录并重新挂载,否则 UI 会失去操作对象):

| `visible_reason` | 条件 | `via` |
|---|---|---|
| `owner` | 我是目录属主(`shares.owner_id`) | `""` |
| `public` | `bind_conv` 为空 **且 `shares.public=1`**(从未挂载过的公共目录) | `""` |
| `bind_conv` | 我是绑定会话的成员 | `conv:<id>` |
| `grant` | 命中 `grants`(user:/agent:/conv: 三类主体,acl 行不过期) | `grant:<id>` |

需要 `perm` 为 `dav:mount` 或 `file:read`,`resource` 为 `share:<id>` 或裸 `<id>`。

`shares.public` 为 1 表示「从未挂载 = 对全体可见」(旧语义保留);一旦发生绑定/解绑/解散,
该列置 0,此后只看授权行 —— 否则「解绑」会把目录意外变成公开目录。

#### `POST /v1/grants` 扩展(2026-11-15)

- `resource` 新增 `share:<id>`(原 `svc:<id>` 不变);`file:` 暂不开放;
- 共享目录授权的 `perm` 为 `dav:mount` 或 `file:read`,默认 `dav:mount`;
- 新可选字段 `kind`: `token`(默认,短时凭证)| `acl`(长期策略行,`exp=0` 不自动过期);
  `share:` 资源默认 `acl`;
- 属主校验:服务看注册表 `Entry.Owner`,目录看 `shares.owner_id`。

#### `GET /v1/grants` 新增字段

每行新增 `kind`(`token|acl`)与 `revoked_reason`(`conv_dissolved` / `owner_revoke` / 空)。

#### 解散会话的连带动作(2026-11-15)

`POST /v1/convs/{id}/dissolve` 在同一事务里还会:撤销该会话全部 `conv:` 授权
(`revoked=1`,`revoked_reason='conv_dissolved'`)、把绑定到该会话的共享目录置为未绑定。
响应新增 `revoked_grants`(本次撤销条数);审计新增 `grant_revoke_bulk`(detail 含条数)。

## 2. `/files/*` 云盘数据面

实现:`internal/files/handlers.go`。所有端点都要求 Bearer L2;`file_id` 只允许小写十六进制 `[0-9a-f]`、长度 ≤64,否则按 404 处理(防路径注入)。除 `POST /files` 外均走 `KindHTTP` 240/分钟。

### 2.1 POST `/files` — initiate [P§5.1]

请求(未知字段被忽略):

```json
{ "name": "photo.jpg", "size": 12345, "sha256": "<64 hex>",
  "chunk_size": 1048576, "mime": "image/jpeg", "expect_message": true }
```

| 字段 | 规则 |
|---|---|
| `name` | 必填,非空 |
| `size` | 必填,`>0` |
| `sha256` | 必填,恰好 64 位 hex(大小写均可,服务端转小写) |
| `chunk_size` | 可选;省略/0 = 配置默认 8MiB;必须在 `(0, 配置 chunk_size]` 内,否则 400。该值随文件行落库,后续分片与 complete 使用同一片长 |
| `mime` | 可选,默认 `application/octet-stream` |
| `expect_message` | 可选;true 时自动 hold 30 天(`gc_hold_duration`) |

预检顺序(全部在落 `uploading` 行之前):字段合法 → 大小上限 → 磁盘水位 → 用户配额。

- `size > hard_cap_bytes`(4GiB)→ 413 `ERR_FILE_TOO_LARGE`(引导共享目录流式读)。
- `size > max_file_size_bytes`(100MiB)→ 413 `ERR_FILE_TOO_LARGE`。
- 水位 ≥90%/96% 或扣除本次后剩余 <2GiB → 507 `ERR_STORAGE_FULL`。
- `已用(含 uploading) + size > user_quota_bytes` → 507 `ERR_QUOTA_EXCEEDED`。

响应 `201`:

```json
{ "file_id": "32hex", "upload_url": "/files/<id>/chunks/",
  "chunk_size": 8388608, "chunk_total": 2, "chunks": [] }
```

`chunks` 在本实现中恒为空数组(新上传;续传状态需客户端自行对账,见 §5 偏差)。

错误:400(字段/片长);401;413;429(`KindUpload` 10/分钟);500;507。

### 2.2 PUT `/files/{id}/chunks/{idx}` — 上传分片 [P§5.1]

请求:裸二进制 body(不是 multipart)。

- `idx` 必须是非负整数且 `< chunk_total`;越界 400,message 带 `chunk_total` 与实际片长。
- 文件必须处于 `uploading`,否则 400(即使已 ready 也不收片)。
- 本片声明上界:非末片 = `chunk_size`,末片 = `size - (chunk_total-1)*chunk_size`。**实收字节 > 上界 → 413 且不落盘**;少于上界会被接受,由 complete 的覆盖/长度对账发现。
- 同一 `idx` 重传覆盖 = 断点续传;服务端边写边算该片 sha256 并记入 `file_chunks`。
- 每片前复检磁盘水位(≥90%/剩余 <2GiB → 507)。

响应 `200`:`{ "file_id": "…", "idx": 0, "size": 8388608, "received": true }`

错误:400(idx/状态);401;404(file_id 不存在/非属主/非法);413;429;500;507。

### 2.3 POST `/files/{id}/complete` — 完成校验 [P§5.1]

请求(可空体;上限 1MiB):

```json
{ "sha256": "<可选,64 hex>", "chunks": [ { "idx": 0, "hash": "<64 hex>" } ] }
```

- `sha256` 省略时使用 initiate 声明的值。
- `chunks` 可选,用于客户端逐片声明;服务端据此在整体不符时精确定位 `bad_chunks`。
- **JSON 解析失败被静默忽略**,按空体处理(不返回 400)。

流程:状态须 `uploading` → 分片覆盖/长度对账 → 逐片重算并与记录比对 → 按 idx 升序重算整体 sha256 → 原子合并主对象 → 删分片 → DB 置 `ready`。

幂等:文件已 `ready`/`linked` 时直接返回当前状态,不重复校验。

响应 `200`(成功):

```json
{ "file_id": "…", "status": "ready", "size": 12345, "thumb_status": "generating" }
```

已就绪时:`{ "file_id": "…", "status": "ready|linked", "thumb_status": "…" }`(无 `size`)。

`thumb_status` 取值:`ready`(两档 JPEG 齐备)/ `none`(非图片或超像素上限)/ `failed`(解码/IO/水位失败)/ `generating`(异步生成中)。

失败响应 `422`:

```json
{ "error": { "code": "ERR_HASH_MISMATCH", "message": "…", "retryable": true,
             "bad_chunks": [2,5], "expected_sha256": "…", "actual_sha256": "…" } }
```

- `bad_chunks` 已排序去重;客户端只需重传这些 idx 后重试 complete。
- 一个分片都没收到 → 422,`bad_chunks: []`。
- 合并后字节数与声明不符 → 422,附 `actual_size`。

错误:400(sha256 非 64 hex);401;404;410(已回收:未完成过 → `ERR_UPLOAD_EXPIRED`,曾 ready → `ERR_FILE_RECYCLED`);422;429;500;507。

### 2.4 POST `/files/{id}/hold` — 续命 [P§5.2]

请求:无 body。hold 时长 = `gc_hold_duration`(默认 30 天);重复调用顺延(幂等)。

响应 `200`:`{ "file_id": "…", "status": "ready|linked", "hold_until": 1790000000 }`

已删除 → 410 `ERR_FILE_RECYCLED`;**文件不处于 `ready`/`linked`(仍 `uploading`)→ 500**(store 层 `hold_until` 只更新这两种状态)。

错误:401;404;410;429;500(状态不符/落库失败)。

### 2.5 POST `/files/{id}/release` — 解除 hold [P§5.2]

请求:无 body。解除后回到正常 GC 考核。

响应 `200`:`{ "file_id": "…", "hold_until": null }`

错误:401;404;410;429;500。

### 2.6 GET `/files/{id}` — 下载 [P§5.4]

鉴权:属主永远可下;非属主仅当文件 `status='linked'` 且 `conv_id` 非空、且请求者是该会话成员时可下;其余一律 404(不泄露存在性)。

响应 `200`:二进制流。

- `ETag: "<files.sha256>"`(带引号)。
- `Range` / `If-Range` / `If-None-Match` 等由 `http.ServeContent` 原生支持;`ModTime` 置零,不发 `Last-Modified`。
- `Content-Type` 由内容嗅探(端点路径无扩展名)。

错误:401;404;409(`ERR_FILE_NOT_READY`,文件仍 `uploading`);410(未完成的上传会话超 24h → `ERR_UPLOAD_EXPIRED`;曾 ready 后被 GC → `ERR_FILE_RECYCLED`);429;500。

### 2.7 GET `/files/{id}/thumb?size=256|1024` — 缩略图 [P§3.5]

- `size` 省略或 `256` → 256;`1024` → 1024;其它 → 400。
- 鉴权同下载。仅 `image/jpeg|png|gif` 可生成;webp 等标准库无解码器 → `none`,请求 404。
- 两档均为 JPEG(质量 85,近邻缩放,长边不超过档位、不放大),路径 `<data_dir>/thumbs/<id>_<size>.jpg`;解码前限单边 ≤8192 且总像素 ≤32M(解压炸弹防护)。
- 未生成/生成中/终态失败 → 404(不泄露存在性)。
- 响应 `200`:JPEG 字节;`ETag: "<sha256 前 16 hex>"`;支持 Range/条件请求。
- 缩略图不计入用户配额,但生成前受磁盘水位保护。

错误:400(size);401;404;409(文件未 complete);410;429。

---

## 3. `/proxy/*` — 网页七层代理 [EXT]

```
ANY /proxy/<service_id>/<upstream-path...>
```

- `<service_id>` 可含 `:`(如 `node:web`);第一段为服务 id,其余原样作为上游 path(缺 path 时补 `/`)。
- 鉴权:请求头 `Authorization` 使用 `Bearer` 方案,值为 L2 access token。缺失/无效 → `401` + `WWW-Authenticate: Bearer realm="imtree"`。
- 授权:与帧面 `STREAM_OPEN` **共用同一判定**——服务属主 OR 有效 grant(含 `conv:` 会话分享)OR 共享目录会话 ACL。拒绝与"服务不存在"同码同体:**404**。
- 请求限速:按 principal 计 `KindHTTP` 240/分钟;超限 `429` + `Retry-After`(秒,向上取整)。

代理行为:

| 项 | 行为 |
|---|---|
| 上游连接 | 每请求开一条服务流,**不池化、不复用**(`DisableKeepAlives`);用完即关 |
| 超时 | 单请求总超时 60s(到点 504);等节点 `STREAM_OPEN` ACK 超时 10s |
| 请求头 | `Authorization` 被**删除**(网关凭证不进上游);`User-Agent` 统一为 `imtree-gateway/1`;设置 `X-Forwarded-For/Host/Proto`;hop-by-hop 头由 `ReverseProxy` 剥离 |
| 响应 | 边到边 flush(`FlushInterval=-1`),适合 SSE/大文件;下行缓冲上限 8MiB,超限对提供方施加背压(不丢字节) |
| 审计 | 每条开流成功落 `stream_open`,`detail={"via":"http_proxy"}`;不记录请求路径/载荷 |

状态码:

| 状态 | 场景 |
|---|---|
| 401 | 缺/无效 Bearer |
| 404 | path 解析失败、服务不存在、无连接授权(同体,不泄露存在性) |
| 429 | 限速;带 `Retry-After` |
| 502 | 目标是 UDP 服务、提供方离线/无发送句柄、上游流错误 |
| 503 | 流经平面或凭证校验器未装配 |
| 504 | 单请求总超时 |

代理错误体是标准短语文本(如 `Not Found`),**不是** §0.3 的 JSON 信封。

---

## 4. `/ws` — WebSocket 帧通道 [P§2.1]

- `GET /ws`,`Upgrade: websocket`;TLS 由 8443 监听提供(`wss://`)。非 GET/升级失败由 HTTP 层拒绝。
- 升级前限速:`KindConn` 按远端 IP 5/分钟 → 超限 `429`;并发连接超 `max_conns`/`per_ip_conns` 或服务正在关停 → `503`。
- 升级成功后,**首条二进制消息**是传输协商字节 `0x49`(客户端先发,服务端回 `0x49`);此后每条二进制消息恰好一帧(4B 长度前缀 + 8B 帧头 + JSON/二进制载荷)。
- 鉴权不在 HTTP 头做:连接建立后发 `AUTH` 帧(见 README §4.2);`AUTH` 前发任何其它帧 → `ERR_NOT_AUTHENTICATED`。
- 单条 WS 消息读取上限 = `16MiB + 64B`;超限帧由帧层拒绝(当前实现可能直接断连而未送达 `ERR_FRAME_TOO_LARGE`,见 ERRORS.md §6)。
- 服务端心跳:每 15s 发 `PING`,连续 3 个周期无 PONG 且无任何入站帧 → 对绑定流回 `CLOSE(ERR_STREAM_TIMEOUT)` 后断连。
- 同 `device_id` 重复登录 = 顶号:旧连接收 `ERR_SESSION_SUPERSEDED` 后被关闭。

帧类型、字段与语义见 PROTOCOL §2/§3/§4/§6;错误码见 ERRORS.md。

---

## 5. 已知偏差与调用方注意

以下是**当前实现**与直觉/旧文档不一致之处,调用方必须按此编写:

1. **`/v1/*` 方法不符返回 405,但码是 `ERR_BAD_REQUEST`**;`/files/*` 未知端点/方法返回 **400**(不是 405/404)。不要用状态码反推码。
2. **`POST /v1/admin/users` 的用户名唯一**:`users.name` 已加 UNIQUE 索引(2026-10-21 拍板,G-17),重名建号返回 **409 `ERR_CONFLICT`**,不再建出第二个同名账号。存量库若已有重名,服务启动会被拒绝并点名(`store: users.name 存在重名(例:...)`),管理员先 `UPDATE users SET name=... WHERE id=...` 改名后重启。邀请核销建号走同一唯一约束(409)。
3. **`POST /files` 的 `chunks` 恒为 `[]`**:initiate 不回已收分片列表;断点续传需客户端自行记录已成功 idx 并重传(同 idx 覆盖是幂等的)。
4. **complete 的 JSON 解析失败被静默忽略**(按空体处理);若客户端本想提交逐片 hash,畸形体会退化为"只用 initiate 声明值"。
5. **分片短于声明上界会被接受**,complete 时通过长度/覆盖对账进 `bad_chunks`;不要把 PUT 200 当成"片长正确"。
6. **`GET /v1/grants` 的 `grants` 视角不展开群成员**:该列表按 `principal` 字面匹配,`conv:` 行不会因为"我在群里"而出现在每个成员名下;实际可用性由 `STREAM_OPEN`/`/proxy/` 的动态成员判定决定。
7. **`/v1/auth/l1` 的 TTL 夹取用编译期默认配置**,不是运行期 `config.json`;若部署改过 `l1_min_ttl`/`l1_max_ttl`,该端点仍按 15min–2h 夹取。
8. **`/proxy/` 的 404 与 502 顺序**:未授权先 404,已授权但离线才 502;不要用 502 探测服务是否存在。
9. **`/v1/invites/redeem` 的限流桶是固定键**,不区分 IP/邀请码;高并发核销会共享 240/分钟配额。
10. **`/files` 的分片 PUT 不走 `KindUpload`**,而走 `KindHTTP`(240/分钟);`KindUpload` 只约束 initiate(10/分钟),这是审计 M-7 的修复结果。
11. **纯核销邀请已移除**(2026-10-21 拍板,G-16):`POST /v1/invites/redeem` 必须带 `username`/`password`,缺任一 → 400 `ERR_BAD_REQUEST`。原「只核销不建号」路径在 `invites.redeemed_by` 的 FK 下必然失败(handler 单测用 stub 凭证面才显示 200),已随实现删除;`auth.RedeemInvite` 另有前置拦截(空主体直接报错),防未来把死路接回来。

### 1.21 POST `/v1/token/refresh` — HTTP 面续期 [EXT]

鉴权:**无**。refresh token 自身即凭证(access 已过期正是本端点的使用场景)。

请求:

```json
{ "refresh_token": "<L2 refresh>", "device_id": "eng-1" }
```

`device_id` 可省,仅用于排障;设备归属以 refresh token 内的声明为准。

响应 `200`:

```json
{ "access_token": "<新 access>", "refresh_token": "<新 refresh>",
  "expires_at": "2026-10-23T18:00:00Z" }
```

语义与帧面 `AUTH(method=access_token, token=<refresh>)` 完全一致:旧 refresh 一次性(轮换后置 `rotated`),旧值重放=泄露信号 → 按 TV-07 **吊销该用户全部会话**。

**与「新开连接 + refresh 做 AUTH」的区别(重要)**:后者会走设备登记,同 `device_id` 下所有 active 凭证被置 `superseded` 并踢掉旧连接(`ERR_SESSION_SUPERSEDED`);本端点**只轮换凭证、不登记设备**,在线 WS 连接不受影响。长开网页标签应优先用本端点续期。

错误:400(缺 `refresh_token`/非 JSON);401 `ERR_TOKEN_EXPIRED`/`ERR_TOKEN_REVOKED`/`ERR_NOT_AUTHENTICATED`;405;429(按来源 IP 限速)。

### 1.22 GET `/files` — 我的文件列表 [EXT]

鉴权:任意登录用户(Bearer)。只列**本人**文件;`uploading` 状态的进行中上传永不出现在列表里。

参数:`status=ready|linked|deleted`(可省=不限)、`limit`(默认 50,上限 200)、`cursor`(上一页 `next_cursor`)。

响应 `200`:

```json
{ "files": [ { "id": "f1", "name": "a.bin", "size": 1024, "mime": "application/octet-stream",
               "status": "ready", "conv_id": "", "created_at": 1792664199455,
               "file_id": "f1", "pinned": false,
               "hold_until": 0, "thumb_status": "" } ],
  "next_cursor": "" }
```

`pinned=true` = 个人云盘常驻(`status='ready' AND pinned=1` 豁免 48h GC;`POST /files/{id}/pin` 设置/取消)。

### 1.22b 写操作鉴权边界(2026-10-29 修订)

`complete` / `hold` / `release` 三个**写**端点只允许**属主**;非属主(即便是挂接会话的成员)
拿 404。下载与缩略图仍是「属主或挂接会话成员」——读权限不等于写权限。

### 1.23 DELETE `/files/{id}` — 删除(释放配额)[EXT]

鉴权:文件属主。**即使文件已被消息引用也照删**(产品拍板 2026-10-23:配额是硬约束,引用只是展示问题);磁盘文件立即删除,`used_bytes` 立即回落。

响应 `200`:`{ "id": "f1", "status": "deleted", "freed_bytes": 1024 }`(已删再删返回 `freed_bytes:0`,幂等)。

删除后:
- 文件行保留为**墓碑**(`status=deleted`,只留 name/size/mime),历史消息里的附件仍可显示「文件名 · 已删除」;
- 下载/缩略图/续传/complete/hold/release 一律 `410 ERR_FILE_DELETED`,响应走统一错误信封:`{"error":{"code":"ERR_FILE_DELETED","message":…,"name":"a.bin","size":1024,"retryable":false}}`,不得再读磁盘。

错误:403 `ERR_SCOPE_DENIED`(非属主);404 `ERR_FILE_NOT_FOUND`;410 `ERR_FILE_DELETED`(访问已删文件)。

### 1.24 GET `/v1/convs/{id}/changes` — 原地变更同步 [EXT]

鉴权:该会话成员(非成员 404)。**解决「离线期间的撤回拉不到」**:PULL 只按 seq 区间补新消息,而撤回是原地改写旧 seq、不产生新 seq。消息不可编辑(2026-12-24 起),本端点只同步撤回墓碑。

Query:`since_rev`(默认 0,≥0)、`limit`(默认 200,上限 500)。

响应 `200`:

```json
{ "conv_id": "c-1", "rev": 5, "has_more": false,
  "changes": [
    { "seq": 1, "rev": 5, "kind": "revoke", "sender_id": "u1",
      "body": "", "created_at": 1792664199455, "updated_at": 1792664300123 }
  ] }
```

语义:

- 只返回 `rev > since_rev` 的行,按 `rev` 升序;**同一行被改多次只出现一次**(rev 为末次代次,内容已是最新)。
- `kind=revoke` = 墓碑:客户端据此把该 seq 从本地库里清掉正文/附件(与 §4.3 撤回一致)。
- `sender_id` 是**裸 id**(与 `members` 同口径;帧面才是 `user:<id>`)。
- `created_at`/`updated_at` 均为**毫秒**。`edited_at`/`edit_count` 为历史兼容字段(编辑已移除,新变更省略)。
- 应用方式:本地按 `seq` 覆盖整行(幂等),然后把本地游标置为响应里的 `rev`;`has_more=true` 时用新游标继续拉。
- 会话本身 `rev` 也出现在 `GET /v1/convs` 列表项里,可先比对再决定是否请求本端点。

错误:400(参数非法);401;404(会话不存在或非成员);429。

---

## 1.25–1.33 管理端能力(只读三表 + 生命周期)

设计稿见 [ADMIN-DESIGN.md](ADMIN-DESIGN.md)。以下端点全部要求 `role=admin`:
缺/无效 token → 401,非 admin → 403 `ERR_SCOPE_DENIED`。分页一律 keyset
(`?limit=&cursor=`,默认 50、上限 200),时间字段出口一律**毫秒**。

### 1.25 GET `/v1/admin/users` — 用户列表 [EXT]

Query:`q`(名字**前缀**,LIKE 通配符已转义)、`role=admin|member`、`status=active|disabled`、`limit`、`cursor`。

```json
{ "items": [ { "id": "u1", "name": "alice", "email": "alice@example.com",
               "role": "member", "disabled": false,
               "created_at": 1760000000123, "last_seen": 1792664199455,
               "device_count": 2 } ],
  "next_cursor": "",
  "meta": { "admin_count": 1 } }
```

`email` = 绑定邮箱(未绑定为空串),字段只增。`meta.admin_count` = **未停用**的管理员数:前端据此直接置灰「降级/停用最后一个管理员」按钮。

### 1.26 GET `/v1/admin/users/{id}` — 用户详情 [EXT]

```json
{ "id": "u1", "name": "alice", "email": "alice@example.com",
  "role": "member", "disabled": false, "disabled_at": 0,
  "created_at": 1760000000123,
  "devices": [ { "id": "eng-1a2b", "ua": "imtree-cli linux/amd64",
                 "last_seen": 1792664199455, "revoked": false } ],
  "conv_count": 3, "storage": { "used_bytes": 123456, "quota_bytes": 2147483648 } }
```

`email` = 绑定邮箱(未绑定为空串),字段只增。不存在 → 404 `ERR_NOT_FOUND`。

### 1.27 GET `/v1/admin/invites` — 邀请列表 [EXT]

Query:`status=pending|redeemed|expired|revoked`(可省=全部)。

```json
{ "items": [ { "id": "inv-1", "note": "给 alice", "status": "redeemed",
               "issuer": "u-admin", "created_at": 1760000000123,
               "expires_at": 1760604800123, "redeemed_by": "u1",
               "redeemed_at": 1760100000123 } ], "next_cursor": "" }
```

`expired` 是**读时判定**(`expires_at < now` 且仍 pending),不依赖后台任务回写。

### 1.28 GET `/v1/admin/convs` — 会话列表 [EXT]

Query:`type=p2p|grp`(可省)、`limit`、`cursor`。

```json
{ "items": [ { "conv_id": "c-1", "type": "grp", "name": "研发群", "owner": "u1",
               "member_count": 5, "max_seq": 105, "updated_ts": 1760000000123 } ],
  "next_cursor": "" }
```

只读:群治理(改名/踢人)仍走群内角色,不经管理端。

### 1.29 POST `/v1/admin/users/{id}/disable` — 停用 [EXT]

请求:无体,或可选 `{"reason":"离职"}`(只进审计 detail,不存库)。

语义(四处同时生效,**少一处就是假停用**):`users.disabled=1` + 该用户全部 access/refresh 置 `revoked` + 全部设备撤销并清 `token_hash` + 在线连接立即关闭(原因 `ERR_ACCOUNT_DISABLED`)。

响应 `200`:`{"id":"u1","disabled":true,"revoked_devices":2,"revoked_tokens":5,"kicked":1}`。

护栏:不能停用自己;不能停用最后一个未停用的管理员。已停用再停用 → 幂等 200(计数 0)。

### 1.30 POST `/v1/admin/users/{id}/enable` — 恢复 [EXT]

`users.disabled=0`。**不恢复任何凭证**:设备仍是撤销态,必须重新登录。幂等。

### 1.31 POST `/v1/admin/users/{id}/password` — 重置口令 [EXT]

请求:`{"password":"<新口令>"}`(≥8 字符)或 `{"password":null}`/省略(服务端生成 16 位临时口令)。

响应 `200`:`{"id":"u1","password":"Xk7f...","generated":true}` —— 明文**只在此响应出现一次**,不落日志、不落审计。同时吊销该用户全部 refresh(强制重新登录)。

### 1.32 POST `/v1/admin/users/{id}/role` — 改角色 [EXT]

请求:`{"role":"admin"|"member"}`。

护栏:不能改自己;目标已停用要先恢复;不能把最后一个未停用管理员降级。同角色幂等 200。

### 1.33 POST `/v1/admin/users/{id}/kick` — 踢线(不吊销凭证)[EXT]

只断在线连接,凭证仍有效(重连可用)。排障用;彻底止血请用 1.29 停用。

响应 `200`:`{"id":"u1","kicked":2}`。

### 1.34 POST `/v1/convs/{id}/dissolve` — 群主解散群 [EXT]

鉴权:**该群群主**(群内 `role=owner`)。p2p 会话不可解散(400)。

语义:会话打墓碑 + **清空全部成员关系**;消息与文件**保留**(审计/追溯用),但此后所有仅成员可见的路径(列表、PULL、发送、变更同步)一律 `404 ERR_CONV_NOT_FOUND`(不是 `ERR_NOT_MEMBER` —— 后者会让客户端以为还能重试)。成员刷新列表后群就消失;**历史附件对原成员也不可下载**(404),前端应把该会话整体标记为"已解散"。不可逆。

响应 `200`:`{"conv_id":"c-1","dissolved":true,"already":false}`(重复解散 `already=true`,幂等)。
错误:400(p2p);403 非群主;404 会话不存在/非成员。

### 1.35 POST `/v1/admin/convs/{id}/freeze` / `.../unfreeze` — 冻结/解冻 [EXT]

鉴权:Admin。冻结=**只读**:拒绝新消息、加人、踢人、改名(回 `ERR_CONV_FROZEN`);PULL、已读、退群、**撤回**照常。解冻恢复写入。

响应 `200`:`{"conv_id":"c-1","frozen":true,"changed":true}`(重复动作 `changed=false`,幂等)。不存在 → 404。

授权轴刻意分开:**管理员冻结、群主解散**。管理员不解散别人的群,群主也不能冻结自己的群。

### 1.36 GET `/v1/convs/{id}/files` — 会话附件列表 [EXT]

鉴权:必须是该会话成员。非成员、会话不存在、已解散会话一律 **404 `ERR_NOT_FOUND`**
(不区分原因,抗枚举;管理员不是成员也一样)。`requireUser`(Bearer L2)在路由层完成。

Query 参数:

| 参数 | 规则 |
|---|---|
| `kind` | `all`(默认)/ `image` / `file`;其它值 → 400。按附件元素的 `kind` 过滤(元素缺 `kind` 时回退消息 `kind`)。 |
| `q` | 可选;`files.name` 的**大小写不敏感子串**。空串/省略 = 不过滤。 |
| `limit` | 默认 50,取值 **1~200**;非整数/越界 → 400(不静默夹取)。 |
| `cursor` | 可选;上一页 `next_cursor`(消息 `seq`)。只返回 `seq < cursor` 的附件;非正整数 → 400。 |

过滤与排序(服务端保证):

- 按消息 `seq` **倒序**;同一消息的多个附件相邻返回、**不拆页**(页长通常恰为
  `limit`;仅当单条消息附件数本身超过 `limit` 且它是本页第一条时才略超,消息附件上限 8)。
- 所属消息 `kind='revoke'`(已撤回墓碑)不返回。
- `files.status='deleted'`(已删文件)或 `files` 行不存在(悬空 `file_id`)不返回。
- `next_cursor`:有更多页时为**最后一条的消息 `seq`(十进制字符串)**;无更多为空串。
  下一页把该值原样传给 `cursor` 即可,不会重复或跳过同消息附件。

响应 `200`:

```json
{
  "files": [
    { "file_id": "f2", "name": "cat.jpg", "mime": "image/jpeg", "size": 20480,
      "kind": "image", "thumb_status": "", "seq": 7,
      "sender_id": "u-alice", "msg_ts": 1792664199000 }
  ],
  "next_cursor": "7"
}
```

字段说明:

- `name`/`mime`/`size`/`thumb_status` 取自 `files` 表(`mime`/`thumb_status` 为 NULL 时输出空串;
  `thumb_status` 目前是 schema 预留列,通常为空,运行期缩略图状态仍由 `/files/{id}/thumb` 推导)。
- `kind` 为附件元素 kind(缺省回退消息 kind)。
- `seq` 是所属消息的消息序号;`sender_id` 为裸用户 id(系统消息为空串)。
- `msg_ts` 为消息时间的 epoch **毫秒**。
- 无结果时 `files` 为 `[]`,不是 `null`。

错误:400(参数非法);401(缺/无效 Bearer);404(非成员/会话不存在/已解散);
405(非 GET);429;500。审计:本端点只读,不落审计。

### 1.37 GET `/v1/auth/capabilities` — 登录与邮箱能力探测 [P§3.5]

鉴权:**无**。请求:无参数(只读无单独限速;非 GET → 405)。

响应 `200`:

```json
{ "email_code_enabled": true, "email_login_enabled": true }
```

- `email_code_enabled` 为 bool,表示服务端已配置可用邮件通道(`mail.provider` 非空)。
- `email_login_enabled` 为 bool(新增只增字段),等于 `email_code_enabled && login_code_enabled`;当其为 `false` 时客户端隐藏/置灰邮箱验证码登录入口,改用密码登录(但注册/改密/绑定/换绑仍可在 `email_code_enabled=true` 时使用)。
- `email_code_enabled=false` 时客户端隐藏/置灰邮箱验证码入口,不发起验证码请求(否则回 503 `ERR_MAIL_UNAVAILABLE`)。

错误:405(非 GET);500。

### 1.38 POST `/v1/auth/email-code` — 发送登录/注册邮箱验证码 [P§3.5]

鉴权:**无**。

请求:

```json
{ "email": "alice@example.com", "purpose": "login" }
```

`purpose="register"` 时必须带邀请码:

```json
{ "email": "alice@example.com", "purpose": "register", "invite_code": "CROCKFORD-BASE32" }
```

- `email` 必填,去首尾空白并转小写;`purpose` 必填,取值 `login` | `register`。
- `purpose=register` **必带 `invite_code`**(缺失/空 → 400 `ERR_BAD_REQUEST`),先只读校验邀请码有效(无效 → 400)并检查邮箱未被占用(已占用 → **409 `ERR_CONFLICT`**),随后同步发信。
- `purpose=login` **防枚举**:无论邮箱是否已绑定、账号是否存在、已停用或处于同邮箱 DB 冷却期,统一返回 `200 { "status": "sent", "cooldown_secs": 60 }`;仅对真实绑定的活跃账号异步投递验证码。
  - 入口在查 `users` 之前先检查 `login_code_enabled` 与全局日用量:已关闭、达全局日硬顶(`daily_limit`)、或达软阈值(`daily_limit * daily_soft_ratio_pct / 100`)均统一返回 `503 ERR_MAIL_UNAVAILABLE`(保持防枚举)。
  - 命中单邮箱日限时仅对真实活跃账号静默跳过不发信、仍返回 `200` 防枚举。
- `purpose=register` 校验邀请码与邮箱占用后,在 `provider="smtp"` 且 `mx_check=true` 时执行 DNS MX 预检(无 MX/A 记录或 RFC 7505 Null MX → `400 ERR_BAD_REQUEST`,瞬时 DNS 错误 fail-open,`log` 模式跳过);随后原子预留配额:达全局日硬顶 → `503 ERR_MAIL_UNAVAILABLE`,达单邮箱日限或单邀请码累计上限(`per_invite_send_limit`,跨天累计)→ `429 ERR_RATE_LIMITED`。
- 发信失败时自动释放日配额预留并回滚本次 `email_codes` 记录,**不占用 60s 冷却**。
- 验证码 6 位数字,TTL 10 分钟、同邮箱冷却 60s、最多尝试 5 次。
- 限速:`KindEmailCode` 5/小时/邮箱 + `KindEmailCodeIP` 15/小时/IP(对存在与不存在邮箱一视同仁),超限 429 `ERR_RATE_LIMITED`。
- 邮件通道未配置(SMTP/log)或发信失败 → 503 `ERR_MAIL_UNAVAILABLE`(提示管理员配置邮件服务,不自动重试)。

响应 `200`:

```json
{ "status": "sent", "cooldown_secs": 60 }
```

错误:400(字段非法/`register` 缺 `invite_code` 或邀请码无效/域名无效);409(`register` 邮箱已被占用);429(单邮箱日限/单邀请码上限);503 `ERR_MAIL_UNAVAILABLE`(全局日上限/软降级/验证码登录已关闭);500。

### 1.39 POST `/v1/account/email-code` — 账号自助验证码 [P§3.5]

鉴权:L2(Bearer access token)。

请求:

```json
{ "purpose": "bind_email", "new_email": "new@example.com" }
```

- `purpose` 必填,取值:
  - `change_password`:给当前绑定邮箱发改密验证码;
  - `change_email_old`:给当前绑定邮箱发换绑旧邮箱确认码;
  - `bind_email`:给 `new_email` 发首次绑定验证码;
  - `change_email_new`:给 `new_email` 发换绑新邮箱验证码。
- `change_password` / `change_email_old` **不接受客户端传邮箱**(不得传 `new_email`/`email`,传了 → 400 `ERR_BAD_REQUEST`;服务端取当前账号绑定邮箱,未绑定 → 400 `ERR_BAD_REQUEST`)。
- `bind_email` / `change_email_new` **必传 `new_email`**(去首尾空白并转小写);缺失/格式非法 → 400;已被其他用户占用 → 409 `ERR_CONFLICT`。`bind_email` 仅适用于当前未绑定邮箱;`change_email_new` 仅适用于当前已绑定邮箱。
- 对新目标邮箱(`bind_email` / `change_email_new`),在 `provider="smtp"` 且 `mx_check=true` 时执行 DNS MX 预检(无效 → `400 ERR_BAD_REQUEST`);全局日硬顶 → `503 ERR_MAIL_UNAVAILABLE`,单邮箱日限 → `429 ERR_RATE_LIMITED`;发信失败自动释放配额并回滚本次 60s 冷却。
- 响应 `200`:`{ "status": "sent", "cooldown_secs": 60 }`;验证码 6 位数字、TTL 10 分钟、冷却 60s、最多尝试 5 次;限速同 `KindEmailCode` + `KindEmailCodeIP`;邮件通道不可用/发信失败 → 503 `ERR_MAIL_UNAVAILABLE`。

错误:400;401;409;429;503 `ERR_MAIL_UNAVAILABLE`;500。

### 1.40 POST `/v1/email` — 绑定 / 换绑邮箱 [P§3.5]

鉴权:L2。

请求(首次绑定 / 换绑用当前口令):

```json
{ "new_email": "new@example.com", "new_email_code": "123456", "password": "…" }
```

换绑也可用原邮箱验证码替代当前口令:

```json
{ "new_email": "new@example.com", "new_email_code": "123456", "old_email_code": "654321" }
```

- `new_email` / `new_email_code` 必填;`new_email` 去首尾空白并转小写;`new_email_code` 为 6 位数字。
- **首次绑定**(当前账号未绑定邮箱):须 `password`(当前口令)+ `purpose="bind_email"` 的 `new_email_code`;不接受 `old_email_code`(提供 → 400 `ERR_BAD_REQUEST`)。
- **换绑**(当前账号已绑定邮箱):`password` 与 `old_email_code` **互斥二选一**(都给/都不给 → 400 `ERR_BAD_REQUEST`),其中 `old_email_code` 为原绑定邮箱收到的 `purpose="change_email_old"` 验证码;同时必验 `purpose="change_email_new"` 的 `new_email_code`。
- `new_email` 已被其他用户占用 → **409 `ERR_CONFLICT`**;当前口令错误或验证码无效/过期/已消费/超尝试次数 → **401 `ERR_NOT_AUTHENTICATED`**。提交复用 `KindLogin` 双键限速(账号 + IP)。
- 成功后更新 `users.email` 并**作废该用户所有未用验证码**;首次绑定(`status: "bound"`)**不踢**其他设备(`revoked_others: false`),换绑(`status: "changed"`)**除当前设备外全端下线**(吊销其余设备凭证并清 token_hash,实时踢线,`revoked_others: true`)。

响应 `200`:

```json
{ "user_id": "u1", "email": "new@example.com",
  "status": "bound", "revoked_others": false }
```

- `status`:`bound`(首次绑定)| `changed`(换绑)。
- `revoked_others`:bool(换绑为 `true`,首次绑定为 `false`)。

错误:400(字段/组合非法/未绑定时传 `old_email_code`/新邮箱与当前相同);401(未认证/当前口令错误/验证码无效);409(邮箱已占用);429;500。

### 1.41 GET / PUT / DELETE `/v1/admin/mail` — 邮件服务配置与配额管理 [EXT]

鉴权:Admin(未登录 401,非 admin 403 `ERR_SCOPE_DENIED`)。

优先级:DB 动态配置 > 环境变量 > `config.json` > 默认值。

`GET /v1/admin/mail` 返回 `200` JSON:

```json
{
  "source": "db",
  "enabled": true,
  "provider": "smtp",
  "host": "smtp.example.com",
  "port": 465,
  "tls_mode": "implicit",
  "username": "noreply@example.com",
  "password_set": true,
  "password_decrypt_error": false,
  "from": "noreply@example.com",
  "from_name": "imtree",
  "timeout_secs": 10,
  "daily_limit": 200,
  "daily_soft_ratio_pct": 80,
  "per_email_daily_limit": 10,
  "per_invite_send_limit": 5,
  "mx_check": true,
  "login_code_enabled": true,
  "updated_by": "u-admin",
  "updated_at": 1760000000,
  "usage": {
    "day_utc": "2026-12-21",
    "sent_today": 12,
    "failed_today": 1,
    "daily_limit": 200,
    "remaining_today": 188,
    "soft_degraded": false
  }
}
```

- 永不回传明文密码;`password_decrypt_error=true` 表示 `settings.key` 丢失或损坏导致无法解密旧密文,需重新保存密码;`usage.remaining_today` 在 `daily_limit=0`(不限)时为 `-1`。

`PUT /v1/admin/mail` 请求体字段:

- `provider`:`"" | "smtp" | "log"`;
- `host`、`port`(1..65535)、`tls_mode`(`"" | "implicit" | "starttls" | "none"`,`none` 仅允许回环);
- `username`、`password`(留空则保留当前生效密码)、`clear_password`(bool,与非空 `password` 互斥)、`from`、`from_name`;
- `timeout_secs`(0=10s,1..60);
- `daily_limit`(≥0,0=不限)、`daily_soft_ratio_pct`(0..100,0=不软降级)、`per_email_daily_limit`(≥0,0=不限)、`per_invite_send_limit`(≥0,0=不限);
- `mx_check`(可选 bool,省略沿用当前值)、`login_code_enabled`(可选 bool,省略沿用当前值)。

校验并预构造发送器通过后,SMTP 密码经 `<DataDir>/pki/settings.key` AES-256-GCM 加密写入 `system_settings` 表,**热切换生效无需重启**;落安全审计 `mail_config_update`(detail 严禁含密码);返回同 `GET` 的 `200` JSON。

`DELETE /v1/admin/mail` 删除 DB 动态配置并热切回启动配置(环境变量 > `config.json` > 默认值);落安全审计 `mail_config_update`(`action="reset"`);返回同 `GET` 的 `200` JSON。

错误:400(参数非法/密码与 `clear_password` 冲突);401;403;405;500。

### 1.42 POST `/v1/admin/mail/test` — 发送测试邮件诊断 [EXT]

鉴权:Admin;限速复用 `KindLogin`(10/小时/管理员)。

请求:

```json
{ "to": "admin@example.com" }
```

- `to` 可选,缺省取当前管理员绑定邮箱;无可用邮箱 → 400 `ERR_BAD_REQUEST`。
- 邮件通道未启用 → `503 ERR_MAIL_UNAVAILABLE`。
- 绕过日配额/冷却(`purpose="admin_test"` 记录 `mail_send_log`),同步发信并落安全审计 `mail_test`。

响应 `200`:

`{ "ok": true, "to": "admin@example.com", "provider": "smtp", "elapsed_ms": 128 }`

或失败诊断:

`{ "ok": false, "to": "admin@example.com", "provider": "smtp", "elapsed_ms": 305, "stage": "auth", "error": "…" }`

- `stage` 取值 `connect|tls|auth|mail_from|rcpt_to|data|quit|config|unknown`;`error` 脱敏不含密码。

错误:400;401;403;405;429;503 `ERR_MAIL_UNAVAILABLE`;500。

---

## 产品级升级新增端点（Phase 1–3，2026-12-25；契约补全 2026-12-26）

### 云盘常驻与零上传副本
- `POST /files/{id}/pin` — 属主;body `{ "pinned": true|false }`(缺省 true);仅 `ready|linked` 可设置(uploading → 409 `ERR_FILE_NOT_READY`;墓碑 → 410 `ERR_FILE_DELETED`;非属主/不存在 → 404)。`ready ∧ pinned=1` 豁免 48h GC,取消后立即成为 GC 候选。
- `POST /files/{id}/copy` — 属主;仅 `ready|linked`(uploading → 409 `ERR_FILE_NOT_READY`)。201 响应 `{ file_id, name, size, mime, sha256, status:"ready" }`;优先同盘硬链接(零磁盘增长,写保护档也可用),回退流式拷贝前才做磁盘水位检查;计入个人配额(不足 → 507 `ERR_QUOTA_EXCEEDED`,水位 → 507 `ERR_STORAGE_FULL`);副本按 `expect_message` 语义落库:`hold_reason='expect_message'` + 30 天 `hold_until`(与普通 expect_message 上传一致,期间不受 48h ready GC 回收);图片副本缩略图异步生成。

### 自助找回密码
- `POST /v1/auth/email-code` 新增 `purpose: "reset_password"`(仅对存在且未停用账号异步发信;存在/不存在统一 200 `{status:"sent",cooldown_secs}` 防枚举);绕过 `login_code_enabled` 与 80% 软降级,保留全局日硬上限(503)与单邮箱/单 IP 限速。
- `POST /v1/auth/password-reset`(免登录)— `{ "email", "code", "new_password" }`;验证码一次性/5 次错锁/10 分钟过期;成功改密并吊销该用户全部 `issued_tokens`、清全部设备、作废未消费 `email_codes` 与 `l1_codes`、清推送订阅、踢在线 WS;审计 `user_password_reset_self`。错误:400 `ERR_BAD_REQUEST`(口令不足 8 字符/参数)/`ERR_EMAIL_CODE_INVALID`;403 `ERR_ACCOUNT_DISABLED`;429。限速:按邮箱+IP `KindLogin` 10/h。

### 群治理（owner / admin / member）
- `POST /v1/convs/{id}/members/{uid}/role` — 仅群主;`{ "role": "admin"|"member" }`;不可改自己(400 self)/另一 owner(400 `不能修改群主角色`);非成员 404;p2p 400;冻结 403 `ERR_CONV_FROZEN`。审计 `conv_role_change`。
- `POST /v1/convs/{id}/transfer` — 仅群主;`{ "to_user_id": "..." }`;目标须为成员且未停用(停用 → 400);同一事务内旧群主→`member`、新群主→`owner`。审计 `conv_transfer`。
- 权限矩阵:owner = 改名/加人/踢 admin|member/改角色/转让/解散;admin = 改名/加人/踢 member;member = 无管理权。
- 帧面 `GRP_ADD` 放宽至 `owner|admin`;`GRP_KICK` 按层级(owner 可移除 admin|member,admin 仅可移除 member);授权判定与写入在同一事务(消除 TOCTOU);`GRP_LEAVE` 群主拒、并发转让后同样拒(事务内判定)。
- `GET /v1/convs` 增加 `members_roles`(见 §1.4 字段说明)。

### 扫码临时登录
- `POST /v1/qr/login/start`(免登录)— body 可选 `{ "device_name"?: string(≤80), "ua"?: string(≤160) }`;`device_id` 由服务端生成(`qr-<12hex>`),忽略客户端传入。响应 `{ request_id(32hex), poll_secret(48hex), device_id, expires_at, qr_url }`;`qr_url = <public_url 或 请求 scheme://host>/qr#<request_id>`(生产部署请配置 `public_url`;反代 TLS 终结时按受信 `X-Forwarded-Proto` 判 https)。请求有效期 90s。限速 `KindQRStart` 10/min/IP。
- `GET /v1/qr/login/{id}/status`(免登录)— 头 `X-QR-Poll-Secret: <poll_secret>`;响应 `{ request_id, status: pending|approved|rejected|consumed|expired, expires_at }`;限速 `KindQRStatus` 180/min/IP。
- `POST /v1/qr/login/{id}/redeem`(免登录)— body `{ "poll_secret": "..." }`(兼容 `X-QR-Poll-Secret` 头);仅 `approved` 且未过期可核销一次;响应 `{ user_id, device_id, access_token, refresh_token, expires_at, session_max_exp }`(`session_max_exp` 为库内真实硬上限)。限速 `KindQRRedeem` 30/min/IP。错误:400 `ERR_QR_INVALID`(过期/已用/错密钥/未批准,统一不区分原因)。
- `GET /v1/qr/login/{id}`(已登录手机端)— 响应 `{ request_id, device_name, ua, ip, status, expires_at }`(device_name/ua/ip 为发起端自报展示字段)。
- `POST /v1/qr/login/{id}/approve`(已登录手机端)— body 可选 `{ "session_ttl_secs"?: int }`(默认 7200,夹取 [300, 86400]);受限临时会话不得批准扫码登录(403 `ERR_SCOPE_DENIED`)。
- `POST /v1/qr/login/{id}/reject`(已登录手机端)。
- `GET /qr` — 落地页(仅 fragment `#<request_id>`;CSP `default-src 'none'` + `frame-ancestors 'none'`,另发 X-Frame-Options DENY / nosniff)。
- **安全契约**:扫码临时会话带 `session_max_exp`(默认 2h),后续 refresh 不可突破;到期只吊销该设备的受限凭证。受限会话不可自助签发 L1 码(`POST /v1/auth/l1` → 403)、不可批准新的扫码登录。桌面端 redeem 成功后**必须展示当前登录账号 `user_id` 并请用户确认**;手机端确认页应展示 `device_name/ua/ip` 供核对(防 QR 钓鱼/登录混淆)。

### 零成本 wake-only 离线推送
全部端点需登录(`/v1/push/vapid-key` 公钥本身非机密,但仍要求 L2);`push.enabled=false` 时 `POST /v1/push/subscriptions` 与 `/v1/push/test` 返回 400「服务端未启用离线推送」。
- `GET /v1/push/vapid-key` — `{ enabled, public_key }`
- `GET /v1/push/subscriptions` — 列出当前用户订阅(脱敏 `auth_secret`/`secret_token`,仅 `has_secret`)
- `POST /v1/push/subscriptions` — 注册/更新 `webpush`/`unifiedpush`/`webhook` 订阅(强制 https、SSRF 校验、禁 userinfo/重定向、单用户上限 20 在单事务内校验、响应 200 `{id,device_id,kind,endpoint}`)
- `DELETE /v1/push/subscriptions/{id}` — 删除本人订阅
- `POST /v1/push/test` — body 可选 `{ "id"?: string }`;发一次无正文唤醒测试;10/min/用户
- 载荷 schema(webhook/明文 unifiedpush;webpush 为 aes128gcm 加密后的同内容):`{ "type": "wake", "conv_id": "...", "unread": 1, "mention": false }` — 永不包含消息正文/附件名/发送者;`unread` 当前固定 1(表示有新消息,精确未读由客户端按 `last_read_seq` 计算)。

### 管理台系统概览与用户配额
- `GET /v1/admin/overview` — 返回 `counts`(统计计数;单 SQL 快照聚合 + 5s 短 TTL 缓存,统计失败显式 500)、`online`(按主体前缀分桶 `users`/`agents`/`nodes`)、`disk`(`{ "level": "ok"|"warn"|"predict_alert"|"write_protect"|"emergency" }`)、`backup`、`mail`、`push`、`uptime_seconds`、`schema_version`。
- `PUT /v1/admin/users/{id}/quota` — `{ "quota_bytes": number | null }`;**必须带该字段**:`{}`/缺字段/非整数/负数/超过 `2^50` → 400;`null` 显式恢复系统默认;`0` 为合法自定义配额(禁止该用户上传/复制);200 返回 `{user_id, quota_bytes, quota_is_custom, default_quota_bytes, effective_quota_bytes}`;审计 `user_quota_set` 记录旧值(`old_quota_bytes`)。`GET /v1/admin/users/{id}` 的 `storage` 字段:`used_bytes/quota_bytes/quota_is_custom/default_quota_bytes/effective_quota_bytes`。

### 运维
- `imtreed doctor [--config <path>] [--json]` — 只读自检(数据库以 `mode=ro&_busy_timeout=5000` 打开);退出码:0 = 无 FAIL(允许 WARN),1 = 有 FAIL。
- `web_dir` — 启动时校验必须存在且为目录,否则启动失败;`/assets/*` 缺失返回 404(不回落 index.html);拒绝点文件/点目录与指向根外的符号链接;`/ws,/healthz,/s,/qr,/v1/,/files/,/proxy/` 为保留前缀。
