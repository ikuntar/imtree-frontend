# imtree 应用协议 v1(冻结版)

状态:**FROZEN v1.0**(2026-10-12)。本文档为协议唯一真相,实现必须与本文及 §8 测试向量逐条一致;改协议先改本文并升版本,禁止实现期私改。
依据:DESIGN.md(三平面/安全模型)、PARAMS.md(Q4-Q16 拍板值)。冲突时以 PARAMS.md 拍板值为准并回改本文勘误。

原则:文档先行,先于实现冻结;一个传输、一个解析器、一次鉴权;网关哑管道(只鉴权+限速+透传,禁止解析内层协议)。

版本化:
- 每个帧头携带 `ver`(**主**版本号,当前 =1;仅不兼容变更才 +1)。minor 无独立线上表达,经 AUTH.proto_version 单值协商,服务端按主版本分流;兼容窗口 = 本 minor 与下一 minor。**协商失败路径(勘误 2026-10-16)**:主版本不支持→直接关闭连接(不发 ERR——对端可能无法解析本端组帧);transport 首字节 ≠`0x49`→直接关闭连接(关闭即不支持,无错误码);其他协商失败→回 `ERR_VERSION_MISMATCH`(以对端可解析的版本组帧)。
- 未知**帧类型**→忽略并计数(向前兼容);未知**必填 JSON 字段**→拒帧回 ERR(向后兼容靠字段只增不删不改语义)。
- `svc_schema`(见 §6)独立于 proto_version,兼容窗单独协商。

## 1. 传输绑定

| 用途 | 绑定 |
|---|---|
| 消息/控制面 | WebSocket over TLS 1.3(浏览器/小客户端通吃);帧层如 §2 |
| 隧道复用 | hashicorp/yamux v0.1.2 over TLS 1.3;强制显式配置:KeepAliveInterval 15-30s、MaxStreamWindowSize 分级(交互 256KB-1MB/批量 ≤4MB)、每流读 deadline(规避 GO-2025-3408 挂读) |
| 服务流平面 | 复用同一 yamux 隧道:一条服务连接 = 一条 yamux 流;bulk 与交互分两条物理 TCP 缓解队头阻塞 |
| 传输抽象 | Transport 接口(StreamListener/StreamDialer)+ 首字节协商 transport ID(见 §2.1),预留 QUIC 位(quic-go 二期,需 Go≥1.24;UDP 被封 300ms 探测失败回退 TCP;UDP 服务转发将来走 RFC 9221 datagram) |
| HTTP/2 | 仅用于网页控制面/云盘数据面(initiate/分片 PUT/WebDAV),**不做隧道 mux**;其 JSON API 字段语义与本文帧载荷一致(同一 schema,两种壳) |

所有平面(消息/控制/服务流)复用同一协议栈、同一帧解析器,按帧类型区分——即"同一个应用协议"。
限流(参数级,见 PARAMS「传输治理」):消息/控制帧字节不限;DATA 流走三层令牌桶(L1 单 bulk 流 1MB/s、L2 单用户 bulk 聚合 2MB/s、L3 全节点总额=出口标称×80%),每用户 in-flight bulk ≤3。

## 2. 帧二进制布局

### 2.1 连接序与分帧

- 连接建立后首字节为 **transport ID 协商**:客户端先发 1 字节 `0x49`('I', imtree v1 over 本帧格式);服务端同回 `0x49`。其余取值预留给 QUIC/其他传输。WS 绑定下该字节是第一个 WS 二进制消息(客户端先发,服务端回,BIN 帧从此后连续)。
- 之后每条帧 = **4 字节长度前缀 + 帧头 + 载荷**:
  - 长度前缀:u32 **大端**(网络字节序),值 = 帧头+载荷总长,**不含前缀本身**。
  - 上限:单帧 ≤ 16 MiB(含头);超限即断流回 `ERR_FRAME_TOO_LARGE`(示意:帧头 8B,故 JSON ≤ 16MiB-8B)。
  - WS 绑定下同样适用(每 WS 二进制消息恰好一帧,长度前缀保留——保证解析器字节级同构,换传输零改动)。
- 帧头(8 字节,定长):

```
offset  size  field     说明
0       1     ver       主版本,当前 =0x01
1       1     type      帧类型(§2.2 枚举)
2       2     flags     位图;v1 全部保留=0x0000(预留:分片、压缩)
4       4     rid       请求关联 ID,u32 大端;客户端生成的帧随意取,
                        应答帧必须回填请求的 rid(应答匹配唯一依据)
```

- 帧边界由长度前缀唯一确定:解析器必须支持半包/粘包,不得依赖「一次读到即整帧」;`total < 8`(小于帧头)→ `ERR_BAD_FRAME` 断连。WS 消息边界与帧边界**不必**对齐,长度前缀是唯一权威。
- rid 生命周期:同一会话内 rid 在收到对应应答前必须唯一(禁止复用在途 rid);服务端**不得**用 rid 去重(幂等仅靠 client_msg_id);`rid=0` 保留给「无请求关联」的服务端主动帧(心跳/超时收尾/广播投递)。服务端内部流标签 prid 恒 ≠0,回绕按 2^32 后从 1 重开(实际不可达)。
- 帧层不提供重放/请求签名保护(明示声明):防重放由 §3(jti 黑名单/一次性核销/设备绑定)、§4.2(client_msg_id 幂等)、§4.3(seq 墓碑)分别承担;四层透传流自带端到端加密与防重放。
- 并发与背压(v1 现状声明):同一连接内帧按读取顺序串行分发;DATA 路径的限速等待会阻塞同连接后续帧(v1 已知队头阻塞;缓解=bulk 与交互分属不同连接/隧道,消息面本就不走隧道;二期 DATA 迁 yamux 数据流按流分离)。**帧共享不变量(强制)**:同一帧投递多条连接时实现不得原地改写帧头(须复制后改 RID),防跨连接串扰。
- 载荷二分(按帧类型定;勘误 2026-10-16,消除码段自相矛盾):
  - **JSON 帧**(0x01-0x3F,以及 0x90/0x91 SVC_* 与 0xF0/0xF1):载荷 = UTF-8 JSON object,无 BOM,不允许 NaN/Infinity;字段表见各类型小节。字段名 snake_case。
  - **二进制帧**(仅 0x80 DATA;0x81-0x8F 预留二进制):载荷 = 裸字节流,网关只转发、不解析(哑管道)。
- 时间戳一律:JSON 层用 RFC 3339 UTC 字符串;`seq` 类一律 u64。**例外(拍板 2026-10-16):`msg_ts`/`updated_at` 等数值型时间字段统一为 u64 UTC epoch 毫秒**(int,非字符串),与服务端实现一致。ID 类:conv_id/file_id/service_id/stream_id 为字符串(UUID 或雪花,≤64 字符),rid 是唯一例外(帧头内 u32)。

### 2.2 帧类型枚举

| type | 名称 | 方向 | 载荷 | 用途 |
|---|---|---|---|---|
| 0x01 | AUTH | C→S | JSON | 登录/委托凭证/节点证书校验(一次鉴权) |
| 0x02 | AUTH_OK | S→C | JSON | 鉴权成功,下发会话参数 |
| 0x03 | ERR | S↔C | JSON | 错误(§7 错误码表) |
| 0x10 | MSG | C↔S | JSON | 消息发送与投递(携带 conv_id, client_msg_id) |
| 0x11 | MSG_ACK | S→C | JSON | 发送确认,分配 seq |
| 0x12 | PULL | C→S | JSON | since_seq 补拉/历史分页 |
| 0x13 | PULL_RESP | S→C | JSON | 补拉区间列表(草案缺此应答帧,冻结版补齐,§4.4) |
| 0x20 | NOTE | C↔S | JSON | read/kp(recv 二期);S→C 方向为服务端转发其他成员 |
| 0x21 | GRP_ADD | C→S | JSON | 群加人(conv_id+members;群主或群管理员 owner|admin,≤50 人,2026-10-16 增/2026-12-26 放宽) |
| 0x22 | GRP_KICK | C→S | JSON | 群踢人(conv_id+user_id;owner 可踢 admin|member,admin 仅可踢 member) |
| 0x23 | GRP_LEAVE | C→S | JSON | 退出会话(conv_id;任何成员;p2p 拒) |
| 0x30 | STREAM_OPEN | C↔S | JSON | 打开服务流(stream_id + service_id) |
| 0x31 | CLOSE | C↔S | JSON | 关闭服务流(stream_id + 原因) |
| 0x32 | ACK | S→C | JSON | 对 PULL/NOTE/STREAM_OPEN/CLOSE/SVC_* 的通用确认(rid 回填) |
| 0x80 | DATA | C↔S | 二进制 | 服务流字节流(仅在对应 yamux 数据流上出现,§6) |
| 0x90 | SVC_REG | node→S | JSON | 节点服务注册 |
| 0x91 | SVC_LIST | S→C | JSON | 服务发现(§6.3 信封) |
| 0x92 | LAN_AUTH_REQ | node→S | JSON | 节点 LAN 转发入口请求云端核验一次性 ticket(§6.4) |
| 0x93 | LAN_AUTH_RESP | S→node | JSON | 云端对 LAN_AUTH_REQ 的核验应答(§6.4,rid 回填) |
| 0xF0 | PING | 双向 | JSON | 心跳(隧道与会话共用) |
| 0xF1 | PONG | 双向 | JSON | 心跳应答(回填 PING 的 rid) |

