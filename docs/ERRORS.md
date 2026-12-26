# imtree 错误码对照表

> 目的:把"码 → 传输层 → HTTP 状态 → retryable → 客户端动作"钉死,并标明**两层 retryable 口径**。
> 对齐来源:`internal/api/errors.go`(帧层)、`internal/adminapi/errors.go`(`/v1/*` HTTP 信封)、`internal/files/errors.go`(`/files/*` HTTP 信封)、`internal/api/httpproxy.go`(`/proxy/*`,只有状态码)、`docs/PROTOCOL.md` §7。
> 未列码通则:客户端按 `retryable=false` 处理并透传 `message`;**不要因为 HTTP 状态是 5xx 就自动重试**。

## 1. 两层 retryable 口径

imtree 有两条独立的错误通道,各有一套 retryable 判定:

| 层 | 载体 | 字段/映射 | 覆盖范围 |
|---|---|---|---|
| 帧层 | `ERR` 帧(WS/TCP) | `ERR.retryable`(bool)、`after_ms`、`queue_pos`;由 `api.retryableFor` 决定 | 只覆盖帧层码:`ERR_RATE_LIMITED`、`ERR_NODE_OFFLINE`、`ERR_QUEUE_FULL`、`ERR_INTERNAL`、`ERR_FILE_NOT_READY` |
| HTTP 层 | 状态码 + JSON `{"error":{...}}` | `error.retryable`;`adminapi.retryableCodes` / `files.retryableCodes` 各自决定 | `/v1/*` 仅 `ERR_RATE_LIMITED`;`/files/*` 为 `ERR_RATE_LIMITED`、`ERR_FILE_NOT_READY`、`ERR_HASH_MISMATCH` |

两条通道**不互相约束**:同一个码在帧层与 HTTP 层可以有不同的 retryable。典型:

| 码 | 帧层 retryable | HTTP 层 retryable | 原因 |
|---|---|---|---|
| `ERR_HASH_MISMATCH` | false(帧层不发此码) | **true**(`/files`) | 文件面语义:按 `bad_chunks` 重传差异片后重试 complete |
| `ERR_FILE_NOT_READY` | true(仅一次) | true(仅一次) | 等对方 complete;次数控制归客户端 |
| `ERR_INTERNAL` | **true**(≤3 次) | **false**(`/v1`、`/files`) | 帧层按 §7 允许有限退避;HTTP 面要求人工/上层判断 |
| `ERR_QUOTA_EXCEEDED` | false | false(`/files`) | 配额/群满,重试无意义 |

`docs/PROTOCOL.md` §7 的分层口径(勘误 2026-10-17)与上表一致:**文件类码的 retryable 由 HTTP 信封字段给定**。

## 2. 帧层错误码(`ERR` 帧,0x03)

**结构非法 vs 业务非法(2026-10-29 澄清)**:帧结构非法(缺必填指针/JSON 坏/长度字段不对)=`ERR_BAD_FRAME` 且**服务端断连**(帧边界已不可信);业务非法(kind 未知、body 超长、附件超限、非法成员)=`ERR_BAD_REQUEST`,**不断连**。超限帧(>max_frame_bytes)=`ERR_FRAME_TOO_LARGE` 且断连。

帧层载荷:

```json
{ "code": "ERR_RATE_LIMITED", "message": "…", "rid_ref": 17,
  "retryable": true, "after_ms": 1000, "queue_pos": 0 }
```

- `rid_ref` 回填出错请求的 `rid`;`after_ms` 仅限速类有意义;`queue_pos` 仅 `ERR_QUEUE_FULL`。
- 帧层**不发** `ERR_HASH_MISMATCH` / `ERR_STORAGE_FULL` / `ERR_FILE_TOO_LARGE` 等纯文件面码(附件引用失败只发 `ERR_FILE_NOT_FOUND` / `ERR_FILE_NOT_READY`)。

