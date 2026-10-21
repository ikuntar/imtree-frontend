# 给后端(imtree)的契约缺口与确认清单

来源:前端对文档包 c937849 的通读 + 对后端 a26d68f 源码的核对(2026-10-21)。
惯例:文档即契约;缺口先改文档再改实现。下表"后端核对"列是我在后端源码里查证的结果。

优先级:P0=没有它聊天客户端做不出;P1=体验/安全需要;P2=文档修正。

| # | 优先级 | 缺口 | 后端核对 | 前端想要的最小形态 |
|---|---|---|---|---|
| G-1 | P0 | **没有"我的会话列表"**。PULL 必须带 conv_id,客户端不知道自己在哪些会话;未读数/排序/新被拉入群的发现都依赖它 | 无 ListConv 类帧或端点(grep 无) | 帧或 `GET /v1/convs`:返回 `[{conv_id,type,members,max_seq,last_read_seq,updated_ts,name?}]`;被拉入新会话时下发事件(或在重连时靠列表发现) |
| G-2 | P0 | **没有用户目录**。MSG 只带 sender_id,无昵称;建 p2p/拉人需按用户名找人 | 无 `/v1/users*`、`/v1/me` | `GET /v1/users?q=`(任意登录用户可查,最小字段 id/name)+ `GET /v1/me`;可批量按 id 取名 |
| G-3 | P0 | **普通用户不能建会话**:建会话仅 `POST /v1/admin/convs`(Admin);GRP_ADD 需会话已存在 | 同左 | 成员自助建 p2p(幂等:同两人只一条)与建群;或定"p2p 由系统在首次互发时懒创建"的规则 |
| G-4 | P1 | **会话无元数据**(群名/头像) | conversations 表无 name | 群名字段 + 改名操作(owner) |
| G-5 | P1 | **SVC_LIST 没有可用入口**:协议称"PULL 型控制帧或 HTTP 拉取",但帧表无请求帧、API.md 无端点;WebDAV 挂载 URL/鉴权方式未写 | 帧类型枚举里只有 0x91 响应;`/v1/shares` 仅列共享目录 | 明确请求方式(如 `GET /v1/services`);列出我可用的服务(属主/授权/conv 分享/ACL)及状态;WebDAV 挂载点 URL 与凭证写入文档 |
| G-6 | P1 | **对端已读位置不持久**:NOTE(read) 只转发;PULL_RESP 的 last_read_seq 只含自己 | store.LastReadSeq 按(conv,user) | PULL_RESP/会话列表附 `members_read:{user_id:last_read_seq}`(可选,二期) |
| G-7 | P1 | **CORS 缺失,WS Origin 全放行**:独立域名部署(已拍板)需要 | grep 无 Access-Control;ws.go:51 `CheckOrigin` 恒 true(TODO P2) | 配置项 `allowed_origins`;预检免鉴权;允许头 Authorization/Content-Type/If-Match/Range;暴露头 Retry-After/ETag/Content-Range;WS Origin 白名单 |
| G-8 | P1 | **设备/会话管理缺"当前设备"标识**:`GET /v1/devices` 不说哪个是当前会话,而吊销当前设备被拒 | 已核对 API §1.2:响应只有 id/last_seen/ua,无 current 标记 | 响应带 `current:true` |
| G-9 | P1 | **`/proxy/*` 在独立域名下浏览器无法带 Bearer**(iframe/跳转),SW 管不到跨域 | /proxy 只收 Authorization 头 | 三选一:①短时单次 ticket(`POST /v1/proxy-ticket`→`/proxy/<id>/…?t=`,换同源 cookie);②后端另开同源前端托管入口;③Web 不承载七层代理(仅发口令/授权)。需拍板 |
| G-10 | P2 | **edit 帧文档与代码不一致**:文档 MSG 字段表"客户端必须省略 seq",代码对 `kind=edit` 要求带目标 seq 且 client_msg_id 可省 | internal/frame/types.go:Validate | 字段表补一行例外说明;并写明 edit 的 head/body 语义与可编辑期限(是否限本人、是否限时) |
| G-11 | P2 | **心跳示意值**:PROTOCOL 写 heartbeat_interval"示意 25",API/实现为 15 | PARAMS 与 API.md 为 15 | 文档统一(客户端以 AUTH_OK 下发为准,不影响实现) |
| G-12 | P2 | `DESIGN.md` 引用了不在交付包里的 `OPEN-QUESTIONS.md` | — | 补入包或删引用 |
| G-18 | P1 | **没有登出接口**:API §1.3 说"当前设备请用登出",但 /v1 与帧表都无 logout;客户端无法主动作废自己的 refresh | 无 | `POST /v1/logout`(作废当前会话 jti+token_hash) |
| G-19 | P2 | **时间单位不统一**:`/v1/devices.last_seen` 是 unix **秒**,`/v1/grants.exp` 是秒,消息 `msg_ts` 是**毫秒**,`expires_at` 是 RFC3339 | API §1.2/§1.12 | 文档集中列一张"字段→单位"表;前端边界层归一 |
| G-13 | P2 | **未读数/消息搜索**依赖客户端本地:确认"未读 = max_seq − last_read_seq"可直接由 G-1 列表算出,不另设接口 | — | 在 G-1 文档里写明 |
| G-14 | 确认 | **撤回/编辑权限与时限**:仅作者?管理员可否撤他人?有无时间窗? | ERRORS 提到"非作者编辑"=ERR_SCOPE_DENIED | 文档写明 |
| G-15 | 确认 | **小客户端能力给 Android 复用**:`internal/clid` 是 internal 包,外部不可导入。是否愿意提升为公共包(便于 gomobile),还是客户端侧用 Kotlin 重写 | cmd/imtree-cli + internal/clid | 后端给结论;影响 DESIGN-FRONTEND §6 |
| G-16 | 确认 | **纯核销邀请 FK 隐患**(API §5-11)是否会修;前端已决定始终带 username/password,不依赖 | — | 知会即可 |
| G-17 | 确认 | **用户名唯一**:admin/users 不查重(API §5-2),登录按 name 查有歧义。前端注册走邀请核销,是否在 users.name 上加 UNIQUE | — | 建议加约束 |

## 前端对缺口的处理
- G-1/2/3 缺失期间,前端在 `apps/*/mock/`(单文件、标注待删)里提供会话列表/用户目录的 mock,**不自行约定线上格式**。
- G-9 拍板前 Web 不做 /proxy 嵌入;G-7 是 Web 联调前置。