未列 type 值:接收方必须忽略(不报错、不断连),供后续帧占用低段 0x24-0x2F、0x94-0x9F、0xF2-0xFF(0x21-0x23 已用于 GRP_*,0x92/0x93 已用于 LAN relay,2026-12-24)。

未知值三档规则(勘误 2026-10-16,对齐实现现状):①未知**帧型**→忽略且不回、计数、不断连(上条);②未知 **enum 值**——MSG.kind 严格白名单,未知即 `ERR_BAD_FRAME` 断连;NOTE.type 未知值→忽略该帧并 ACK(不断连)。二者不一致为 v1 现状,v1.1 统一为「忽略该帧+回 ERR_UNSUPPORTED_VALUE,不断连」;③结构性非法(缺必填字段/类型不符)→拒帧回 ERR,MSG/REVOKE 类报文路径断连。

### 2.3 各帧字段表

方向约定:C=小客户端/网页(经 WS),S=云节点/网关,node=局域网资源节点。JSON 表中标 *(必填)*。"示意"列仅标注量级,实现期校准。

**AUTH**(C→S):
| 字段 | 类型 | 说明 |
|---|---|---|
| proto_version* | int | 主版本,=1 |
| method* | string | `password` \| `email_code` \| `access_token` \| `l1_token` \| `agent_token` \| `node_cert` |
| identifier | string | 可选;`method=password` 时优先于 `username`,兼容用户名 / `user_id` / 邮箱(含 `@` 按邮箱小写查,否则先查 `users.name` 未命中再查 `users.id`) |
| username | string | 旧字段,`method=password` 时与 `identifier` 二选一(兼容保留;`identifier` 优先) |
| password | string | 仅 password:走 TLS 信道,服务端校验后换 L2 |
| email | string | `method=email_code` 时必填;登录邮箱(服务端小写规范化) |
| code | string | `method=email_code` 时必填;6 位数字邮箱验证码 |
| token | string | access/L1/agent 凭证(JWT EdDSA 或 PASETO v4.public,§3) |
| device_id* | string | 设备标识(≤64 字符,禁止空白/控制字符);L1/agent 首用绑定时写入;**`method=node_cert` 固定为 `node:<证书CN>`** |
| proof | object | 首用绑定:临时公钥+签名自证(DPoP 式,§3.2) |
| client_caps | object | 可选能力声明(v1 保留空对象) |

> `email_code` 登录与 `identifier` / `email` / `code` 字段均为**只增**扩展(2026-12-19):不改既有字段语义与必填性,缺省时既有 method 行为逐字节不变,保持协议 v1 兼容。
>
> `node_cert` 节点鉴权(2026-12-24 落地,只增扩展):**仅节点口(:8445)mTLS 客户端证书校验通过的连接可用**,AUTH 只需 `proto_version` + `method="node_cert"` + `device_id="node:<证书CN>"`,禁用户/口令字段;服务端不调用口令鉴权面,会话主体=`node:<CN>`。无 mTLS 客户端证书 → `ERR_NOT_AUTHENTICATED`;`device_id` 与 `node:<CN>` 不符 → `ERR_SCOPE_DENIED`。节点注册的资源属主见 §6.1 `SVC_REG.owner`。

**AUTH_OK**(S→C):
| 字段 | 类型 | 说明 |
|---|---|---|
| session_id* | string | 会话标识,后续帧日志/审计关联用 |
| user_id* | string | 主体:`user:<id>` / `agent:<id>` / `node:<id>`(节点证书会话) |
| access_token | string | method=password 时下发(2h,§3.1)。**续期走 HTTP `POST /v1/token/refresh`**(API §1.21):既不要在已鉴权连接上重发 AUTH(回 `ERR_PROTOCOL_STATE`),也不要新开连接(同 device_id 会顶号) |
| refresh_token | string | 同上(7d 滑动,§3.1) |
| expires_at* | string | 本会话凭证到期时刻 |
| server_time* | int | unix ms,客户端时钟校准 |
| max_frame_bytes* | int | 本连接允许帧上限(示意 16777216) |
| heartbeat_interval* | int | PING 间隔秒(v1 服务端固定 **15**;示意值一律取 15) |

**ERR**(见 §7 全表;载荷统一):`{code*: string, message: string, rid_ref: int, retryable: bool, after_ms: int}`。

**MSG**(C→S 发送 / S→C 投递;同一帧型双向,字段子集不同):
| 字段 | 类型 | 说明 |
|---|---|---|
| conv_id* | string | 会话 |
| client_msg_id* | string | UUID;幂等键(§4.2) |
| kind* | string | text\|image\|file\|audio\|video\|revoke(§4.3;消息不可编辑,`edit` 已移除) |
| body | string | ≤4000 rune,超长拒收不拆分 |
| head | object | 预留键:attachments(≤8 项)、reply、mentions |
| ts_client | int | 客户端时间,仅参考,排序以服务端 seq 为准 |
| seq | u64 | 仅 S→C 投递时携带;客户端发送时必须省略 |
| sender_id | string | 仅 S→C 投递时携带。**形态=principal(`user:<id>`)**,见下方统一口径 |
| msg_ts | int | **仅 S→C**:服务端消息时间(epoch **毫秒**)。实时投递与 PULL_RESP 都带;客户端渲染时间线只能靠它(2026-10-29 补齐) |

**撤回状态约束(2026-10-29 白盒红队修复;2026-12-24 编辑移除)**:① 墓碑(`kind=revoke`)是**终态**,不可再修改;② `kind=revoke` 目标已撤回时幂等成功;③ **消息编辑已移除(2026-12-24 拍板)**:发送后的消息不可修改(正文/附件/head 均不可改),唯一原地变更是撤回;`kind=edit` 不在词表内,旧编辑帧按未知 kind 回 `ERR_BAD_FRAME` 并断连。