| 码 | HTTP 对照 | retryable | 断连 | 触发条件 | 客户端动作 |
|---|---|---|---|---|---|
| `ERR_NOT_AUTHENTICATED` | 401 | false | 否 | AUTH 前发送其它帧;凭证无效/已失效 | 重新 AUTH(凭证仍有效则免密重连) |
| `ERR_TOKEN_EXPIRED` | 401 | false | 否 | access/L1/agent 凭证 `exp` 已过 | L2 用 refresh 续期;L1/agent 回网页重新核销,**不得重试旧码** |
| `ERR_TOKEN_REVOKED` | 401 | false | 否 | jti 黑名单命中,或旧 refresh 被重用(泄露信号) | 清本地凭证,强制重新登录;**禁止自动重试** |
| `ERR_DEVICE_MISMATCH` | 403 | false | 否 | 绑定凭证在第二台设备提交(cnf 公钥不符) | 提示"凭证已绑定其他设备",回网页重签 |
| `ERR_SCOPE_DENIED` | 403 | false | 否 | 动作不在 scope/角色不够(如非群主踢人、**撤回他人消息且非管理员**、**作者撤回超过 120 秒窗口**);**非 admin 在 `POST /v1/auth/l1` 显式为他人签发**(省略 `user_id` 即本人,允许;admin 可为他人签发) | 提示权限不足;不重试;L1 场景改为省略 `user_id` 为本人签 |
| `ERR_SESSION_SUPERSEDED` | 409 | false | 是(旧会话) | 同 `device_id` 重复 AUTH 顶号 | 关闭旧会话;新会话接管,不自动回抢 |
| `ERR_PROTOCOL_STATE` | 409 | false | 否 | 状态机冲突(已鉴权连接重复 AUTH 等) | 纠正协议用法;不可重试 |
| `ERR_VERSION_MISMATCH` | 426 | false | 是 | `proto_version` 超出兼容窗 | 提示升级客户端;不重连旧版本 |
| `ERR_FRAME_TOO_LARGE` | 413 | false | 是 | 单帧 > 16MiB | 拆帧/改走文件;**当前实现见 §6 偏差①:可能直接断连而未送达此码** |
| `ERR_BAD_FRAME` | 400 | false | 是 | 长度前缀/帧头/JSON 语法/必填字段非法 | **必须断线重连**(帧边界已失同步) |
| `ERR_MSG_TOO_LARGE` | 413 | false | 否 | body >4000 rune 或整条 >64KB | 提示截断或改走文件;**禁止拆分 body**(Q12) |
| `ERR_CONV_NOT_FOUND` | 404 | false | 否 | `conv_id` 不存在/已删除,或撤回目标不存在 | 刷新会话列表;丢弃失效游标 |
| `ERR_NOT_MEMBER` | 403 | false | 否 | 会话存在,但请求者不是成员(或目标用户不是成员) | 刷新会话列表/申请入群;不要重试 |
| `ERR_MSG_NOT_FOUND` | 404 | false | 否 | 撤回目标 `seq` 不存在(旧编辑目标同码,编辑已移除) | 刷新消息;不重试 |
| `ERR_STREAM_TIMEOUT` | 408 | false | 是(随 CLOSE 后拆连接) | 心跳失联(3×15s 无入站/无 PONG) | 重连补拉;流级重开 |
| `ERR_BAD_REQUEST` | 400 | false | **否** | 业务参数/前置条件不满足;帧边界完好 | 修请求;不要断连重试 |
| `ERR_SEQ_GAP` | 500 | false | 否 | **服务端不发出**(2026-10-29 明确):seq 空洞只能由客户端从 PULL 结果本地发现;此码保留给客户端上报/上层代理使用 | 客户端保留游标不跳过;整会话重同步 |
| `ERR_RATE_LIMITED` | 429 | **true** | 否 | 分项限速命中(登录/消息/上传/连接) | 按 `after_ms` 退避重试 |
| `ERR_MAIL_UNAVAILABLE` | 503 | false | 否 | `AUTH(method=email_code)` 在管理员关闭邮箱验证码登录时返回 | 提示邮箱验证码登录已关闭,改用密码登录;不要自动重试 |
| `ERR_QUEUE_FULL` | 429 | **true** | 发送队列超限时是 | 每用户 in-flight bulk >3 且队列满(≥20),或排队 >10min | 展示 `queue_pos`;按 `after_ms` 退避,或改走云盘 |
| `ERR_FILE_NOT_FOUND` | 404 | false | 否 | 消息引用的 file_id 不存在或非本人可见 | 刷新附件;不重试 |
| `ERR_FILE_NOT_READY` | 409 | **true(仅一次)** | 否 | 消息引用尚未 `ready` 的文件 | 等 complete 后重试一次;仍失败则放弃 |
| `ERR_FILE_RECYCLED` | 410 | false | 否 | 补发/outbox 引用已被 GC 回收的文件 | **引导用户重传;禁止死循环自动重试**,outbox 标记失败待人工触发 |
| `ERR_FILE_DELETED` | 410 | false | 否 | 文件被**属主删除**(`DELETE /files/{id}`)或已 GC;任何读取(下载/缩略图/分片/complete/hold/release)一律本码 | 历史消息里按 `name`/`size` 显示「文件已删除」;需重传时重新上传。⚠️ 2026-10-23 起 `ERR_FILE_RECYCLED`/`ERR_UPLOAD_EXPIRED` **不再由数据面返回**(三码语义合一,库里只有 `status=deleted` 一种墓碑,区分不出删除来源),旧码保留仅为兼容常量 |
| `ERR_METHOD_NOT_ALLOWED` | 405 | false | 否 | 端点存在但方法不对 | 修正方法;不重试 |
| `ERR_CONV_FROZEN` | 403 | false | 否 | 会话被管理员冻结(只读):发送新消息/加人/踢人/改名被拒 | 提示「该群已被冻结」;不要自动重试;**撤回仍可用**(消息不可编辑) |
| `ERR_ACCOUNT_DISABLED` | 403 | false | 否 | 账号被管理员停用(登录/续期/旧 access 一律拒;在线连接被踢时也用它) | **不要重试、不要自动重登**:提示「账号已停用,请联系管理员」。停用会同时吊销全部凭证,重试只会一直失败 |
| `ERR_UPLOAD_EXPIRED` | 410 | false | 否 | **[已废弃 2026-10-23]** 原:`uploading` 超 24h 被 GC;现统一回 `ERR_FILE_DELETED` | 重新 initiate;旧 `upload_url` 作废 |
| `ERR_FILE_TOO_LARGE` | 413 | false | 否 | 单文件超 100MB 或 4GB 硬顶(帧层不发此码,仅 `/files`) | 改走共享目录流式/压缩;不重试 |
| `ERR_STORAGE_FULL` | 507 | false | 否 | 磁盘水位 ≥90% 或剩余 <2GiB(仅云盘写路径) | 提示空间不足,停止上传;**消息写入不受影响** |
| `ERR_QUOTA_EXCEEDED` | 507 | false | 否 | ① 用户云盘配额超(`/files`);② **群成员数 >50(帧层,借用此码)** | 清理/申请配额;群满则不能加人。不要把 507 一律当磁盘满 |
| `ERR_SVC_NOT_FOUND` | 404 | false | 否 | `service_id` 不存在/节点已摘除 | 刷新 `SVC_LIST` |
| `ERR_SVC_CONFLICT` | 409 | false | 否 | `SVC_REG` 服务 id 冲突且 spec 不符 | 节点侧上报管理员;不自动重试 |
| `ERR_NODE_OFFLINE` | 503 | **true** | 否(流级 CLOSE) | `STREAM_OPEN` 目标节点离线,或隧道中途断 | 提示离线;节点类操作退避重连 |
| `ERR_DIRECT_FAILED` | 502 | false | 否 | 同网直传探测/传输失败 | **自动降级云端中继**(成功路径);服务端不主动发此 ERR 帧,仅用于可观测 |
| `ERR_INTERNAL` | 500 | **true(≤3 次)** | 否 | 未分类服务端异常 | 退避重试 ≤3 次后上报;禁止无限重试 |

