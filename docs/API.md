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

`access_token` 来自帧面 `AUTH`(method=`password` / `access_token` / `l1_token` / `agent_token`)成功后的 `AUTH_OK`。HTTP 面不接受设备头、Cookie 或 query 参数传凭证。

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
| GET | `/v1/devices` | L2 | [P§3.5] |
| DELETE | `/v1/devices/{id}` | L2 | [P§3.5] |
| POST | `/v1/password` | L2 | [P§3.5] |
| POST | `/v1/auth/l1` | L2(见 §1.5) | [EXT] |
| POST | `/v1/admin/users` | Admin | [EXT] |
| POST | `/v1/admin/convs` | Admin | [EXT] |
| POST | `/v1/admin/invites` | Admin | [EXT] |
| DELETE | `/v1/admin/invites/{id}` | Admin | [EXT] |
| GET | `/v1/admin/audit` | Admin | [EXT] |
| GET | `/v1/shares` | L2 | [EXT] |
| POST | `/v1/grants` | L2(须资源属主) | [P§3.5] |
| GET | `/v1/grants` | L2 | [P§3.5] |
| DELETE | `/v1/grants/{id}` | L2(须签发者) | [P§3.5] |
| GET | `/v1/convs` | L2 | [EXT] |
| POST | `/v1/convs/{id}/name` | L2(群 owner/群 admin) | [EXT] |
| GET | `/v1/services` | L2 | [EXT] |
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

### 0.7 字段时间单位表

前端在边界层归一化时间字段时以本表为唯一依据(同一字段在不同面单位不同,不要按名字猜):

| 字段 | 单位 | 面 |
|---|---|---|
| `users.last_seen` / `devices.last_seen` | unix **秒** | DB / `GET /v1/devices` |
| `grants.exp` | unix **秒** | `POST/GET /v1/grants` |
| `messages.msg_ts` / `messages.edited_at` | epoch **毫秒** | 帧面 MSG / PULL_RESP |
| `/v1/convs` 的 `updated_ts` | epoch **毫秒** | `GET /v1/convs` |
| L1 的 `expires_at` | RFC3339 UTC 字符串 | `POST /v1/auth/l1` |
| 审计 `entries[].ts` / `since_ts` | unix **秒** | `GET /v1/admin/audit` |

---

## 1. `/v1/*` 管理面与自助面

路由是手写前缀解析:`/v1/` 后按固定段匹配;未命中 → `404` + `ERR_BAD_REQUEST`。方法不符 → `405` + 码仍为 `ERR_BAD_REQUEST`(复用,非标准语义,见 ERRORS.md §5)。

### 1.1 POST `/v1/invites/redeem` — 核销邀请码建号 [P§3.5]

无需登录(邀请码即一次性凭证)。固定键 `invite:redeem` 参与 `KindHTTP` 限速(240/分钟,全实例共享该桶)。

请求:

```json
{ "invite_code": "CROCKFORD-BASE32", "username": "alice", "password": "alice-pass" }
```

- `invite_code` 必填;归一化容忍 Crockford 大小写与分隔符。
- `username` / `password` **必填**(注册只经邀请码建号,2026-10-21 拍板):先建 `member` 账号,再单事务核销(`invites.redeemed_by` 需要真实 user id);核销失败会回补删除本次新建账号。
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
| 400 | `ERR_BAD_REQUEST` | JSON 非法/未知字段/缺 `invite_code`/用户名口令只给一个;以及**不存在、过期、用完、已吊销、字符非法**统一此响应 |
| 429 | `ERR_RATE_LIMITED` | 固定键限速 |
| 500 | `ERR_INTERNAL` | 建号落库失败(如磁盘/约束错误) |

### 1.2 GET `/v1/devices` — 设备列表 [P§3.5]

请求:无参数。

响应 `200`:

```json
{ "devices": [ { "id": "dev-1", "last_seen": 1760000000, "ua": "imtree-cli/1", "current": true } ] }
```