**`sender_id` 形态统一口径(第三批 #9,2026-10-23 成文)**:线协议一律用 principal —— **MSG 投递与 PULL_RESP 里的 `sender_id` 是 `user:<id>`**;数据库内部(`messages.sender_id`)、`POST /v1/convs` 的 `members`、`GET /v1/users?ids=` 与 `GET /v1/convs` 的成员数组是**裸 id**(`u-alice`,不带前缀)。客户端在两者之间做一次归一(前端已实现 `bareUserId()`)。之所以不在 v1 统一:principal 前缀是鉴权主体的通用形态(`sub`),改线协议要动全部帧与旧客户端;裸 id 是存储主键。此差异属**已知契约**,不是缺陷。

**MSG_ACK**(S→C):`{client_msg_id*: string, seq*: u64, conv_id*: string, status*: "ok"|"duplicate", msg_ts*: int}`(重复投递返回原 seq,status=duplicate;`msg_ts` = u64 UTC epoch **毫秒**,拍板 2026-10-16 统一毫秒)。

**PULL**(C→S):`{conv_id*: string, since_seq*: u64, limit: int(默认 200,上限 500)}`。PULL **不另回 ACK**,只回 PULL_RESP。
**PULL_RESP**(S→C):`{conv_id*: string, since_seq*: u64, messages*: [MSG 载荷数组,按 seq 升序], max_seq*: u64, has_more*: bool, last_read_seq: u64(当前用户在该会话的已读水位,§4.4;字段只增,旧客户端可忽略), members: [user_id](会话成员列表,字段只增;群组管理(0x21-0x23)后客户端以此刷新)}`。

**NOTE**(C→S;S→C 为转发):`{conv_id*: string, type*: "read"|"kp"|"typing"(后两二期), seq: u64, user_id: string(S→C 转发时必填)}`。

**GRP_ADD**(C→S,2026-10-16 增;2026-12-26 权限放宽):`{conv_id*: string, members*: [user_id](非空,总数≤50)}`;仅 conv **owner 或群管理员(admin)**;授权判定与写入在同一事务;成功回 ACK 并向其他在线成员投递 NOTE(type=kp)。
**GRP_KICK**(C→S;2026-12-26 层级化):`{conv_id*: string, user_id*: string}`;owner 可踢 admin/member,admin 仅可移除 member(不可踢 owner/其他 admin/自己);授权判定与写入在同一事务;同上。
**群角色与转让(HTTP 契约,详见 docs/API.md)**:群主经 `POST /v1/convs/{id}/members/{uid}/role` 授予/撤销 `admin`;经 `POST /v1/convs/{id}/transfer` 转让群主(目标须为成员且未停用)。`GET /v1/convs` 的 `members_roles` 下发各成员角色(只增字段)。群管理员权限:改名/加人/踢 member;不可解散/转让/改角色/踢 admin 或 owner。
**GRP_ADD 成功后的 NOTE**:服务端向会话其他在线成员投递 `NOTE(type=kp)` 触发成员刷新(该型已实现,不是二期预留;客户端遇未知 type 仍应"忽略并 ACK")。

**GRP_LEAVE**(C→S):`{conv_id*: string}`;任何成员;p2p 会话回 ERR_SCOPE_DENIED。
**群主不能直接退群**(2026-10-29;2026-12-26 更新):owner 退群会让群进入无主态(没人能加人/改名/解散),故回
`ERR_SCOPE_DENIED`;出路是解散群(HTTP `POST /v1/convs/{id}/dissolve`)或转让群主(HTTP `POST /v1/convs/{id}/transfer`)。
群主退群判定与删除成员行在同一事务内完成(并发转让后旧群主退群同样被拒)。

**STREAM_OPEN**(C→S):`{stream_id*: string, service_id*: string, proto_hint: "tcp"|"udp", window_bytes: int(示意 65536), lan_relay?: bool}`。缺省/`lan_relay=false` 与 v1 完全一致;应答为 ACK,随后字节走该流对应 yamux 数据流上的 DATA。`lan_relay=true` 且节点注册了 LAN 转发入口(非 UDP)时,云端完成同一授权后不回云端流,改回 ACK `detail={service_id, transport:"lan_relay", node_id, relay_addr, ticket, expires_at}`(ticket 一次性、TTL 15s),客户端按 §6.4 直连节点入口;无入口/UDP 时照旧回 `transport:"relay"` 并开云端流。

**DATA**(二进制,0x80):载荷 = 裸字节。规则:仅出现在已 ACK 的 STREAM_OPEN 所绑定的数据流上;网关原样透传,不缓存改写;分片由传输层(yamux 窗口)负责,帧级不分片。

**DATA 流归属(v1 实现约定,帧格式不变)**:DATA 帧头 RID 即流标签。客户端发 STREAM_OPEN 的 RID=r,该流客户端腿全部 DATA 帧头 RID=r;网关对提供方腿为每个提供方会话分配单调 prid,转发 STREAM_OPEN 与 DATA 时只改写帧头 RID(载荷不解析不改写),提供方→客户端按 (提供方会话, prid) 反查回写 r。CLOSE 仍以载荷 stream_id 定位。旧客户端(DATA 用随机 RID)回退「会话单活跃流」语义,故向后兼容。

**CLOSE**(C↔S):`{stream_id*: string, reason: string, error_code: string(可选,取 §7 码)}`。

**ACK**(S→C):`{rid_ref*: int, ok*: bool, detail: object(可空)}`——通用确认,PULL/NOTE/STREAM_OPEN/CLOSE/SVC_REG 均以此应答;失败一律转 ERR。STREAM_OPEN 的 detail 含 `service_id` 与 `transport`(`relay`|`lan_relay`);`lan_relay` 形态见上。

**LAN_AUTH_REQ**(node→S):`{ticket*: string}`——节点 LAN 转发入口收到客户端 ticket 后经已有节点隧道发给云端核验;仅节点证书会话可发。
**LAN_AUTH_RESP**(S→node):`{ok*: bool, service_id?: string, code?: string, message?: string}`——云端核验票据(一次性/未过期/绑定节点)并重新 `canConnect`/服务存活后应答;ok=true 时 `service_id` 为允许转发的目标,节点只可拨自己 Services 中该 id 的本地地址。

**SVC_REG**(node→S):`{node_id*: string, owner?: string, lan_relay?: string(host:port,节点 LAN 转发入口通告;只增), services*: [服务条目,字段同 SVC_LIST 的 services 项(§6.3),不含 node.online 实时位], shares?: [共享目录声明(只增字段)]}`。应答 ACK;注册冲突回 ERR_SVC_CONFLICT;属主解析失败回 ERR_SCOPE_DENIED(见 §6.1)。

**SVC_LIST**(S→C,可由 PULL 型控制帧或 HTTP 拉取;信封冻结):`{svc_schema*: int(=1), services*: [...]}`——完整字段见 §6.3。

**PING**(双向):`{nonce: string(可选)}`;**PONG**:`{nonce: string(回填)}`。存活语义唯一化(勘误 2026-10-16,三套合一):**服务端**每 `heartbeat_interval` 主动 PING(v1 示意 **15s**;客户端以 `AUTH_OK` 下发值为准,不要硬编码),客户端必须 PONG(客户端也可 PING,服务端必须 PONG);失联判定 = 连续 3 个周期无 PONG **且**无任何入站帧(`idle = 3 × heartbeat_interval`,以服务端计时);超时动作 = 先对该会话绑定的流逐个回 `CLOSE(ERR_STREAM_TIMEOUT)` 再断连接。PING/PONG 直接入队,不受 bulk 限速与背压影响。yamux 隧道的 KeepAlive/流 deadline 为传输层自保活,与本节语义互不替代。

**实现红线(2026-11-12)**:PING→PONG 不是可选项。节点隧道(`imtree-node`)与引擎(`pkg/imtreeclient`)
两端都曾把 PING 落进「未知帧型忽略」分支,结果服务端在 3×heartbeat_interval(45s)后按失联拆会话——
症状是隧道/引擎会话每 45 秒断一次,错误显示为 `ERR_BAD_FRAME … 长度前缀截断(i/o deadline reached)`。
任何新增的会话实现都必须应答 PING;回归测试:`internal/noded/heartbeat_test.go`、
`pkg/imtreeclient/heartbeat_test.go`。

## 3. 会话与鉴权(一次鉴权,全连接复用)

三层凭证体系(依据 PARAMS「凭证与 PKI」):

### 3.1 L2 长会话凭证(人用)
- 登录:`AUTH(method=password)` → 校验 users.pass_hash → `AUTH_OK` 下发 **access 2h + refresh 7d 滑动续期**(每次使用续期,累计 30 天强制重登)。
- **密码登录标识路由(2026-12-19)**:取 `identifier`(缺省回落旧字段 `username`);值含 `@` → 去首尾空白并转小写后查 `users.email`(小写规范,部分唯一索引 `ux_users_email`);不含 `@` → 先查 `users.name`,未命中再查 `users.id`。`users.name` 唯一且禁止 `@`,并禁止 32 位十六进制(大小写均拒,保留给用户 ID),避免与邮箱/用户 ID 混淆。
- **邮箱验证码登录(2026-12-19)**:`AUTH(method=email_code, email=..., code=..., device_id=...)`。服务端小写规范化 `email`,校验 `email_codes` 中 `purpose="login"` 的未过期、未消费、未超 `max_attempts` 记录;6 位数字 `code` 错误计入 attempts,失败/过期/已消费统一回 `ERR_NOT_AUTHENTICATED`(不泄露账号是否存在);成功后 `consumed_at` **一次性消费**(单事务防并发双花),复用本节 L2 签发(access 2h + refresh 7d)与 §3.4 设备登记(devices + 同 device_id 顶号语义)。
- 续期:`AUTH(method=access_token, token=refresh_token)`;refresh **轮换即旧失效**——每个 refresh 只能用一次,换新后旧值作废。
- **重用检测(泄露信号)**:服务端检测到已作废的旧 refresh 被再次提交 → 吊销该用户**全部会话**(access/refresh 全失效 + jti 进黑名单 + devices.token_hash 删除),回 `ERR_TOKEN_REVOKED`,客户端必须引导重新登录,禁止自动重试。
- 改密/登出/管理员吊销:同路径失效(jti 黑名单 + token_hash 删除)。
- token 格式:JWT(钉死 EdDSA,alg 非 ES256/EdDSA 一律拒)或 PASETO v4.public;签名密钥 Ed25519,轮换=双密钥重叠(签发用新、验签接受新旧至旧过期)。

### 3.2 委托凭证(小客户端/agent;草案的"委托凭证"即此)
- **L1 一次性核销码**:网页签发,Crockford base32 ≈130bit,只存 code_hash,时效 15min~2h;核销单事务防并发双花(affected=0 即失败)。
- **两段式绑定**:客户端 `AUTH(method=l1_token, token=L1 码, device_id, proof={pubkey, sig})` → 首用时绑定该设备临时公钥(cnf+proof,DPoP 式)→ 此后凭证只认该设备(第二台设备必须拒,泄露止血)→ 换发 **L2 凭证**(同 §3.1 的 access/refresh 语义)。
- agent = L2 凭证的 principal 类型,不新建体系:`signed(user, agent_id, scope, exp, jti, cnf)`;每 agent 独立注册/撤销;**agent TTL≤1h**;scope 词表白名单校验(拒未知):`svc:connect`、`msg:send`、`file:read`、`file:write`、`dav:mount`;禁 admin:*;轮换=重走"一次性核销码→首用绑 agent 密钥";限速按 agent_id 独立计。
- L1 过期后握手必须拒(`ERR_TOKEN_EXPIRED`);AUTH 前的任何帧一律拒(`ERR_NOT_AUTHENTICATED`)。

### 3.3 节点证书与 PKI
- 节点接入:`AUTH(method=node_cert, device_id="node:<证书CN>")`——出站长连接,持云端签发的节点证书;节点口(:8445)握手 `RequireAndVerifyClientCert` 校验证书链(客户端 pin 根 SPKI);通过后节点隧道(yamux)建立,心跳保活,断线自动重连。节点会话主体=`node:<node_id>`,**不建立/不依赖节点用户账号或口令**;`SVC_REG.owner` 另行声明资源属主真实账号(§6.1)。
- 根 CA:Ed25519、10 年、离线保存;**客户端 pin 根 CA 的 SPKI SHA-256(非叶证书)**,叶证书自由轮换。
- 叶证书(服务器/节点):Ed25519、397 天,到期前 30 天自动换发;admin 离线节点吊销=主动不续签(不做 CRL 分发)。**应用自助节点(2026-12-24)**:登录用户经 `POST /v1/nodes/enroll` 提交本机生成 Ed25519 私钥对应的 CSR(私钥不出 App;Android 10 Keystore 无原生 Ed25519,由 App 用 DPAPI/Keystore AES 信封加密保存),服务端统一分配 `app-<16位小写hex>` 节点 ID(≤59 字节,禁抢内置/静态节点),签 ClientAuth-only 叶并落 `nodes`(`enrollment_source='self'`, `enrolled_by`, `owner_id`, 小写 hex `cert_serial`);可选 `lan_csr_pem` 另签 ServerAuth-only 叶(DNS SAN=node_id)。续期替换 `cert_serial` 后旧证立即失效;`DELETE /v1/nodes/{id}` 只软吊销(`revoked_at`)并同事务清理服务/共享/授权,不物理删行;`AUTH(method=node_cert)` 对自助节点强校验 `revoked_at IS NULL`、`cert_serial` 等于当前叶序列号、属主未停用,且节点口 :8445 只接受 `node_cert` 认证;旧静态/内置节点不受序列号白名单影响。
- 假节点注册为明示攻击面:节点注册必证书+必审计(审计分级见 PARAMS Q9);`node:` 主体与 `user:`/`agent:` 分离,资源归属由真实账号 `owner` 决定。

### 3.4 会话生命周期
- 一连接一会话:AUTH 成功后连接进入 authenticated 态;会话断线重连必须重新 AUTH(凭证有效则免密)。
- 同一 device_id 重复 AUTH:顶号——旧会话收到 `ERR_SESSION_SUPERSEDED` 后被服务端关闭。**顶号仅限同一 device_id;不同 device_id 各持一条活跃连接并同时收投递(DESIGN §3「含发送者自己的其他设备」),多设备读同步各凭 §4.4 的自维护 since_seq**。
- 空闲超时:语义并入 §2.3 PING/PONG 唯一公式(3×heartbeat_interval 无入站+无 PONG → 先 CLOSE(ERR_STREAM_TIMEOUT) 后拆连接),本行不再单独定义。
- 连接断开即该会话的**所有流绑定与服务注册立即失效**:服务端必须释放绑定/注册并向对端补发 `CLOSE(ERR_NODE_OFFLINE/ERR_STREAM_TIMEOUT)`;`node.online` 由隧道存活驱动,离线节点不得 ACK 新流(实现缺口跟踪:节点掉线回 CLOSE 在 TASKS 阶段5)。

### 3.5 账号自助与数据面 HTTP(2026-10-16 增,前端契约)

- `GET /v1/devices`:Bearer L2(用户自助,非 admin)→ 列本人 devices(id/last_seen/ua)。
- `DELETE /v1/devices/<id>`:吊销该设备(issued_tokens 置 revoked=jti 黑名单+清 token_hash);**拒绝吊销当前会话设备**(回 400)。
- `GET /v1/auth/capabilities`:无需登录 → 返回 `{email_code_enabled,email_login_enabled}`(bool)。`email_code_enabled`=已配置可用邮件通道(`mail.provider` 非空);`email_login_enabled`=`email_code_enabled && login_code_enabled`,为 false 时前端隐藏/置灰邮箱验证码登录入口并改用密码登录;`email_code_enabled=false` 时隐藏/置灰邮箱验证码入口,不发起验证码请求(否则回 503 `ERR_MAIL_UNAVAILABLE`)。
- `POST /v1/auth/email-code`:无需登录 → 发送 6 位邮箱验证码。body `{email,purpose,invite_code?}`;`email` 必填(去首尾空白转小写),`purpose` **必填**且仅 `"login"`|`"register"`(缺失/非法→400);`register` **必带 `invite_code`**(缺失/空/无效→400),邮箱已被占用→409 `ERR_CONFLICT`。`login` 防枚举统一回 `200 {status:"sent",cooldown_secs:60}`(邮箱未注册/未绑定/停用及同邮箱冷却期同样 200 静默不重发);验证码 TTL 10m、冷却 60s、错误上限 5 次;邮件通道未配置/发信失败/登录验证码已关闭/达全局日硬顶或软阈值→503 `ERR_MAIL_UNAVAILABLE`;单邮箱日限、单邀请码上限或限速→429 `ERR_RATE_LIMITED`(限速见 PARAMS:`KindEmailCode` 5/小时/邮箱 + 60s 冷却、`KindEmailCodeIP` 15/小时/IP;错误口径同 docs/API.md §1.38)。
- `POST /v1/account/email-code`:需 Bearer L2 → 给当前用户发自助验证码。body `{purpose,new_email?}`;`purpose` ∈ `change_password`|`change_email_old`|`bind_email`|`change_email_new`。`change_password`/`change_email_old` **不接受客户端传邮箱**(服务端取当前绑定邮箱,未绑定→400);`bind_email`/`change_email_new` 必传 `new_email`(小写规范化,已被占用→409 `ERR_CONFLICT`)。响应 `200 {status:"sent",cooldown_secs:60}`。
- `POST /v1/password`:Bearer L2;`{old_password,new_password}` 或 `{email_code,new_password}` **互斥二选一**(`email_code` 为当前绑定邮箱 `purpose="change_password"` 验证码)→ 验旧口令/验码后改新;`email_code` 路径未绑定邮箱→400 `ERR_BAD_REQUEST`,验证码无效/过期/已消费/超尝试次数或当前口令错误→401 `ERR_NOT_AUTHENTICATED`;**成功后除当前设备外全端下线**(拍板)。
- `POST /v1/email`:Bearer L2;首次绑定 `{new_email,new_email_code,password}`(当前口令 + `purpose="bind_email"` 新邮箱验证码,提供 `old_email_code`→400);换绑 `{new_email,new_email_code,password? | old_email_code?}`(当前口令或原邮箱 `purpose="change_email_old"` 验证码互斥二选一 + 必验 `purpose="change_email_new"` 新邮箱验证码);成功后更新 `users.email` 并作废该用户未用验证码;首次绑定(`status:"bound"`)**不踢**其他设备(`revoked_others:false`),换绑(`status:"changed"`)**除当前设备外全端下线**(吊销其余设备凭证并清 token_hash);响应 `{user_id,email,status:"bound"|"changed",revoked_others:bool}`。重邮箱 → 409 `ERR_CONFLICT`;当前口令错误或验证码无效/过期/已消费/超尝试次数 → 401 `ERR_NOT_AUTHENTICATED`。
- `POST /v1/invites/redeem`:{invite_code,username,password,email?,email_code?}→ 无需登录(邀请码即凭证);`username` 禁 `@` 且禁 32 位十六进制(大小写均拒,保留给用户 ID;违规→400);`email` 与 `email_code` 选填但须成对提交(只给其一→400),填了必验 `purpose="register"` 验证码;核销失败(不存在/过期/用完/已用)统一 400,最小信息泄露;重邮箱 → 409 `ERR_CONFLICT`。
- agent 登录:AUTH method=`agent`(agent_token 承载于 AuthPayload.token);签发/校验=Q11 词表 scope,禁 admin:*;principal `agent:<id>`。
- grants 共享授权(拍板1「非属主需显式授权」的写路径,2026-10-17 增):`POST /v1/grants` {resource:"svc:<id>",principal,perm:"svc:connect",exp_seconds≤7200} **仅资源属主**(服务注册表 Entry.Owner 校验);`GET /v1/grants` 列本人持有;`DELETE /v1/grants/<id>` 仅签发者(SQL 条件下沉);STREAM_OPEN 判定=属主 OR grants 命中(未撤销未过期);授权拒绝与服务不存在同码(ERR_SVC_NOT_FOUND,不泄露存在性)。
- **服务分享到会话(2026-10-17 用户拍板:互信由用户控制)**:principal 支持 `conv:<conv_id>` 形态=该会话全体成员可用,成员资格使用时动态判定(入群生效/退群失效),授权持久直到撤销(默认 10 年,不套个人授权 2h 上限);签发者须为资源属主且是该会话成员。产品入口=客户端「把服务转发到群」动作。
- `GET /files/<id>/thumb?size=256|1024`:缩略图两档(Q12;仅 image/jpeg|png|gif,其余 thumb_status=none);鉴权同 download;ETag=内容 sha256 前缀。
- 云盘下载鉴权(§5.4 落地):属主永远可下;文件已挂接消息(linked)时**该会话成员**也可下;未挂接仅属主;非授权一律 404。

## 4. 消息语义(写死,不给实现留二义;依据 PARAMS Q12)

### 4.1 seq:唯一排序真相
- `seq` 为**会话内事务递增** u64(在 messages INSERT 的同一 SQLite 事务内分配,单写连接串行化保证无竞态),PK(conv_id, seq);是消息排序、补拉、游标、未读的四路共用唯一真相。
- 时间戳仅展示,以服务器为准(ts_client 不参与任何判定);两条消息的先后**只比 seq**。
- seq 从 1 起连续分配,**不允许跳号**:分配失败(事务回滚)不消耗号;因此"seq 不连续 = 丢消息",客户端据此报空洞(§4.4)。

### 4.2 client_msg_id:幂等
- 客户端生成 UUID,会话内唯一索引;幂等窗口 **30 天**(对齐 hold/outbox 续命期)。
- 重复发送同 client_msg_id:服务端**不新增行**,返回原 MSG_ACK(同 seq,status=duplicate);窗口外的重复按新消息处理(v1 接受窗口边界,客户端 outbox 必须在窗口内补发完毕)。
- 发送失败(网络断开/无 MSG_ACK):客户端 outbox 原样重发同一 client_msg_id——这是唯一合法重试路径。

### 4.3 撤回(消息不可编辑;单真相系统,原地墓碑)
- **消息不可编辑(2026-12-24 拍板)**:发送后的消息正文/附件/head 不可修改,只能撤回;`kind=edit` 已从 MSG kind 词表移除(未知 kind → `ERR_BAD_FRAME`)。数据库 `messages.edited_at`/`edit_count` 列与 `kind CHECK` 中的 `'edit'` 仅为历史兼容保留(新行恒 NULL/0)。
- **授权与时限(2026-10-21 拍板,G-14)**:撤回 = **作者本人**或**管理员**;作者撤回窗口 **120 秒**(以服务端收到撤回帧的时刻为准,超窗拒绝);管理员撤他人消息**不受时间窗限制**(治理动作,需落审计)。
- **撤回 = 原地 kind=revoke + 清空 body/attachments + 墓碑行**;**保留 seq,禁止物理删行**——否则补拉空洞检测/游标全崩(Q12 裁决)。撤回触发帧:v1 冻结为 `MSG(kind=revoke, client_msg_id=新 UUID, head.reply=原 seq)`,服务端据此把原行改写为墓碑并回 MSG_ACK;墓碑本身**不占新 seq**(改写原行),故撤回不产生序号消耗。
- 墓碑在 PULL 结果中以 `{"kind":"revoke","seq":N,"tombstone":true}` 出现——客户端游标正常推进过它,不计为空洞;本地全文索引剔除墓碑(PARAMS Q16)。
- head 键预留:attachments(`[{file_id,kind,name,mime,size,w?,h?,dur?,thumb_*?}]` ≤8 项)、reply、mentions;整条消息落库 ≤64KB,body ≤4000 rune,超限拒收(`ERR_MSG_TOO_LARGE`,不拆分)。

### 4.4 补拉与游标
- `PULL(conv_id, since_seq, limit)` → `PULL_RESP`:返回 `since_seq < seq ≤ since_seq+limit` 的升序区间(含墓碑),`has_more` + `max_seq`(会话当前最大 seq)。
- **恰好性**:断线期间产生 N 条(seq s+1..s+N),以 since_seq=s 补拉必须恰得 N 条(分批时合计 N 条)、顺序一致、无增无漏。
- 空洞检测:客户端拉回序列中发现 `seq[i+1] > seq[i]+1` → 再次 PULL(since_seq=seq[i]);二次仍空洞 → 报 `ERR_SEQ_GAP` 并保留游标不跳过(禁止吞洞前进)。
- 多设备:读游标 `last_read_seq` **按用户存**(conversation_members);设备级增量同步各自维护 since_seq,互不干扰;NOTE(read) 推进用户级游标。
- **未读口径(勘误 G-13;2026-10-29 补注)**:未读 = `max_seq − last_read_seq`(墓碑仍占用原 seq,所以公式会把墓碑计入;客户端已持有墓碑行时可自行扣除,服务端不另设口径),**客户端本地计算**(不另设未读接口);墓碑(`kind=revoke`)不占 seq、不计入未读。
- 同步两档(参数见 PARAMS Q16):快速档=last_read_seq 前 200 条;后台全量档分批 500 条、sync_state 断点续拉;协议层对两档透明(都是 PULL)。

### 4.5 投递
- MSG_ACK 之后,服务端向会话各在线成员连接投递 MSG(含 seq/sender_id);离线成员不落推送(非目标:后台推送),重连后靠 PULL 兜底。
- NOTE 转发:S→C 把其他成员的 read/kp 以 NOTE 帧转发,尽力而为、不持久化(recv 回执二期)。

## 5. 文件与云盘分片(依据 PARAMS Q13;数据面走 HTTP/2,控制面帧复用 §2)

### 5.1 分片上传状态机
`files.status`: **uploading → ready → linked**,旁路终态 **deleted**(先 tombstone 30 天再物理删)。

```
initiate ──▶ uploading ──(complete+sha256 校验通过)──▶ ready ──(引用它的消息 INSERT)──▶ linked
    │            │                                        │
    │            └──(initiated_at 超 24h,GC)──▶ deleted  ├──(引用 0 且超 48h,GC)──▶ deleted
    └──(磁盘水位预检不足)──▶ 507 / ERR_STORAGE_FULL,不落 uploading
```

- **initiate**(HTTP `POST /files` 或等价 JSON):`{name*, size*, sha256*, chunk_size(默认 8MiB), expect_message: bool}`→ `{file_id*, upload_url, chunks: [idx...] 已存在分片(续传时下发)}`。单文件默认上限 100MB、每用户配额(默认 2G/人)、云盘总量 ≤12G。
- **分片 PUT**:每片带 idx+内容,8MiB/片,每上传并发 2-4 片;服务端按 file_chunks(file_id,idx,size,hash) 记录,支持断点续传(重传同 idx 覆盖)。
- **complete**:提交全片 sha256;校验通过 → status=ready;失败回 `ERR_HASH_MISMATCH`(客户端只重传差异分片,v1 冻结:complete 响应附 `{bad_chunks:[idx]}`)。
- **ready → linked 置位与 messages INSERT 同一 SQLite 事务**(单库红利):MSG 帧 attachments 引用 ready 文件,落库事务内翻 linked;引用非 ready/非本人可见文件 → `ERR_FILE_NOT_READY`。

### 5.2 hold 与 GC
- outbox 续命:`POST /files/{id}/hold`,或 initiate 带 `expect_message=true`(等效自动 hold);**hold=30 天**(对齐幂等窗),到期自动回 ready;用户可主动 release。
- GC 判据(v1 冻结,与 PARAMS 逐字一致):`(ready ∧ 引用 0 ∧ completed_at 超 48h) ∨ (uploading ∧ initiated_at 超 24h)`;分片(session)先删,主对象后删;**hold 中的文件免疫 GC**。
- 补发遇"文件已回收":complete/引用时 file_id 已 deleted → `ERR_FILE_RECYCLED` → 客户端**引导用户重传,禁止死循环自动重试**(标记 outbox 条目失败态,需人工触发)。
- 紧急回收(96% 水位):未挂接 GC 提前 + 缓存清空 + 云盘只读横幅(参数见 PARAMS Q14)。

### 5.3 共享目录(流经平面,协议只宣告子集)
- WebDAV over HTTPS,独立 HTTP 入口,鉴权用同一 grant 体系;挂载发现经 SVC_LIST(§6)。
- 协议能力只宣告 **DAV Class 1 + Range GET + If-Match/ETag**;不实现锁(并发写 last-writer-wins)。大文件分流(v1.0 勘误):50MB~4GB 走 §5.1 分片协议而非挂载(绕开 WebClient 50MB 限/4GB 顶);**>4GB 仅共享目录流式读,云盘硬顶 4GB**。
- 读=穿透宿主(可临时缓存、不承诺一致性);写=直落宿主(临时文件+原子替换)。

### 5.4 下载鉴权
- grant(资源、权限、时效)+ 会话成员判定;跨局域网取文件=流式不落盘转发(网关不建 temp 缓冲),显式落盘仅 3 触发:用户选"经云盘发送"、>4GB 引导、接收方"保存副本"(PARAMS Q4)。

## 6. 服务转发(依据 PARAMS Q11;网关哑管道)

### 6.1 服务模型
- 服务 = services 表一条记录:(node, proto, local_addr, bind_conv);ACL 随会话(grants 验签放行)。
- 节点侧:`SVC_REG` 上报本节点全部服务条目;变更(增/删/改)重发全量或增量(v1 冻结:全量覆盖,node 每次注册带完整 services 数组,幂等)。
- 节点断线:其服务在 SVC_LIST 中标 `node.online=false`(保留条目,发现不消失);节点证书到期不续签=永久吊销。

> **v1.1 可选字段 `bind_conv`(只增,向后兼容)**:`SVC_REG.services[]` 条目可带 `bind_conv`(会话 id),把该服务的 ACL 绑到一个会话。空/缺省 = 不绑会话,行为与 v1 **完全一致**;非空且调用者是该会话成员 → 允许连接,这是与「属主」「有效 `svc:connect` 授权」并列的**第三条放行规则**(G-5 的 `conv_share` 来源)。服务端落库前用**会话表**校验该 id 存在:不存在则忽略该绑定并记日志,**不因此拒绝注册**(注册可用性优先);成员资格**每次连接时动态判定**,退群立即失效(存量连接不断,§6.2 ACL 变更语义)。`svc_schema` 不变(=1),旧节点不发该字段、旧客户端忽略未知字段即可。节点侧配置:`node_service_binds`(`{"node:webdav":"c-xxxx"}`),或环境变量 `IMTREE_SVC_BINDS` 的同形 JSON。

> **v1.1 可选字段 `owner`(只增,2026-12-24):资源跟随真实账号,不跟随节点账号**。`SVC_REG.owner`=资源属主真实账号(user id 或用户名,也接受 `user:<id>`);服务端解析为**存活的非停用用户**后,把 `services.registered_by` / `shares.owner_id` / `nodes.owner_id` 以及内存注册表 `Entry.Owner` 全部落该属主(`user:<uid>`)。`node_cert` 会话节点**必填**(缺失/不存在/停用→`ERR_SCOPE_DENIED`);旧 `password` 节点会话可省略并回退会话用户为属主(兼容历史节点)。`owner` 仅决定资源归属,不改变节点证书身份校验(`CN` 仍须等于 `node_id`)。**边界**:节点证书证明“哪台机器在注册”,`owner` 是节点声明而非云端绑定(不覆盖他人既有资源:服务 id 属主冲突仍由持久化归属校验拦下)。**2026-12-24 自助节点收口**:应用自助节点(`enrollment_source='self'`)由服务端在 enroll 时绑定 `enrolled_by/owner_id`,续期替代序列号;此类节点 `SVC_REG.owner` 解析结果必须等于绑定账号且 `revoked_at IS NULL`、证书序列号是当前值,否则 `ERR_SCOPE_DENIED`+审计;旧管理员签发的静态/内置节点仍走本段显式 owner 声明语义(按信任管理员控制证书)。
>
> **`SVC_REG.shares`(只增)**:节点声明的共享目录元数据 `[{name, path?, bind_conv?}]`,落 `shares` 行并归上述 `owner`。`svc_schema` 不变(=1)。
>
> **`SVC_REG.lan_relay`(只增,2026-12-24)**:节点启用了 LAN 转发入口时通告其 host:port(opt-in,默认空=无入口)。云端将其写入内存注册表该节点所有服务条目的 `node.relay`(SVC_LIST 随条目下发;持久化表不新增列)。旧节点不发=行为不变。

### 6.2 流路径
1. 客户端 `STREAM_OPEN(stream_id, service_id)` → 网关验 grant/scope(`svc:connect`)+会话 ACL;
2. 通过 → 回 `ACK(rid_ref)`;网关经该节点的 yamux 隧道开出数据流,把 stream_id 绑定到该隧道流;
3. 此后双向 DATA 帧(裸字节)在数据流上透传——**网关只转发字节,禁止解析内层协议**;
4. 任一端 `CLOSE(stream_id)` → 网关拆两端流;隧道断 → 网关向客户端回 `CLOSE(stream_id, error_code=ERR_NODE_OFFLINE)`。
- 同网直连优化:客户端与资源同网段时网关在 ACK/STREAM_OPEN 响应下发 `direct_hint`(三段式判定:候选提示→实测探测→失败即走云端,**云端转发永久可用**;直传用节点通告的 LAN 私网地址,防 hairpin NAT)。
- UDP 服务:proto=udp 走 4-tuple 伪连接表、30s 空闲回收、单包 ≤65535B、背压满丢、回程源校验(RFC 9298)、禁转发 localhost/link-local/多播/广播/自身;二期 datagram 化(RFC 9221)。
- ACL 变更语义:存量连接不断,新连接按新规则(冻结,不给实现留二义)。

### 6.3 SVC_LIST JSON 信封(v1 冻结,svc_schema=1)
```json
{
  "svc_schema": 1,
  "services": [
    {
      "id": "稳定 ID(创建后永不改,name 可弃)",
      "name": "展示名,可随时改,机器不得依赖",
      "node": { "id": "...", "online": true, "lan": ["192.168.1.0/24"] },
      "proto": "tcp|udp|http",
      "http_hints": { "path_prefix": "/...", "auth": "passthrough" },
      "required_scope": "svc:connect",
      "access": "conv|public_invited",
      "direct_hint": "lan|relay",
      "limits": { "rps": 0, "conns": 0 },
      "desc": "人类描述,永不参与鉴权",
      "bind_conv": "v1.1 可选:绑定会话 id(空/缺省=不绑会话)"
    }
  ]
}
```
原则(逐条冻结):id 稳定 name 可弃;机器执行字段全在 spec 区且**缺省=最安全**(缺 limits=按全局默认、缺 direct_hint=relay、未知 proto=不可用);desc 等描述字段永不参与鉴权;经现有会话帧拉取,带 **svc_schema 兼容窗**:客户端必须忽略未知字段、对未知 enum 值取最安全缺省;schema 不兼容变更才升 svc_schema 号。well-known HTTP 发现二期且必带鉴权。

> **v1.1 可选字段说明**:`bind_conv` 是**只增字段**,不升 `svc_schema`。语义与 §6.1 同:空/缺省 = 不绑会话(信封字节与 v1 一致);非空 = 仅该会话成员可连接。客户端可原样透传用于「按群分享」展示,但**机器不得据此自行放行**——授权裁决在网关(`STREAM_OPEN`),SVC_LIST 只回调用者已可连接的服务。
> **`node.relay`(只增,2026-12-24)**:节点注册了 LAN 转发入口时,SVC_LIST 条目的 `node` 对象可带 `relay`(host:port,来自 `SVC_REG.lan_relay`);为空/缺省=节点无入口。它只是发现/提示字段,放行仍以 `STREAM_OPEN(lan_relay=true)` 的云端票据为准。

### 6.4 LAN 节点转发(opt-in,不替代云端 relay)
节点可另开 LAN 转发入口(默认关闭;显式 `lan_relay` 配置,独立 TLS 1.3 监听,ServerAuth-only 证书 CN 与 DNS SAN 均为 `node_id`),本地服务仍可只绑回环地址。流程:
1. 客户端 `STREAM_OPEN(lan_relay=true)` → 云端鉴权通过且有节点入口 → ACK `lan_relay` + 一次性 ticket(绑定 uid/设备/节点/服务,TTL 15s,内存表,不落库) + `relay_addr`;云端不占云端流槽、不发 STREAM_OPEN 给节点。
2. 客户端以根 CA 校验节点证书(ServerName=`node_id`)建立 TLS 1.3,发送一行 JSON `{"v":1,"ticket":"..."}\n`;节点经已有节点证书隧道发 `LAN_AUTH_REQ(ticket)` 给云端。
3. 云端原子消费 ticket(错节点不得消耗他人票据),重新检查服务归属/存活/`canConnect` 后回 `LAN_AUTH_RESP(ok,service_id)`;节点只允许 `Services[service_id]` 的本地 TCP(非 UDP)地址,拨通后回一行 `{"ok":true}\n`,随后双向透传原始 TCP 字节。
4. 任一 LAN 连接/TLS/握手/云端拒绝失败且客户端尚未转发业务字节 → 客户端回退普通 `STREAM_OPEN` 走云端 relay(永久兜底);已开始的流转发中断只关连接,不做中途迁移。
5. 边界:ticket 不落日志/审计详情,为 TLS 信道内一次性 bearer(当前不绑定客户端临时密钥;防重放靠一次性+15s TTL);LAN 数据不享云端逐字节限速/实时审计,节点按本地并发上限执行,云端在 LAN_AUTH_REQ 核验时留开流审计(不报字节用量);云端不可达时无法核验新 LAN 连接,已有连接按 ACL 变更语义保留;UDP 与 `/proxy/` 不走本模式。旧 `svc_lan_map` 服务直连是另一 opt-in 模式,两者语义不复用。

## 7. 错误码表(统一 `ERR_*` 命名)

约定:控制面错误以 **ERR 帧**表达(载荷见 §2.3);HTTP 数据面(云盘/WebDAV/控制页)以 HTTP 状态码 + 同结构 JSON body 表达,映射列给出对应关系。两列语义(勘误 2026-10-16,与实现 errors.go `retryableFor` 一一对齐):「**retryable(默认)**」=该码的天然可重试性(码表列);ERR 载荷的 `retryable` 字段=服务端对**本次应答**的判定,默认取码表值。「**断连**」=触发后服务端断开本连接(帧边界失同步或状态机不允许续用)。`retryable=true` 的码客户端可退避自动重试;**未列 retryable 的码一律默认 false(自动重试=禁止)**。

| 码 | HTTP 映射 | 触发条件 | 客户端处理 |
|---|---|---|---|
| ERR_NOT_AUTHENTICATED | 401 | 未 AUTH 或凭证过期后发任何帧 | 重新 AUTH(凭证仍有效则免密重连) |
| ERR_TOKEN_EXPIRED | 401 | access/L1/agent 凭证 exp 已过 | L2 用 refresh 续期;L1/agent 过期→回网页重新核销,**不得重试旧码** |
| ERR_TOKEN_REVOKED | 401 | jti 黑名单命中,或**旧 refresh 重用**(§3.1 泄露信号) | 清除本地凭证,强制引导重新登录;**禁止任何自动重试** |
| ERR_DEVICE_MISMATCH | 403 | 绑定凭证在第二台设备提交(cnf 公钥不符) | 提示"凭证已绑定其他设备",回网页重签;**禁止重试** |
| ERR_SCOPE_DENIED | 403 | 请求动作不在 scope 白名单/词表未知 | 提示权限不足;不重试 |
| ERR_BAD_REQUEST | 400 | 群管理/业务参数或前置条件不合法(GRP_ADD 成员不存在/id 非法等) | 修正请求;不重试 |
| ERR_CONV_FROZEN | 403 | 会话被管理员冻结(只读);新消息/群成员变更/**改名**(HTTP 同名端点)被拒 | 提示「已冻结」;**撤回仍允许**(消息不可编辑) |
| ERR_ACCOUNT_DISABLED | 403 | 账号被管理员停用(登录/续期拒;在线连接被踢时也用它) | 提示「账号已停用」;**不重连、不重试**(凭证已吊销) |
| ERR_SESSION_SUPERSEDED | 409 | 同 device_id 顶号 | 关闭旧会话;新会话接管,不自动回抢 |
| **ERR_PROTOCOL_STATE** | 409 | 状态机冲突(如已认证连接重复 AUTH) | 状态错误,不可重试;调用方纠正协议用法(与 ERR_INTERNAL 区分,勘误 2026-10-16 拆码) |
| ERR_VERSION_MISMATCH | 426 | proto_version 超出兼容窗 | 提示升级客户端;不重连 |
| ERR_FRAME_TOO_LARGE | 413 | 帧长 > max_frame_bytes 或 > 16MiB | 拆分为多帧/多请求;消息类过大→拒发并提示(不自动拆分 body) |
| ERR_BAD_FRAME | 400 | 长度前缀/帧头/JSON 语法非法 | **必须断连接重连**(帧边界已失同步,不可续读) |
| ERR_MSG_TOO_LARGE | 413 | body>4000 rune 或整条>64KB | 提示截断或改走文件;**禁止拆分发送**(Q12:超长拒收不拆分) |
| ERR_CONV_NOT_FOUND | 404 | conv_id 不存在或已删除 | 刷新会话列表 |
| ERR_NOT_MEMBER | 403 | 非会话成员操作 | 刷新会话列表 |
| **ERR_MSG_NOT_FOUND** | 404 | 撤回目标 seq 不存在(§4.3;消息不可编辑,旧编辑帧回 ERR_BAD_FRAME) | 刷新消息;不重试 |
| **ERR_STREAM_TIMEOUT** | 408 | 流/会话心跳失联(§2.3),随 CLOSE 下发 | 重连补拉;流级重开 |
| **ERR_BAD_REQUEST** | 400 | HTTP 数据面请求体/参数非法(未列码通则的 HTTP 形态) | 修请求;不重试 |
| ERR_SEQ_GAP | 500 | 补拉两次仍有 seq 空洞(服务端状态异常) | 保留游标不跳过,上报;可整会话重同步 |
| ERR_RATE_LIMITED | 429 | 分项限速命中(登录/发消息/上传/连接;agent 按 agent_id 计) | 按 `after_ms` 退避重试(retryable) |
| ERR_QUEUE_FULL | 429 | 每用户 in-flight bulk >3 且队列(≤20)已满 | 展示队列位置;预估排队>10min 引导改走云盘(retryable) |
| ERR_FILE_NOT_FOUND | 404 | file_id 不存在或无权限 | 刷新;不重试 |
| ERR_FILE_NOT_READY | 409 | 消息引用了非 ready 状态文件 | 等待 complete 完成后重试一次(retryable=仅一次) |
| **ERR_FILE_RECYCLED** | 410 | 补发/outbox 引用已被 GC 回收的文件(status=deleted) | **引导用户重传;禁止死循环自动重试**——outbox 条目标记失败态待人工触发(§5.2) |
| ERR_HASH_MISMATCH | 422 | complete 时整体 sha256 不符 | 依据响应 bad_chunks 仅重传差异分片后重试 complete(retryable) |
| ERR_UPLOAD_EXPIRED | 410 | uploading 超 24h 被 GC(§5.2) | 重新 initiate;旧 upload_url 作废 |
| **ERR_STORAGE_FULL** | **507** | 磁盘水位 ≥90%(或 <2G):云盘 initiate/WebDAV PUT/MKCOL/COPY/MOVE 按 Content-Length 预检不足 | 提示用户空间不足,停止上传;**消息写入永不拒**(消息面不受此码影响)(PARAMS Q14) |
| ERR_QUOTA_EXCEEDED | 507 | 用户/云盘配额超(与 STORAGE_FULL 区分:个人配额 vs 全局水位) | 提示清理或申请配额;不重试 |
| ERR_SVC_NOT_FOUND | 404 | service_id 不存在/节点已摘除 | 刷新 SVC_LIST |
| ERR_NODE_OFFLINE | 503 | STREAM_OPEN 目标节点离线,或隧道中途断 | 提示离线;节点类操作退避重连(retryable) |
| ERR_SVC_CONFLICT | 409 | SVC_REG 服务 id 冲突且 spec 不符 | 节点侧上报管理员;不自动重试 |
| ERR_DIRECT_FAILED | 502 | 同网直传探测/传输失败 | **自动降级走云端中继**(永久兜底,§6.2)+冷却;对用户透明 |
| ERR_INTERNAL | 500 | 服务端未分类异常 | 退避重试 ≤3 次后上报;不无限重试 |

未列码:客户端必须按 retryable=false 处理并透传 message(向前兼容:未知 ERR_* 不 crash)。

retryable=true(默认)码清单:`ERR_RATE_LIMITED`、`ERR_QUEUE_FULL`、`ERR_NODE_OFFLINE`、`ERR_HASH_MISMATCH`、`ERR_FILE_NOT_READY`(仅一次)、`ERR_INTERNAL`(≤3 次);其余一律 false。断连清单:`ERR_BAD_FRAME`、`ERR_FRAME_TOO_LARGE`、`ERR_VERSION_MISMATCH`、`ERR_QUEUE_FULL`(发送队列超限收尾)、`ERR_STREAM_TIMEOUT`(随 CLOSE 后拆连接)、`ERR_SESSION_SUPERSEDED`(旧会话)。**分层口径(勘误 2026-10-17)**:`ERR_HASH_MISMATCH`/`ERR_FILE_NOT_READY`/文件类码属 HTTP 数据面,retryable 由 HTTP 信封字段给定;帧层 `retryableFor` 仅覆盖帧层码(RATE_LIMITED/QUEUE_FULL/NODE_OFFLINE/INTERNAL),两层不互相约束。

## 8. 测试向量(协议一致性;实现期 CI 必跑,全过为验收标准 #1)

格式:**输入 / 期望 / 判定**。字节级标注均为**示意**,实现期按 §2 布局校准;每条向量同时约束帧语义与状态机。

### TV-01 client_msg_id 幂等
- 输入:同一连接连发 3 条 MSG,conv_id=C1,client_msg_id=U1(同 UUID),body 相同;间隔含一次人为断线重发。
- 期望:3 个 MSG_ACK 全部返回**同一 seq**,第 2/3 个 status=duplicate;messages 表 (C1,seq) 仅一行。
- 判定:SELECT count 恰 1;三 ACK 的 seq 字段逐字节相等。

### TV-02 since_seq 补拉恰好
- 输入:客户端游标 s=100;连接断开期间服务端产生 seq 101-110(共 10 条);重连后 PULL(C1, since_seq=100, limit=5)。
- 期望:首批 PULL_RESP 返回 seq 101-105 升序、has_more=true、max_seq=110;续拉至 110;合计**恰 10 条**、无增无漏、顺序一致。
- 判定:拉回序列 == [101..110] 连续整数;条数==10;末批 has_more=false。

### TV-03 seq 空洞检测
- 输入:构造异常数据集(注入工具直写 messages 表,跳过 105),客户端 PULL(since_seq=100)。
- 期望:返回 …104,106…;客户端检出 104→106 跳变,二次 PULL(since_seq=104) 仍缺 105 → 上报 ERR_SEQ_GAP,游标**停留在 104 不跳过**。
- 判定:客户端日志含 gap 事件;最终本地游标 ≤104;禁止静默吞洞(吞洞=不通过)。

### TV-04 并发 seq 唯一
- 输入:两个不同用户(U-A、U-B)向同会话 C1 并发各发 50 条 MSG(总 100,竞态窗口压满)。
- 期望:100 个 MSG_ACK 的 seq 集合 == {s+1..s+100} 恰一次,无重复无空洞(单写连接事务内分配)。
- 判定:ACK seq 排序去重后为连续区间且长度 100;messages 表 count==100。

### TV-05 流复用交错
- 输入:一条控制连接上**交错**开 8 条 STREAM_OPEN(stream_id=S1..S8,service 各自回显;并发闸「in-flight ≤3+队列」生效时 ACK 错峰到达,客户端逐条放行——语义=8 流**交错**无串流,非「8 流同时在飞」,与 PARAMS 并发闸口径一致);随后在 8 条数据流上以 1KB 块随机交错发 DATA,内容按流打标签 `S<n>:<seq>`。
- 期望:各流回显字节序完好、标签无串流;CLOSE(S3) 不影响 S1/S2/S4-S8 继续收发。
- 判定:每流校验自身序列连续完整;其余 7 流零扰动(单流事件计数不变)。

### TV-06 L1 过期拒
- 输入:L1 核销码(exp 设 15min)等待过期后 `AUTH(method=l1_token, token=<过期码>, device_id=D1, proof=…)`.
- 期望:拒绝,ERR 帧 `ERR_TOKEN_EXPIRED`,连接不进入 authenticated;过期码的 code_hash 不进入核销事务(不消耗)。
- 判定:AUTH_OK 缺席;随后发 MSG 得 ERR_NOT_AUTHENTICATED。

### TV-07 L2 refresh 重用吊销
- 输入:用户 R1 续期成功(refresh r0→r1);随后重放已作废的 r0:`AUTH(method=access_token, token=r0)`。
- 期望:①本次拒绝(ERR_TOKEN_REVOKED);②该用户**全部会话吊销**:r1 及当前 access 立即可用性归零(用 r1/access 再 AUTH 均 ERR_TOKEN_REVOKED);③devices.token_hash 清除;jti 入黑名单;④审计记录泄露事件。
- 判定:重放后 r0、r1、access 三条路径全部失败;旧会话连接收到 ERR_TOKEN_REVOKED 并被断开。

### TV-08 墓碑不破坏补拉
- 输入:会话产生 seq 101-105;对 seq=103 发撤回 MSG(kind=revoke, head.reply=103);断线重连后 PULL(since_seq=100)。
- 期望:恰 5 条,seq 仍为 101-105 连续——103 以 `{"kind":"revoke","tombstone":true}` 形态出现,body/attachments 已清空、原 client_msg_id 保留;游标顺利推进过墓碑;**撤回未消耗新 seq**(会话 max_seq 仍=105);messages 无物理删行。
- 判定:条数==5、无 gap 告警;103 行存在且 kind=revoke;第二次全量 PULL 结果逐字段一致(幂等读)。

### TV-09 GC 不误删 hold 文件
- 输入:file F1 initiate(expect_message=true)→ complete 达 ready;将其 completed_at 回拨 49h(注入工具);触发 GC 一轮;另备 F2(ready、无 hold、同样回拨 49h)。
- 期望:F1 因 hold(outbox 续命,30 天内)**存活仍为 ready**;F2 被回收(status=deleted,分片先删)。随后 MSG 引用 F1 成功落库翻 linked;引用 F2 → ERR_FILE_RECYCLED 且客户端进入"引导重传"态(无自动循环重试日志)。
- 判定:F1 文件字节与 sha256 完好;F2 分片与主对象均不存在;对 F2 的补发仅产生一次 ERR + 一次人工重传 initiate。

### TV-10 SVC_LIST 兼容窗
- 输入:节点 SVC_REG 含未知字段(`"future_field":"x"`)与未知 enum(`"proto":"quic"`)的条目 + 正常 tcp 条目;svc_schema 保持 1。客户端请求 SVC_LIST。
- 期望:信封含 `svc_schema:1`;未知字段被服务端/客户端双向透传或忽略、**不报错**;未知 proto 条目对客户端呈现为"不可用"(最安全缺省,不可 STREAM_OPEN→得 ERR_SVC_NOT_FOUND/ERR_SCOPE_DENIED 类拒绝),正常 tcp 条目照常可连;name 改动而 id 不变时,客户端本地按 id 存储的收藏/ACL 映射不失效。
- 判定:无 ERR_BAD_FRAME/断连;STREAM_OPEN(未知 proto 条目)失败;id 稳定性断言(改 name 前后 open 同 id 成功)。

### TV-11 帧字节级一致性(示意向量)
- 输入:构造 PING,rid=0x0000002A,载荷 `{"nonce":"a"}`(示意)。
- 期望(示意字节流,已实现校准):长度前缀 `00 00 00 15`(=8B 帧头+13B 载荷,大端);帧头 `01 F0 00 00 00 00 00 2A`(ver=01,type=F0,flags=0000,rid=2A 大端);载荷 UTF-8 JSON 无 BOM(`{"nonce":"a"}`=13B)。PONG 回填 type=F1、rid 相同。
- 判定:三实现(服务端/Go 小客户端/测试夹具)对同一样本序列化字节全等;解析器对样本 2 进 2 出(帧边界不粘不拆)。长度前缀含头不含己、大端——任何小端实现即 FAIL。

### TV-12 设备绑定凭证跨设备拒
- 输入:L1 码在设备 D1 完成首用绑定(cnf=D1 临时公钥);以同凭证在设备 D2 提交 `AUTH(method=l1_token/access_token, device_id=D2, proof=D2 签名)`。
- 期望:拒绝,`ERR_DEVICE_MISMATCH`;D1 会话不受影响;审计记录异常使用尝试。
- 判定:D2 永不进入 authenticated;D1 重连仍成功;code_hash 未被 D2 消耗(仍一次性)。

---
(完 —— v1 冻结。勘误流程:发现与 PARAMS/DESIGN 冲突→在 ISSUE 记录后以 PARAMS 拍板值回改本文并记 minor;新增帧类型只准用 §2.2 预留段。)