## 3. HTTP 层:`/v1/*`(adminapi)

**401 的码口径**:HTTP 面统一 `ERR_NOT_AUTHENTICATED`(不区分"缺失/过期/已吊销",避免泄露原因);
`ERR_TOKEN_EXPIRED` / `ERR_TOKEN_REVOKED` 只在**帧面 AUTH / HTTP 续期端点**出现。

信封:`{"error":{"code","message","retryable"}}`。码与状态映射来自 `adminapi.statusOf`。

| 码 | HTTP | retryable | 触发/来源 | 客户端动作 |
|---|---|---|---|---|
| `ERR_NOT_AUTHENTICATED` | 401 | false | 缺 Bearer、token 无效/过期、主体非法、用户不存在 | 重新登录/续期;不要重试同 token |
| `ERR_TOKEN_EXPIRED` | 401 | false | auth 层透传(续期相关) | 用 refresh 续期 |
| `ERR_TOKEN_REVOKED` | 401 | false | 吊销/重放检测(auth 层透传) | 清凭证,强制重新登录 |
| `ERR_DEVICE_MISMATCH` | 403 | false | cnf/设备绑定不符(auth 层透传) | 回网页重签 |
| `ERR_SCOPE_DENIED` | 403 | false | 已认证但 `role != admin`;或**非 admin 在 `POST /v1/auth/l1` 显式为他人签发**;或**扫码临时会话(带 session_max_exp)试图签 L1/批准扫码登录**;或撤回请求未通过「作者(120s 内)或管理员」判定(省略 `user_id` = 为本人签发,允许;admin 可为他人签发) | 换管理员账号;L1 场景省略 `user_id` 重试;临时会话请用常规登录;不重试同请求 |
| `ERR_SESSION_SUPERSEDED` | 409 | false | 顶号(HTTP 面少见,auth 层透传) | 关闭旧会话 |
| `ERR_RATE_LIMITED` | 429 | **true** | `KindHTTP` 240/分钟;邮箱验证码档位(5/小时/邮箱 + 60s 冷却、15/小时/IP);或邀请每周配额超限(auth 层映射);单邮箱每日发信上限/单邀请码累计发码上限 | 按 message 中的 ms 退避;邀请配额需等下周/换管理员 |
| `ERR_BAD_REQUEST` | 400 / 405 / 404 | false | 参数非法、JSON 非法、方法不符(405)、未知路由(404);收件邮箱域名无 MX/A 记录或声明 Null MX | 修请求;不要按状态码猜码 |
| `ERR_QR_INVALID` | 400 | false | 扫码登录请求不存在/过期/已被使用/未批准/poll_secret 不符(统一不区分原因,防枚举) | 重新生成二维码;不重试同一 request |
| `ERR_NOT_FOUND` | 404 | false | 设备不存在/非本人;邀请不存在 | 刷新列表;不重试 |
| `ERR_CONFLICT` | 409 | false | `conv_id`/成员唯一键冲突;**用户名或邮箱已存在**(建号、邀请核销建号、绑定/换绑邮箱) | 换 `conv_id`/去重成员/换用户名或邮箱 |
| `ERR_MAIL_UNAVAILABLE` | 503 | false | 服务端未配置邮件通道(SMTP/log)或发信失败;全局每日发信已达上限、软阈值触发暂停验证码登录、管理员已关闭邮箱验证码登录 | 隐藏/置灰邮箱验证码入口或提示管理员配置邮件服务,不重试 |
| `ERR_INTERNAL` | 500 | false | 落库/哈希/装配失败 | 展示通用错误;人工排查,**不自动重试** |