空列表为 `[]`(不是 `null`)。`last_seen` 为 unix 秒,未知为 0;`ua` 未知为空串。`current` 标记本次请求所用凭证的设备(G-8),前端据此禁用「吊销自己」。

错误:401;405(`ERR_BAD_REQUEST`);429。

### 1.3 DELETE `/v1/devices/{id}` — 吊销单设备 [P§3.5]

请求:无 body。`{id}` 仅允许 `[0-9A-Za-z_-]`、长度 ≤64(防路径注入),否则 400。

语义:

- 该设备全部活跃凭证置 `revoked`(jti 黑名单)、清 `devices.token_hash`、`revoked=1`;若装配了 SessionKicker,尽力立即踢线。
- **不能吊销当前会话所在设备** → 400(请用登出或改密)。
- 不存在或属于他人 → **404 `ERR_NOT_FOUND`**(防枚举;不再错报 401)。

响应 `200`:`{ "id": "dev-1", "status": "revoked" }`

错误:400(id 非法/当前设备);401;404;405;429。

### 1.4 POST `/v1/password` — 改密 [P§3.5]

请求:

```json
{ "old_password": "…", "new_password": "…" }
```

两者均必填(非空);实现层不校验最小长度(口令强度由客户端/运维约束)。

响应 `200`:`{ "user_id": "…", "status": "changed" }`

副作用:**除当前设备外,全部设备凭证吊销**并清 token_hash;当前会话保留。旧口令错误 → 401 `ERR_NOT_AUTHENTICATED`(与登录同口径,不区分"无此人/口令错")。

错误:400(缺字段/JSON 非法);401;429。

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
{ "name": "alice", "password": "…", "role": "member" }
```

- `name` / `password` 必填;`role` 省略时 `member`,只接受 `admin|member`。
- 口令以 argon2id 编码存储。

响应 `200`:`{ "user_id": "…" }`

错误:400(字段非法);401;403;**409 `ERR_CONFLICT`(用户名已存在)**;429;500(落库失败)。用户名唯一由 `users.name` 的 UNIQUE 索引保证(2026-10-21 拍板,G-17),重名直接 409,不会建出同名账号。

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
      "max_seq": 105, "last_read_seq": 98, "updated_ts": 1760000000123 }
  ],
  "has_more": false
}
```

字段与语义:

- `max_seq` = 会话 seq 水位(会话当前最大 seq)。
- `last_read_seq` = **本人**已读水位(`conversation_members` 按用户存)。
- `updated_ts` = 该会话最后一条**非墓碑**消息的时间(epoch **毫秒**);会话内无消息时 = 会话创建时间 × 1000。
- 排序:`updated_ts` DESC;同值按 `conv_id` ASC。
- `members` 顺序:角色 owner > admin > member,同角色内按 `user_id` 升序。
- **未读 = `max_seq − last_read_seq`,由客户端本地计算**(不另设未读接口;墓碑不计入 `max_seq`)。
- `name` = 群名(G-4);空串 = 未命名。**p2p 会话恒为空串**,仅 grp 有意义。
- `members_read` = 各成员已读水位(G-6):`user_id → last_read_seq`(与 `members` 同集合);用于「对端已读」显示。头像仍为二期。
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
{ "user_id": "u1", "name": "alice", "role": "member", "device_id": "dev-1" }
```

`device_id` = **当前 access token** 所属设备(不是请求头传入值)。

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

配置项:`http.allowed_origins`(字符串数组;**空数组 = 不启用**)。

| 配置 | 行为 |
|---|---|
| 空(默认) | **不下发任何 CORS 响应头**,且 `/ws` **拒绝带 `Origin` 的浏览器升级**;非浏览器客户端无 `Origin`,不受影响 |
| `["*"]` | 全放行(回显 `*` 或具体 Origin) |
| 显式列表 | 仅列表内 Origin 放行;不在列表内按"空配置"处理 |

- 预检:`OPTIONS` **免鉴权**,命中放行规则时返回 **204**(空体,带 `Access-Control-Allow-*`)。
- `Access-Control-Allow-Headers`:`Authorization`, `Content-Type`, `If-Match`, `Range`。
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
