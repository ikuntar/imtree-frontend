# 管理端能力设计(admin plane)

状态:**已实现**(2026-10-26,批 A/B/C 全部落地;e2e `scripts/e2e/admin_plane.py` 29 项)。本文件同时是契约。
目标读者:前端(管理员页契约)、后端(实现顺序)、运维(能力边界)。

---

## 1. 定位与原则

管理端 = 同一 HTTP 面上的 `/v1/admin/*` 子集,**不是第二个服务**:没有独立端口、没有帧协议、
没有"管理员通道"。前端管理页、脚本、curl 打的是同一套 TLS/鉴权/限速/审计。

四条原则(按优先级):

1. **薄**:只做治理(开号、授权、纠错、看账),绝不"代替用户操作"——不代发消息、不代传文件、不代登录(不做 impersonation)。
2. **留痕**:每个写动作落审计;审计是哈希链,查得到、改不动。
3. **幂等 + 不泄露存在性**:重复动作回同一结果;不该让人知道的(邀请码是否存在、某人是否被停用)不在错误体里区分。
4. **防自锁**:任何能把最后一个管理员锁在门外的操作,直接拒绝。

三条授权轴必须分清,后端已按此实现,新接口沿用:

| 轴 | 判定依据 | 管什么 |
|---|---|---|
| 系统角色 | `users.role = admin` | 开号/邀请/停用/角色/审计(本文档范围) |
| 群内角色 | `conversation_members.role` (`owner`/`admin`/`member`) | 改名、加人、踢人(群主/群管理员,**不是**系统 admin)；群主可经 `POST /v1/convs/{id}/members/{uid}/role` 授予/撤销 admin、经 `POST /v1/convs/{id}/transfer` 转让群主;admin 仅可改名/加人/踢 member,不可解散/转让/改角色/踢 admin 或 owner;帧面 GRP_ADD/KICK/LEAVE 在单事务内完成授权判定与写入(帧面 GRP_ADD 由 owner+admin 均可用) |
| 资源属主 | `owner_id` / 注册表属主 | 自己的文件、设备、服务、授权 |

系统 admin 在别人的群里只是普通成员;群主在自己的群里能改名踢人,但不是管理员。

---

## 2. 能力矩阵

### v1 要做

| # | 能力 | 类型 | 为什么 |
|---|---|---|---|
| A1 | 用户列表 | 读 | 管理员页"看现状"的地基;支持按名字前缀/角色/状态过滤 |
| A2 | 用户详情 | 读 | 停用/重置口令之前必须能看清"这个人有几台设备、最近什么时候来过" |
| A3 | 邀请列表 | 读 | 忘了哪张码发给谁、哪张已被谁核销 |
| A4 | 会话列表 | 读 | 看有哪些群、谁是群主、规模多大 |
| B1 | 停用账号 | 写 | 离职/设备丢失的止损动作:立即失效全部凭证 |
| B2 | 恢复账号 | 写 | 停用的逆操作;恢复后必须重新登录(旧凭证已废) |
| B3 | 重置口令 | 写 | 用户忘记口令;服务端生成一次性临时口令,明文只回显一次 |
| B4 | 改角色 | 写 | 升/降管理员;带防自锁护栏 |
| B5 | 用户级踢线 | 写 | 停用/重置的副作用,单独暴露给排障用 |
| C1 | 冻结群 | 写 | 违规/失控群的止损:只读但不毁历史,可解冻 |
| C2 | 解冻群 | 写 | C1 的逆操作 |

### v1 明确不做(以及理由)

| 不做 | 理由 |
|---|---|
| 删除账号 | 消息、审计主体、附件都引用 user id;删了历史就散架。用停用代替 |
| 解散群(管理员) | 解散是**群主**的权利(见 §3 C 节);管理员用冻结止血,不替群主处置私有组织 |
| 代发消息 / 代上传 | 违背"薄";治理不需要冒用身份 |
| 代登录(impersonation) | 运维调试需求可用"停用+重置口令"覆盖,收益不抵风险 |
| 全站消息搜索 | 自用无需求,是最大的信息泄露面 |
| 群/文件/服务的超级管理 | 同上;现有属主模型够用 |