## 4. HTTP 层:`/files/*`(云盘)

信封:`{"error":{...,"bad_chunks":[…],"expected_sha256":"…","actual_sha256":"…","after_ms":…}}`——附加字段**平铺**在 `error` 内。

| 码 | HTTP | retryable | 附加字段 | 触发 | 客户端动作 |
|---|---|---|---|---|---|
| `ERR_NOT_AUTHENTICATED` | 401 | false | — | 缺/无效 Bearer | 重新登录 |
| `ERR_BAD_REQUEST` | 400 | false | — | 字段非法、片长越界、idx 越界、状态非 uploading、未知端点/方法 | 修请求;未知路由也是 400(不是 404) |
| `ERR_FILE_NOT_FOUND` | 404 | false | — | file_id 不存在/非法、非属主且未挂接、缩略图未生成/非图片 | 刷新;不重试 |
| `ERR_FILE_NOT_READY` | 409 | **true(仅一次)** | — | 下载/缩略图时文件仍 `uploading` | 等 complete 后重试一次 |
| `ERR_UPLOAD_EXPIRED` | 410 | false | — | 文件 `deleted` 且从未 complete(24h GC) | 重新 initiate |
| `ERR_FILE_RECYCLED` | 410 | false | — | 文件曾 ready 后被 GC;或对已删文件 hold | 引导重传;禁止死循环重试 |
| `ERR_FILE_TOO_LARGE` | 413 | false | — | `size` 超 100MB/4GB;或单片实收字节超声明上界 | 压缩/改共享目录;或修正片边界后重传该片 |
| `ERR_HASH_MISMATCH` | 422 | **true** | `bad_chunks[]`、`expected_sha256`、`actual_sha256`(合并字节数不符时 `actual_size`) | complete 覆盖/长度/整体 sha256 不符 | **只重传 `bad_chunks` 后重试 complete**;`bad_chunks:[]` 表示没有可定位的分片差异(如未收到任何分片、合并长度不符),通常需重新 initiate |
| `ERR_STORAGE_FULL` | 507 | false | — | 磁盘水位 ≥90%/96% 或剩余 <2GiB(initiate、分片、缩略图) | 清理空间;停止上传 |
| `ERR_QUOTA_EXCEEDED` | 507 | false | — | 用户配额(默认 2GiB,含 uploading)超 | 清理/申请配额;不重试 |
| `ERR_RATE_LIMITED` | 429 | **true** | `after_ms` | initiate 10/分钟;其余端点 240/分钟 | 按 `after_ms` 退避 |
| `ERR_INTERNAL` | 500 | false | — | 落库/磁盘/读分片/合并失败 | 人工排查;不自动重试 |

## 5. `/proxy/*` 与 `/ws`(无 JSON 错误码)

| 面 | 状态 | 语义 | 客户端动作 |
|---|---|---|---|
| `/proxy/` | 401 | 缺/无效 Bearer;带 `WWW-Authenticate` | 重新登录 |
| `/proxy/` | 404 | path 非法、服务不存在、无授权(同体,不泄露存在性) | 刷新 `SVC_LIST`;不要用 404 判断"服务是否在线" |
| `/proxy/` | 429 | 操作者 `KindHTTP` 超限;带 `Retry-After`(秒) | 按 `Retry-After` 退避 |
| `/proxy/` | 502 | 目标为 UDP、提供方离线、上游流错误 | 提示离线;稍后重试/换节点 |
| `/proxy/` | 503 | 流经平面或凭证校验器未装配 | 服务端装配问题;上报 |
| `/proxy/` | 504 | 单请求 60s 总超时 | 重试;长任务改流式接口 |
| `/ws` | 429 | 升级前 `KindConn` 5/分钟(按 IP) | 退避重连 |
| `/ws` | 503 | 并发连接超限或服务关停 | 退避重连/换实例 |
| `/healthz` | 200 | `{"status":"ok"}` | 存活探针 |

## 6. 已知偏差(以当前实现为准)

1. **`ERR_FRAME_TOO_LARGE` 可能送不到**:声明长度 >16MiB 的帧,当前实现先按长度判断并在读循环收尾时直接断连,客户端往往只看到连接关闭而非 `ERR` 帧(审计 M-4)。客户端应把"未收到 ERR 的连接关闭"也按帧超限/协议错误处理。
2. **`ERR_QUOTA_EXCEEDED` 一码两义**:帧层群成员超 50 也用它(§7 无"群满"专码);HTTP `/files` 则是用户云盘配额。客户端按所在通道解释。
3. **`ERR_HASH_MISMATCH` 帧层不会出现**:它是 `/files` 的 HTTP 码;帧层 `retryableFor` 未列入,因此若未来在帧层复用,默认 false。
4. **405 的码**:`/v1/*` 方法不符返回 405 + `ERR_METHOD_NOT_ALLOWED`(2026-10-29 起;此前误用 `ERR_BAD_REQUEST`,与 HTTP 语义混在一起)。`/files/*` 未知端点/方法仍回 400。
5. **`ERR_NOT_FOUND` / `ERR_CONFLICT` / `ERR_FILE_TOO_LARGE` 是扩展码**:不在 PROTOCOL §7 正表,分别用于"资源不存在(非凭证问题)""唯一键冲突""单文件/单分片超限"。客户端必须按未列码通则(`retryable=false`)兼容。
6. **`ERR_INTERNAL` 的 message 不保证脱敏**:多数路径已改为通用文案(`internalErrMessage`),但 `POST /v1/admin/users` 落库失败、`/files` 多处 `"…: "+err.Error()` 仍可能带驱动/路径细节。客户端只展示通用文案,原始 message 仅用于日志。
7. **`ERR_DIRECT_FAILED` 服务端不主动发**:直传失败由客户端探测并自动降级云端中继;该码只用于客户端本地可观测。