---

## 3. 接口草案

统一约定:

- 鉴权:`Authorization: Bearer *** 且 `role=admin`;缺/无效 401,非 admin 403。
- 分页:一律 **keyset**(`?limit=&cursor=`,默认 50、上限 200),不用 offset(翻页期间数据变动不会错页)。
- 过滤:只做等值 + 名字前缀(`q`),`LIKE` 一律转义 `% _ \`;不做全文/模糊全站搜索。
- 响应统一 `{"items":[...],"next_cursor":"","meta":{...}`,`meta` 只放聚合计数。
- 时间:出口一律 **毫秒**;库内秒。
- 所有写动作**幂等**:重复执行回同一结果(不报"已经做过了")。

### A1 `GET /v1/admin/users`

Query:`q`(名字前缀)、`role=admin|member`、`status=active|disabled`、`limit`、`cursor`。

```json
{ "items": [ { "id": "u1", "name": "alice", "role": "member", "disabled": false,
               "created_at": 1760000000123, "last_seen": 1792664199455,
               "device_count": 2 } ],
  "next_cursor": "",
  "meta": { "admin_count": 1, "total": 12 } }
```

`meta.admin_count` = **未停用**的管理员数 —— 前端据此直接禁用"降级/停用最后一个管理员"的按钮,不必先点一次吃 403。

### A2 `GET /v1/admin/users/{id}`

```json
{ "id": "u1", "name": "alice", "role": "member", "disabled": false,
  "disabled_at": 0, "created_at": 1760000000123,
  "devices": [ { "id": "eng-1a2b", "ua": "imtree-cli linux/amd64",
                 "last_seen": 1792664199455, "revoked": false } ],
  "conv_count": 3,
  "storage": { "used_bytes": 123456, "quota_bytes": 2147483648, "quota_is_custom": false,
                "default_quota_bytes": 2147483648, "effective_quota_bytes": 2147483648 } }
```

`storage` 字段口径:`quota_bytes` 为库内存储自定义值(0=未自定义),是否生效看 `quota_is_custom`;
`effective_quota_bytes` 是实际生效配额(自定义值或默认值;`0`=禁止该用户上传/复制,`null`=不限)。
`PUT /v1/admin/users/{id}/quota` 必须显式带 `quota_bytes` 字段:`{}`/缺字段/负数/超 2^50 → 400,
`null` 恢复默认;审计记录 `old_quota_bytes` 与新区间。

不存在 → 404 `ERR_NOT_FOUND`(admin 面上"存在性"本身不是秘密)。

### A3 `GET /v1/admin/invites`

Query:`status=pending|redeemed|expired|revoked`、`limit`、`cursor`。

```json
{ "items": [ { "id": "inv-1", "note": "给 alice", "status": "redeemed",
               "issuer": "u-admin", "created_at": 1760000000123,
               "expires_at": 1760604800123, "redeemed_by": "u1",
               "redeemed_at": 1760100000123 } ], "next_cursor": "" }
```

`status` 的 `expired` 是**读时判定**(`expires_at < now` 且仍 pending),不靠后台任务回写。

### A4 `GET /v1/admin/convs`

Query:`type=p2p|grp`、`limit`、`cursor`。

```json
{ "items": [ { "conv_id": "c-1", "type": "grp", "name": "研发群",
               "owner": "u1", "member_count": 5, "max_seq": 105,
               "updated_ts": 1760000000123 } ], "next_cursor": "" }
```

只读。不解散、不改名(改名走群角色)。

### B1 `POST /v1/admin/users/{id}/disable`

请求:无体(或 `{"reason":"离职"}` 可选,写进审计)。

语义(必须四处同时生效,少一处就是假停用):

1. `users.disabled=1`,记 `disabled_at`;
2. 该用户**全部** `issued_tokens` 置 `revoked`(access/refresh 立即失效);
3. 该用户全部 `devices` 置 `revoked=1`、`token_hash=''`;
4. 踢掉在线连接(帧会话注册表按 user 关连接,回 `ERR_ACCOUNT_DISABLED`)。

响应:`200 {"id":"u1","disabled":true,"revoked_devices":2,"revoked_tokens":5}`。
幂等:已停用再停用 → `200 disabled=true`,吊销计数为 0。

### B2 `POST /v1/admin/users/{id}/enable`

`users.disabled=0`。**不恢复任何凭证**:设备仍是 revoked,必须重新登录(这正好符合"停用即清场")。
幂等:已启用再启用 → 200。

### B3 `POST /v1/admin/users/{id}/password`

请求:`{"password":"<新口令>"}` 或 `{"password":null}`(服务端生成 16 位随机)。

- 服务端只存 argon2id 哈希,明文**只在响应里出现一次**:`{"password":"Xy7-...","revoked_tokens":5}`;
- 同时吊销该用户全部 refresh(强制重新登录,防止旧会话继续用);
- 审计 `user_password_reset`(不记明文);
- **不引入** `must_change_password` 状态机(v1 不做:会改动登录流程,收益低)。

### B4 `POST /v1/admin/users/{id}/role`

请求:`{"role":"admin"|"member"}`。护栏(任一命中即拒绝,`ERR_SCOPE_DENIED` + 明确 message):

- 不能改**自己**(降级自己=自锁;升级自己也无意义);
- 不能降级**最后一个未停用的 admin**;
- 目标已停用时拒绝(先恢复再改角色)。

响应:`200 {"id":"u1","role":"admin"}`;幂等:同角色重复设置 → 200。

### B5 `POST /v1/admin/users/{id}/kick`

只踢线、不动凭证(排障用:怀疑某台设备被盗,但不想清掉全部会话)。
响应:`200 {"kicked":2}`。**注意**:被踢的连接重连后仍可继续用(凭证未废),要彻底止血用 B1。

### C. 会话治理(冻结 / 解散)

授权轴刻意分开:**管理员冻结、群主解散**。管理员在自己的治理面里有"停止生产"的手段,
但不替群主处置一个私有组织;群主能解散自己的群,但不能冻结(他可以不管或退群)。

**冻结(管理员,可逆)**

- 只读:拒新消息、拒加人、拒踢人、拒改名(HTTP 改名同判),回 `ERR_CONV_FROZEN`;
- **放行**:PULL/已读/退群/**撤回** —— 治理目的是停止生产内容,不是阻止纠错(消息不可编辑);
- 状态对客户端可见:`GET /v1/convs` 列表项 `frozen`;管理端会话列表同样带 `frozen`;
- 幂等:重复冻结/解冻 200 + `changed=false`;审计 `conv_freeze` / `conv_unfreeze`。

**解散(群主,不可逆)**

- `POST /v1/convs/{id}/dissolve`,仅群内 `owner`;p2p 会话 400(两人退群即可,没有"解散"可言);
- 语义:会话打墓碑(`dissolved_at/by`)+ **清空成员关系**;消息与文件**保留**(审计/追溯);
- 因此所有"仅成员可用"的路径自动失效:列表消失、PULL/发送/变更同步 404 ——
  不需要在每个 handler 里再补一道闸(这正是选择"清成员"而不是"删会话"的原因);
- 幂等:重复解散 `already=true`;审计 `conv_dissolve`。

### 复用现有(不改)

- `POST /v1/admin/users` 建号、`POST /v1/admin/convs` 建会话
- `POST /v1/admin/invites` 签邀请、`DELETE /v1/admin/invites/{id}` 吊销
- `GET /v1/admin/audit` 查审计(建议后续加 `?actor=&target=` 过滤,非 v1 必须)

---

## 4. 数据模型变更

```sql
-- 迁移:internal/store 增量补列(存量库 ALTER,幂等)
ALTER TABLE users ADD COLUMN disabled    INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0,1));
ALTER TABLE users ADD COLUMN disabled_at INTEGER;              -- 毫秒?统一用秒存、出口毫秒
```

`issued_tokens.status` 已有 `revoked`;`devices.revoked` 已存在。**不需要新表。**

审计动作新增常量:`user_disable`、`user_enable`、`user_password_reset`、`user_role_change`、`user_kick`。
审计体里放 `actor`/`target`/`reason`,**永不**放明文口令或 token。

---

## 5. 错误码

| 码 | HTTP | 场景 |
|---|---|---|
| `ERR_ACCOUNT_DISABLED` | 403 | 已停用账号尝试登录/续期/用旧 access(踢线原因也用这个) |
| `ERR_NOT_FOUND` | 404 | admin 面查不存在的用户/邀请/会话 |
| `ERR_SCOPE_DENIED` | 403 | 非 admin;或触发防自锁护栏(带具体 message) |

不给"最后一个管理员"单独造码:message 里写清("不能停用最后一个管理员"),前端靠
`meta.admin_count` 提前禁用按钮,而不是靠错误码做事后补救。

---

## 6. 安全边界

- 停用必须**四处一致**(见 B1),否则会出现"界面上停用了,实际旧 token 还能用"——这比不做更危险。
- 恢复**不**恢复凭证:重新登录是唯一入口,避免"停用期间被人拿旧 refresh 复活"。
- 口令重置是**唯一**会返回明文口令的接口;必须只走 TLS、只在响应体出现一次、不落日志、不落审计。
- 管理面无"批量"动作:v1 不做批量停用/批量签码(一次误操作影响面太大)。
- 管理员自己忘记口令 = 运维问题:走本地 SQL/CLI 救援(文档里写清),不设计"管理员互救"的接口。

---

## 7. 实施分批与验收

### 批 A:只读(0.5 agent-日)

users / invites / convs 三个列表 + 用户详情。无 schema 变更。
验收(e2e):
1. 建 3 个用户、1 张已核销邀请、1 个群 → 三个列表字段齐全、分页游标可用;
2. `q` 前缀过滤命中且 `%` 通配符被转义(传 `%` 不返回全站);
3. 非 admin 调用 → 403;缺 token → 401;
4. `meta.admin_count` 与真实未停用 admin 数一致。

### 批 B:生命周期(1 agent-日)

`users.disabled` 迁移 + B1/B2/B4 + 停用拒绝登录 + 错误码。
验收:
1. 停用后:旧 access 调任意 `/v1/*` → 401/403;旧 refresh 续期 → 403;在线 WS 连接被关且原因是 `ERR_ACCOUNT_DISABLED`;
2. 用同一 `device_id` 重新登录 → 403(不是"顶号成功");
3. 恢复后重新登录成功,旧 refresh 仍不可用;
4. 停用自己 → 403;停用最后一个 admin → 403;降级自己 → 403;
5. 审计里能看到 `user_disable`/`user_enable`/`user_role_change`,链校验 `chain_ok=true`。

### 批 C:口令与踢线(0.5 agent-日)

B3/B5。
验收:
1. 重置后旧 refresh 全部失效、新口令可登录、响应里出现一次性明文且再查不到;
2. `kick` 只断连接不动凭证(重连可用);
3. 审计 `user_password_reset` 不含明文。

### 批 D(可选,0.3 agent-日)

审计 `actor`/`target` 过滤;邀请 `note` 列表侧展示。

---

## 8. 默认值(可否决)

| 项 | 默认 | 可否决点 |
|---|---|---|
| 删除账号 | **不做**,用停用 | 若你要求真删,需明确历史消息/审计如何处置 |
| 停用的设备语义 | 全部 revoked,恢复后必须重新登录 | 可改为"恢复时保留设备" |
| 口令重置 | 服务端生成一次性明文回显 | 可改为管理员自填 |
| 改角色护栏 | 不能改自己 + 不能动最后一个 admin | 可放宽为"只拦最后一个" |
| 列表分页 | keyset,默认 50 上限 200 | 可调 |
| 批量操作 | v1 不做 | 若你常一次处理多人,再议 |
| 群/文件超级管理 | 不做 | 同上 |