## 7. `ERR_CONV_NOT_FOUND` 与 `ERR_NOT_MEMBER` 的区分

这两个码在 2026-10-19 修复前同码(L-7:conv 不存在与非成员都回 `ERR_NOT_MEMBER`,`ERR_CONV_NOT_FOUND` 不可达)。现按"**会话是否存在**"与"**我是否是成员**"分离:

| 场景 | 码 | HTTP | 判定依据 | 客户端动作 |
|---|---|---|---|---|
| `conv_id` 在 `conversations` 中不存在/已删除 | `ERR_CONV_NOT_FOUND` | 404 | 先查会话存在性(`ConvType`/`PullMessages`/`InsertMessage` 命中"未找到") | 刷新会话列表;删除该会话的本地游标,不要反复 PULL |
| 会话存在,但请求者不在 `conversation_members` | `ERR_NOT_MEMBER` | 403 | 会话存在,`MemberRole(conv, uid)==""` | 刷新会话列表/申请入群;成员资格变化后重试 |
| 群管理操作的目标用户不是成员(`GRP_REMOVE`) | `ERR_NOT_MEMBER` | 403 | `RemoveMember` 未命中成员行 | 刷新成员列表;不要重试 |
| 撤回目标 `seq` 不存在 | `ERR_CONV_NOT_FOUND` | 404 | `RevokeTarget` 返回"目标行不存在" | 刷新消息;不重试 |
| 编辑目标 `seq` 不存在(历史) | — | — | 消息编辑已移除(2026-12-24);旧编辑帧按未知 kind 回 `ERR_BAD_FRAME` | 升级客户端删除编辑入口 |

语义要点:

- **先判存在、再判成员**:`grpPrecheck` 的顺序是 ① `ConvType`(不存在 → `ERR_CONV_NOT_FOUND`)② 类型必须 `grp`(p2p → `ERR_SCOPE_DENIED`)③ 成员角色(空 → `ERR_NOT_MEMBER`)④ owner 要求。
- **404 与 403 的信息差是有意的**:`ERR_CONV_NOT_FOUND` 只说明"该 conv_id 不存在",不泄露成员名单;`ERR_NOT_MEMBER` 说明"会话存在但你不在内"。两者都不返回成员/消息内容。
- **不要用 `ERR_NOT_MEMBER` 表示"会话不存在"**:客户端据此刷新会话列表,若服务端混用会导致无限重试一个已删除会话。
- 该区分已由 `internal/api/audit_fixes_h3_test.go` 覆盖:`GRP_LEAVE` 不存在会话 → `ERR_CONV_NOT_FOUND`;存在但非成员发 `MSG` → `ERR_NOT_MEMBER`。

## 8. 快速判定流程

```
收到错误
 ├─ 帧层 ERR?
 │   ├─ code in {RATE_LIMITED, NODE_OFFLINE, QUEUE_FULL, INTERNAL} → 按 retryable/after_ms 退避(INTERNAL ≤3)
 │   ├─ code = FILE_NOT_READY → 等 complete,重试一次
 │   ├─ code in {BAD_FRAME, FRAME_TOO_LARGE, VERSION_MISMATCH} → 断线/升级,不原地续用
 │   └─ 其它 → 按码表动作,默认不重试
 └─ HTTP 错误信封?
     ├─ 401 → 续期/重登;403 → 权限;404 → 刷新资源;409 → 状态/冲突
     ├─ 422 + bad_chunks → 只重传差异片后重试 complete
     ├─ 429 → 按 after_ms / Retry-After 退避
     ├─ 507 → 配额或磁盘,停止上传
     └─ 5xx → 仅当 error.retryable=true 才有限退避
```
