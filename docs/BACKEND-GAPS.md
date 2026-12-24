# 前端 → 后端:契约缺口与改动请求

> **本文件是给后端项目的唯一交接文档,自包含。** 后端读它就够,不需要读前端的其他文档。
> 来源:前端对文档包 c937849 的通读 + 对后端 a26d68f 源码的核对(2026-10-21)。
> 惯例:文档即契约;缺口先改文档再改实现。每条带"现状证据"(可自行复核)和"希望的最小形态"(可否决、可改)。
> 前端会据此排期;**标 P0 的条目未落地前,对应前端功能只能用 mock,不会自行约定线上格式。**

## 背景(三句话)
前端要做三类客户端:Web(控制面:聊天/云盘/发口令/管理)、桌面壳(Windows 为主,Wails=Go+WebView,内嵌转发引擎)、Android。
浏览器不能监听本地端口或挂盘,所以**服务转发/WebDAV 挂载必须由原生端的 Go 引擎承担,且想复用后端现有 `internal/clid`**;Web 与桌面壳的聊天界面共用同一份 TS 协议核心。
Web 前端**独立域名部署**(已拍板),因此需要 CORS。

## 总览

| 优先级 | 含义 | 条目 |
|---|---|---|
| P0 | 没有它做不出对应主功能 | G-1 G-2 G-3 G-7 G-15 G-20 E-1 E-2 E-3 |
| P1 | 体验/安全需要,可后补但会拖累 | G-4 G-5 G-6 G-8 G-9 G-18 E-4 E-5 E-6 E-8 |
| P2 | 文档修正/建议 | G-10 G-11 G-12 G-13 G-19 E-7 |
| 确认 | 只要结论 | G-14 G-16 G-17 |

**需要后端先拍板的 4 个决定**(其余条目基本是照做):
1. G-15/E-1:把 `internal/clid` 提升为可被外部模块导入的公共包(及 module 路径问题)。
2. G-20:普通用户是否可以自助签发"自己的"L1 口令。
3. G-9:`/proxy/*` 在独立域名下怎么给浏览器用(ticket / 同源入口 / Web 不承载)。
4. G-1~G-3:会话列表、用户目录、自助建会话的接口形态。

---

# 状态快照(后端维护,2026-10-22)

> 前两部分是前端来件的原文,保留以追溯原始诉求;实际状态以下表为准。所有「已交付」条目均有 `go test` 与 `scripts/e2e/` 下的真连脚本覆盖。

| 条目 | 状态 | 落地位置 |
|---|---|---|
| G-1 会话列表 | 已交付 | `GET /v1/convs`(API §1.13) |
| G-2 用户目录 | 已交付 | `GET /v1/me`(§1.15)、`GET /v1/users`(§1.16) |
| G-3 自助建会话 | 已交付 | `POST /v1/convs`(p2p 幂等,群 ≤50) |
| G-4 群名 | 已交付 | `conversations.name` + `POST /v1/convs/{id}/name`(§1.19) |
| G-5 服务清单入口 | 已交付 | `GET /v1/services`(§1.20);四来源 + 在线/LAN 提示 |
| G-6 对端已读 | 已交付 | `GET /v1/convs` 的 `members_read` |
| G-7 CORS / WS Origin | 已交付 | `allowed_origins`(API §1.18) |
| G-8 当前设备标记 | 已交付 | `GET /v1/devices` 的 `current` |
| G-9 `/proxy/*` 浏览器用法 | 拍板 ③ 不做 | 纯网页无转发能力,见 DESIGN §8 |
| G-10 edit 帧文档例外 | 已勘误 | PROTOCOL §2.3 |
| G-11 心跳示意值 | 已统一 15s | PROTOCOL §2.3 / PARAMS |
| G-12 交付 OPEN-QUESTIONS.md | 文件在仓 | `docs/OPEN-QUESTIONS.md`(需前端拉取) |
| G-13 未读口径 | 已写入 | PROTOCOL §4.4 / API §1.13 |
| G-14 撤回/编辑权限 | 已实现 | 作者 120s(可配)/管理员不限时/其余 403;PROTOCOL §4.3 |
| G-15 clid 公共化 | 已交付 | `pkg/imtreeclient` |
| G-16 纯核销邀请 | 已移除 | 注册只经邀请码(API §1.1 / §5-11) |
| G-17 用户名唯一 | 已实现 | `ux_users_name`;重名 409 |
| G-18 登出 | 已交付 | `POST /v1/logout`(§1.17) |
| G-19 时间单位表 | 已交付 | API §0.7 |
| G-20 自助签发 L1 | 已交付 | 非 admin 只能给自己(§1.5) |
| E-1 公共包 + module 路径 | 已交付 / module 不改 | `pkg/imtreeclient`;2026-10-22 定档:自用 replace + tag,不做全局改名 |
| E-2 StateStore | 已交付 | `State`/`StateStore`/`FileStore`;refresh 先落盘后使用 |
| E-3 运行期生命周期 | 已交付 | `Map`/`Unmap`/`Status`(会话不断增删映射;`Run(ctx)` 即 Start/Stop) |
| E-4 结构化事件 | 已交付 | `Event` + `Client.OnEvent` |
| E-5 稳定 device_id | 已交付 | `eng-<hex16>` 持久化 |
| E-6 gomobile | 不做(改路线) | Android 走守护模式;`GOOS=android GOARCH=arm64` 交叉编译已验证 |
| E-7 daemon + 本地控制接口 | 已交付 | `imtree-cli daemon`(JSON 行协议;unix socket / Windows 命名管道) |
| E-8 CA 字节传入 | 已交付 | `Config.CAPEM` |

---

# 第一部分:协议与 HTTP 契约缺口(G 系列)

## P0

### G-1 没有"我的会话列表"
- 现状:PULL 必须带 conv_id;帧类型枚举与 `/v1/*` 里都没有列会话的入口(grep ListConv/`/v1/convs` 无)。客户端不知道自己在哪些会话,也无法发现"被拉进新群"。
- 影响:会话列表页、未读数、排序、新群发现全做不了。
- 希望:`GET /v1/convs`(或等价帧),返回 `[{conv_id,type,members,max_seq,last_read_seq,updated_ts,name?}]`。未读 = `max_seq − last_read_seq`,由客户端算,不另设接口(G-13)。被拉入新会话时给一个事件(或约定"重连/打开时重拉列表")。

### G-2 没有用户目录
- 现状:消息只带 sender_id;无 `/v1/users*`、`/v1/me`。
- 影响:显示不出昵称;建私聊/拉人入群无从选人。
- 希望:`GET /v1/me`;`GET /v1/users?q=`(任意登录用户可查,仅返回 id/name,可限速);支持按 id 批量取名。

### G-3 普通用户不能建会话
- 现状:建会话只有 `POST /v1/admin/convs`(Admin);GRP_ADD 要求会话已存在。
- 影响:普通用户无法发起私聊/建群,必须找管理员。
- 希望:成员自助建群;p2p 约定"同两人只一条、幂等创建"(或首次互发时服务端懒创建)。需明确规则后写进文档。

### G-7 CORS 缺失,WS Origin 全放行
- 现状:全仓无 `Access-Control`;`internal/transport/ws.go:51` 的 `CheckOrigin` 恒 true(TODO P2)。
- 影响:独立域名的 Web 前端的 fetch 会被浏览器拦截;WS 无防跨站劫持。
- 希望:配置项 `allowed_origins`(数组)。HTTP:预检 OPTIONS 免鉴权;允许头 `Authorization, Content-Type, If-Match, Range`;暴露头 `Retry-After, ETag, Content-Range, Content-Length`。WS:按同一白名单校验 Origin。
- 注:桌面壳的 WebView Origin 形如 `http://wails.localhost` / `wails://wails`,白名单需可配置。

### G-15 转发引擎(clid)必须能被前端复用 —— 见第二部分 E 系列
- 现状:`internal/clid` 是 Go internal 包,外部模块无法 import;module 名为 `imtree`(非可拉取路径)。
- 影响:Windows 桌面壳、Android(gomobile)、Linux 都要用同一套转发/直传/挂载逻辑;不复用就要重写三遍。
- 希望:见 E-1 ~ E-8。**这是桌面端与 Android 小客户端能力的前置。**

### G-20 普通用户不能自助签发 L1 口令
- 现状:`POST /v1/auth/l1` 要求 Admin(API.md §1.5),`user_id` 由调用者指定。而 DESIGN §5.1 写的是"网页:控制面(登录/ACL/**发口令**)",即用户给自己的小客户端/桌面引擎发口令。
- 影响:普通用户无法给自己的设备配对;桌面壳/Android 的引擎登录依赖它。
- 希望(二选一,倾向 A):
  - A. `POST /v1/auth/l1` 对非 admin 放开,**但 user_id 只能是自己**(忽略/拒绝他人);限速与审计照旧(审计 actor=本人)。
  - B. 引擎支持 `method=password` 登录(无需 L1),由桌面壳在用户登录后传入凭据。——有弊:要把口令交给引擎进程;且 refresh 单次轮换,不能与聊天会话共享同一 refresh。
- 备注:无论 A/B,**引擎使用独立的 device_id 与独立会话**,不与聊天会话共用 refresh(refresh 一次性,共用会触发"旧 refresh 重用→全端吊销")。

## P1

### G-4 会话无元数据(群名/头像)
- 现状:conversations 表无 name。希望:群名字段 + owner 改名操作(帧或 HTTP)。

### G-5 SVC_LIST 没有可用入口;WebDAV 挂载信息未成文
- 现状:PROTOCOL §6.3 称"可由 PULL 型控制帧或 HTTP 拉取",但帧表只有 0x91 响应、无请求帧;API.md 无端点;`/v1/shares` 只列共享目录。(注:`clid` 实际在登录后收到 SVC_LIST,但这个触发方式没写进契约。)
- 希望:明确请求方式(如 `GET /v1/services` 或"AUTH 后自动下发"并写明);返回我可用的服务(属主/授权/conv 分享/ACL),含 `node.online`、`direct_hint`、`lan`。WebDAV 挂载点 URL 与鉴权方式写入文档(目前只在 WINDOWS-MOUNT.md)。

### G-6 对端已读位置不持久
- 现状:NOTE(read) 仅转发;PULL_RESP/会话信息只含自己的 last_read_seq。
- 希望:G-1 的会话列表(或 PULL_RESP)附 `members_read:{user_id:last_read_seq}`,可二期。

### G-8 设备列表缺"当前设备"标记
- 现状(API §1.2):响应仅 `id/last_seen/ua`;而"吊销当前设备被拒(400)"。
- 希望:响应加 `current:true`。

### G-9 `/proxy/*` 在独立域名下浏览器无法带 Bearer
- 现状:/proxy 只认 `Authorization` 头;iframe/跳转带不了;Service Worker 管不到跨域。
- 说明:有桌面引擎后,浏览器可打开 `127.0.0.1:端口` 的本地映射,**Web 可以不承载七层代理**;此条降为"是否仍想要纯网页访问"的选择题。
- 希望(三选一):①短时单次 ticket(`POST /v1/proxy-ticket` → `/proxy/<id>/…?t=`,换同源 cookie);②后端另开同源静态托管入口;③不做,Web 只"发口令/授权/一键打开本地映射"。**倾向③,请确认。**

### G-18 没有登出接口
- 现状:API §1.3 说"当前设备请用登出",但 `/v1/*` 与帧表都无 logout。
- 影响:客户端无法主动作废自己的 refresh,"登出"只能是本地删凭证。
- 希望:`POST /v1/logout`(作废当前会话 jti + token_hash)。

## P2

### G-10 edit 帧文档与代码不一致
- 现状:PROTOCOL §2.3 MSG 字段表写"客户端发送时必须省略 seq",但 `internal/frame/types.go` 的 `Validate`:`kind=edit` **要求带目标 seq**、client_msg_id 可省。
- 希望:字段表补这条例外;写明 edit 的 body/head 语义、是否仅作者可改、有无时间窗(见 G-14)。

### G-11 心跳示意值
- PROTOCOL 写 heartbeat_interval"示意 25",实现/PARAMS/API 为 15。文档统一即可(客户端以 AUTH_OK 下发值为准)。

### G-12 交付包缺 OPEN-QUESTIONS.md
- DESIGN.md 引用 OPEN-QUESTIONS.md,后端仓库有该文件(docs/OPEN-QUESTIONS.md),但前端文档包没带。请一并交付。

### G-13 未读数口径
- 请在 G-1 文档里写明:未读 = max_seq − last_read_seq,客户端本地算,不另设接口;墓碑是否计入未读。

### G-19 时间单位不统一
- `/v1/devices.last_seen`=unix **秒**;`/v1/grants` 的 `exp`=**秒**;`msg_ts`/`edited_at`=**毫秒**;L1 `expires_at`=RFC3339。
- 希望:文档集中列一张"字段→单位"表(前端会在边界层归一,但表需要权威)。

## 确认(只要结论)
- **G-14** 撤回/编辑权限与时限:仅作者?管理员可否撤他人?有无时间窗?
- **G-16** 纯核销邀请的 FK 隐患(API §5-11)是否会修。前端已决定始终带 username/password,不依赖。
- **G-17** `users.name` 无 UNIQUE(API §5-2):admin 建号可重名而登录按 name 查有歧义。建议加约束。

---

# 第二部分:转发引擎(clid)复用请求(E 系列)

## 为什么
Windows 桌面壳(Wails)、Android(gomobile)、Linux 桌面都要"贴口令→拆流→本地端口→直传回落→WebDAV 挂载"。后端已有这套且经过真链验证(imtree-cli),前端不想重写。需要的是把它从"命令行程序的内部实现"变成"可嵌入的库"。

## 对 `internal/clid` 的现状核对(供后端复核)
- `Client` 的设备 Ed25519 密钥(`priv/pubB64`)与 `refresh` **只存内存**:进程重启即丢,必须重新拿 L1 码、重新绑设备(`clid.go` Client 结构、`session.go:ensureKeys`)。
- `Mappings` 在启动时固定;无运行期增删接口(`serveMappings`)。
- 状态输出靠 `fmt.Fprintf(c.out(), …)` 打印"登录成功/服务表";无结构化事件。
- 根 CA 只接受文件路径 `CAPath`(`RootSPKIPin` 可选)。
- `deviceID()` 默认 `"clid"`。多台机器都用默认值会按"同 device_id 顶号"互踢。
- 我在 clid 非测试代码中**没有找到 UDP 处理**(服务表有 `proto` 字段,但映射只见 TCP 泵);请确认。
- 登录只支持 l1_token(首次)与 access_token(refresh)。

## P0

### E-1 提升为公共包 + 可导入的 module 路径
- 希望:把可复用部分放到 `pkg/`(名字自定,例如 `pkg/imtreeclient`);`cmd/imtree-cli` 改为只依赖该包。包内不 import `internal/*` 的公共 API 类型(`frame` 等若需暴露类型请一并公共化或封装)。
- module 路径:现为 `module imtree`,外部项目无法 `go get`。请定一个可解析的路径(如自建 Gitea 的 `host/owner/imtree`),或明确"前端用 go.work/replace 引用本地仓库"。需要后端表态。

### E-2 状态持久化接口(StateStore)
- 希望:引擎不自己落盘,而是接收一个接口:`Load() (State, error)` / `Save(State) error`,State 含 `device_id`、设备私钥、`refresh`。宿主(桌面壳/Android/CLI)用系统凭据库或文件实现。
- 硬性要求:**refresh 每次轮换后,先 Save 成功再继续使用新值**(refresh 一次性,崩溃窗口会导致旧值重用→吊销全端)。

### E-3 运行期生命周期 API
- 希望:`New(Config)`、`Login(ctx, l1)`(首次)、`Start(ctx)`、`Stop()`、`Services() []Service`、`Map(svcID, localAddr) (actualAddr, error)`(localAddr 端口为 0=自动分配)、`Unmap(svcID)`、`Status()`。映射增删不应重启会话。

## P1

### E-4 结构化事件,去掉 stdout 打印
- 希望:事件回调/channel:`state`(connecting/online/offline/auth_failed(附码))、`services`(整表变更)、`mapping`(增/删/监听地址)、`direct`(lan 直传命中/降级及原因,即现在的 `DirectFailure` 数据)、`error`。人读文本由 CLI 自己格式化。

### E-5 稳定且唯一的 device_id
- 希望:首次生成(如 `eng-<uuid>`)并存入 StateStore,不再默认 `"clid"`;文档说明"同 device_id 重复 AUTH=顶号",宿主不要多实例共用。

### E-6 gomobile 友好的导出面
- 希望:导出 API 只用 gomobile 支持的类型(基本类型、`[]byte`、error、接口回调);列表/结构用 JSON 字符串传递;不导出 `map`/泛型/channel。Android 在前台服务内用它。需先做一次 gomobile bind 的 spike(Go 1.26 兼容性未知)。

### E-8 CA 以字节传入、pin 为主
- 现状:`CAPath` 文件路径。希望增加 `CAPEM []byte` 与 `RootSPKIPin` 并存;移动端无文件系统约定,且 TOFU 配对时才拿到根证书。

## P2

### E-7 守护模式与本地控制接口(给纯命令行/Linux 无桌面场景)
- 希望:`imtree-cli daemon`:常驻,控制接口走本机 unix socket / Windows named pipe(0600/ACL 限本用户),JSON 请求:`list/map/unmap/status/stop`。优先级低于 E-1~E-6(桌面壳是嵌入库,不需要它)。

## 前端自己负责(不需要后端做)
- 桌面壳的平台适配层(托盘/开机自启/WebDAV 挂载/装根 CA 的 Windows、Linux 各一份实现);其中 Windows 挂载可继续复用 `clid` 里已有的 `RunMount/BuildEndpoint/RegFileText`。
- 引擎的宿主:StateStore 的凭据库实现、事件到 UI 的桥接。

## 验收(前端侧如何认"做好了")
- E-1~E-3:前端 Go 小程序仅通过公共包完成:L1 登录 → 退出进程 → 重启后**无需新 L1** 即恢复会话 → 动态 Map 一个 TCP 服务 → 字节往返正确 → Unmap。
- E-4:断网/恢复时收到 `state` 事件序列;LAN 直传失败时收到带原因的 `direct` 事件。
- G-7:独立 Origin 的页面可 fetch `/v1/*`、`/files/*` 并建立 wss;未列入白名单的 Origin 被拒。

---

# 第三部分:后端裁决(2026-10-21 用户拍板,契约定稿)

> 本节是答辩,优先级高于前两部分。前文"希望"与本节冲突时以本节为准。实现按本节写码,API.md/ERRORS.md 同步更新。

## 决定 1:G-1~G-3 走 HTTP 控制面,不扩帧
会话列表、用户目录、自助建会话一律 `/v1/*` HTTP。理由:控制面(devices/grants/shares/password)本来就全在 HTTP,再开一套帧控制面等于两个真相源。"被拉进新群"**不设事件**,契约写"重连/打开列表时重拉"。

### GET `/v1/convs`(任意登录用户)
查询 `limit`(默认 100,夹 1~500)、`offset`(默认 0)。
响应:`{"convs":[{"conv_id","type","members":[user_id…],"max_seq","last_read_seq","updated_ts"}],"has_more":false}`
- `max_seq` = conversations.seq;`last_read_seq` = 本人水位
- `updated_ts` = 该会话最后一条非墓碑消息的 msg_ts(毫秒);无消息时 = created_at×1000
- 排序 `updated_ts` DESC,同值按 `conv_id` ASC 稳定
- `members` 顺序 role(owner>admin>member)然后 user_id ASC
- 群名/头像 = G-4 二期;v1 **不返回 name 字段**
- 未读数口径(G-13):未读 = `max_seq − last_read_seq`,客户端本地算,不另设接口;墓碑不计入 max_seq(seq 分配时墓碑不占位)

### GET `/v1/me`(任意登录用户)
响应:`{"user_id","name","role","device_id"}`(`device_id` = 当前 access token 的 claims.device_id)

### GET `/v1/users`(任意登录用户)
参数二选一:`?q=` 或 `?ids=`(同时给 → 400;都不给 → 400)
- `q`:name 子串、大小写不敏感、最多 50 条
- `ids`:逗号分隔 ≤100 个;不存在的 id 静默忽略
响应:`{"users":[{"user_id","name"}]}`;**只回 id/name**,不回 role/设备/时间。限速沿用用户自助面档位(KindHTTP 240/min)。

### POST `/v1/convs`(任意登录用户,自助建会话)
请求 `{"type":"p2p"|"grp","members":[user_id…]}`
- `p2p`:members 必须恰好 1 个且 ≠ 自己;同两人已有 p2p → 返回既有 conv,`created:false`(**幂等,单事务内查后建**);否则新建 `created:true`
- `grp`:members ≥1,含自己在内 ≤50(群上限);每次新建 `created:true`
- 成员的 user_id 必须存在(400);members 含自己也 → 400
- 响应:`{"conv_id","type","created":bool}`,统一 200
- 审计:`conv_create`(actor=自己,target=conv_id);群名(G-4)二期不在此接口

### POST `/v1/logout`(任意登录用户)—— G-18
作废当前会话的 refresh 链 family 与 access jti(`auth.Service.Logout` **已实现**,只缺入口)。响应 `{"status":"logged_out"}`;重复登出幂等 200。

## 决定 2:G-20 选 A —— 自助签发,只能给自己
`POST /v1/auth/l1` 改为任意登录用户可用:
- 非 admin:`user_id` 可省略(= 自己);显式给出且 ≠ 自己 → 403 `ERR_SCOPE_DENIED`
- admin:语义不变,可指定他人;省略 = 自己
- 保留 TTL 夹取 [15min,2h]、限速、审计(actor = 签发者,target = `l1:<被签发人>`)
- 理由:DESIGN §5.1 的"网页发口令"是用户动作,B 方案要把口令交给引擎进程,多一个长期泄密面
- **硬性约束(与 G-20 同批落文档)**:引擎用独立 device_id 与独立 L2 会话,不得与聊天会话共用 refresh —— refresh 一次性,共用即触发 TV-07 全端吊销

## 决定 3:G-9 选 ③ —— Web 不承载七层代理
Web 前端只做"发口令 / 授权 / 一键打开本地映射",`/proxy/*` 保持现状(Bearer 头,供脚本/原生客户端)。
明示边界(写进 API.md):③ 意味着**纯网页用户没有转发能力**,转发与挂载只在装了桌面引擎/小客户端的机器上可用。

## 决定 4:E-1 分两步,module 名暂不动
- **第一步(本批做)**:引擎迁出 `internal/clid` → `pkg/imtreeclient`(包名 `imtreeclient`),加 StateStore / 生命周期 / 结构化事件;module 路径**保持 `imtree`**。前端用 `go.work` + `replace` 指向本仓本地克隆。
- **第二步(接口稳定后)**:一次性改 module 路径为可解析地址(Gitea)、打 v0.x tag、配 `GOPRIVATE`。届时全仓 import 路径与 CI/release.sh 一起改。
- **技术更正**(前一版估算有误):Go 的 internal 规则只约束"导入者路径必须位于 internal 的父目录之下",`pkg/imtreeclient` 在仓库根之下,因此**可以照常 import `imtree/internal/frame|auth|pki`**;外部项目经 replace 或 go get 拉本 module 时同样合法。所以 frame/auth/pki **不迁移**,E-1 的成本只有"迁一个包 + 加接口",不是"三个包公共化"。
- 公共 API 面只导出验收清单需要的符号(`New/Login/Start/Stop/Services/Map/Unmap/Status` + 事件),其余不导出。
- Android/Gomobile(E-6)另设 spike;若 bind 不通,桌面端仍走库,Android 提前走 E-7(daemon + 本地 socket)。

## 决定 5:G-14 撤回/编辑权限与时限(2026-10-21 拍板)
- **撤回**:作者本人或管理员。作者撤回窗口 **120 秒**(服务端收到撤回帧的时刻起算,超窗拒绝);管理员撤他人消息**不受时间窗限制**(治理动作,落审计)。
- **编辑**:仅作者本人;管理员不可编辑他人消息(只可撤回)。
- 机制沿用 PROTOCOL §4.3 已冻结的原地 update + 墓碑行(不新增帧、不改 seq 语义)。实现属二期,本批只落文档。
- 落档:docs/PROTOCOL.md §4.3、docs/PARAMS.md「消息 schema」、DESIGN §8。

## 决定 6:G-17 用户名不可重名(2026-10-21 拍板)
- `users.name` 加 **UNIQUE 索引**(`ux_users_name`),建号与邀请核销建号重名一律 **409 `ERR_CONFLICT`**。
- 存量库迁移:启动时补建索引;若已有重名,**拒绝启动并点名**(不静默跳过),管理员改名后重启即可。
- 落档:db/schema.sql、internal/store 迁移、docs/API.md §1.6 与 §5 偏差 2、docs/ERRORS.md。

## 决定 7:G-16 移除纯核销,注册只经邀请码(2026-10-21 拍板)
- `POST /v1/invites/redeem` 的 `username`/`password` 改为**必填**;缺任一 → 400 `ERR_BAD_REQUEST`。
- 原「只核销不建号」模式删除(核销记录必须有主体,`invites.redeemed_by` FK 下写空串必然失败);`auth.RedeemInvite` 加前置拦截,空主体直接报错,防未来接回死路。
- **账号来源不变**:注册只走邀请码(码 + 用户名 + 口令);管理员直建号是管理手段不是注册入口;bootstrap 仍只用于首管理员。
- 落档:docs/API.md §1.1 与 §5 偏差 11、internal/adminapi/account.go、internal/auth/invite.go、DESIGN §8。

## 决定 8:G-4 群名 / G-6 对端已读 / G-8 当前设备(2026-10-21 拍板)
- **G-4 群名**:`conversations.name` 新增列(存量库自动补);`GET /v1/convs` 返回 `name`(空串=未命名,p2p 恒空);改名入口 `POST /v1/convs/{id}/name`,**群 owner 或群 admin** 可改,普通成员 403、非成员 404、p2p 400;名长 1~64 字符;审计 `conv_rename`。头像仍为二期。
- **G-6 对端已读**:`GET /v1/convs` 增加 `members_read: {user_id: last_read_seq}`,与 `members` 同集合。
- **G-8 当前设备**:`GET /v1/devices` 每项增加 `current: true|false`,由本次请求所用凭证的 device_id 判定。
- 落档:docs/API.md §1.13/§1.19/§1.2、db/schema.sql、internal/store 迁移、e2e 脚本(27 项)。

## 决定 9:G-5 服务清单入口 / E-4 引擎事件化(2026-10-21 拍板)
- **G-5**:新增 `GET /v1/services`。返回**我有权使用**的服务,四来源优先级 owner > grant > conv_share > share_acl,附 `node_online` 与 `direct_hint`(仅活表有 LAN 候选时才报 lan)。无来源的服务不输出(不泄露)。`/v1/shares` 仍负责共享目录(挂载发现),WebDAV 挂载点见 WINDOWS-MOUNT.md。
- **G-5 已知边界**:`services` 表无生产写入路径(注册表在内存),故 `conv_share` 与 `registered_by` 兜底要等服务注册落库后才生效;已记 TASKS。
- **E-4**:引擎改为结构化事件 —— `Event{Kind, State, ServiceID, LocalAddr, ServiceIDs, Reason, TS}` + `Client.OnEvent` 回调;`OnEvent==nil` 时退回原人读打印(CLI/测试零改动)。事件点:state(connecting/online/offline/auth_failed)、services(整表)、mapping(监听就绪给真实端口)、direct(命中/降级含原因)、error。回调同步执行且 recover 包裹,宿主必须快速返回。
- 落档:docs/API.md §1.20、pkg/imtreeclient/events.go、internal/adminapi/services_list.go。

## 决定 10:E-7 守护模式 / 服务注册落库(2026-10-21 拍板)
- **E-7**:`imtree-cli daemon` 常驻 + 本机控制面 JSON 行协议(status/services/map/unmap/stop)。unix socket 缺省 `$XDG_RUNTIME_DIR/imtree-engine.sock`、0600;`tcp:` 模式只允许回环(非回环硬拒);**控制面不做应用层令牌**(同 uid 进程本就能读状态/杀进程),Windows 现走命名管道(go-winio,ACL 限当前用户),见决定 11。CLI 打印 `imtree-engine 监听 <addr> (pid N)`,脚本从这里读端口。
- **服务注册落库**:SVC_REG 时把服务写进 `services` 表(id/name/proto/local_addr/required_scope/access/direct_hint/desc/registered_by),全量覆盖语义 —— 本次未声明的同节点行置 `removed_at`(软摘除,保留 id 位),重注册同 id 复活且不动 `registered_at`。`local_addr` 取 `node.lan` 再回落 `node.addr`。
- ~~边界(已被决定 11 取代)~~:v1 载荷无 `bind_conv`;协议 v1.1 已补该可选字段,`conv_share` 现可用。
- 落档:docs/RUNBOOK.md「引擎守护模式」、docs/API.md §1.20 边界、internal/store/services_reg.go、pkg/imtreeclient/daemon*.go;真链验收 `scripts/e2e/daemon_smoke.py`(12 项)。

## 决定 11:G-14 撤回授权落地 / 服务绑群 v1.1 / Windows 命名管道(2026-10-22)
- **撤回授权(安全缺口修复)**:实现此前对撤回**不做任何授权判定**——任何会话成员都能撤他人消息(消息完整性缺口)。现按 G-14:作者本人在 `retract_window`(缺省 120s,`config.tokens.retract_window`)内可撤;**管理员可撤任何人消息、不限时**;其余 → 403 `ERR_SCOPE_DENIED`;目标不存在 → 404 `ERR_MSG_NOT_FOUND`。编辑仍仅作者。授权判定在 api 层,store 只提供 `MessageMeta`/`UserRole` 两个只读查询(不掺策略)。
- **服务绑群(协议 v1.1 可选字段)**:`SvcEntry.bind_conv`(`omitempty`,旧节点字节不变)。链路:节点 `node_service_binds` / `IMTREE_SVC_BINDS` → SVC_REG → `services.bind_conv` 落库(绑定会话不存在时写 NULL 且注册照常成功)→ `canConnect` 新增「服务绑定会话的成员」放行分支(SVC_LIST / STREAM_OPEN / /proxy 同口径,成员资格每次现查、退群立即失效)。G-5 的 `conv_share` 自此真实可达。
- **Windows 控制面**:daemon 改用命名管道(`\\.\pipe\imtree-engine-<用户名>`,go-winio),ACL 只给当前用户 + SYSTEM/Administrators(`os/user` SID,拿不到 SID 则 fail-closed);CLI 在 Windows 默认路径即管道名。`tcp:` 回环仍保留但仅建议调试。已知:未在真机 Windows 上跑过(构建通过),`daemon_test` 在 Windows 平台跳过。
- 落档:docs/PROTOCOL.md §4.3/§6.1/§6.3、docs/PARAMS.md、docs/ERRORS.md、docs/API.md §1.20、docs/RUNBOOK.md。

## 决定 12:第二批来件(2026-10-22)处置
- **#1 投递帧 rid=0(已修)**:`deliver()` 现在复制帧头并把 `RID` 置 0,发送方仍收到带原 rid 的 `MSG_ACK`。PROTOCOL §2.1 补了实现口径。单测 `TestDeliveredFrameRIDIsZero` 钉住「接收方 rid 恒 0」。
- **#2 `Map` 指定端口(已实现)**:签名变更为 `Map(serviceID string, port int)`(`0`=自动分配,与原行为等价;`1-65535` 固定)。同服务换端口 → 明确报错「已映射…先 Unmap 再 Map」,不静默返回旧地址;端口被占 → 监听错误且不留半个映射。daemon 的 `map` 请求新增可选 `port`。**API 变更**:前端若已写 `Map(id)` 需改成 `Map(id, 0)`。
- **#3 schema 注释(已修)**:`users.name` 注释改为「唯一(ux_users_name),重名 409、存量重名拒绝启动」。
- **#4 module 路径(答复:暂不做)**:维持 2026-10-22 定档——自用,前端 `go.work`+`replace` 引用本仓,**CI 需 checkout 后端**(按你们现在设计走即可)。tag 持续打(当前 v0.2.1 可锁版本);将来若要外地 `go get`,再做一次全局改名 + `GOPRIVATE`,成本约半小时。
- **#5a `--parent-pid`(已实现)**:unix/Android 支持,1s 探测一次,父进程消失即优雅退出(实测 ≤1s)。**Windows 显式不支持**:`NewDaemon` 见到非 0 直接报错,不静默失效(Windows 存活探测需句柄管理,本机无可验环境)。
- **#5b release 增 `android/arm64`(已加)**:矩阵现在 16 件(`imtree-cli` 多出一件 android/arm64;node/certgen 不产安卓件),SHA256SUMS 一同产出。
- **#6 安卓回环可见性(已落档)**:DESIGN「监听绑定」与 RUNBOOK 明示——映射端口绑 `127.0.0.1`,安卓无按 App 隔离回环,同机任何 App 可连;对策=随机端口(缺省)/用完即 Unmap/界面提示。

## 决定 13:第三批来件(2026-10-22)处置
- **#1 BUG-EDIT-AUTHZ(P0,已修)**:根因如前端所测 —— `EditMessage` 命名返回值里 `author` 只在防御分支被赋值,作者比对通过后没置 true,于是 UPDATE 落库、上层回 `ERR_SCOPE_DENIED` 且不重投。修法=比对通过后 `author = true`;store 层新增三条正反例(作者编辑/非作者零副作用/目标不存在),api 层原有桩测不到这一层,所以钉在真实 SQL 上。
- **#2 离线期间编辑/撤回归不上(已实现方案 A)**:`conversations.rev` + `messages.rev`/`messages.updated_at`;编辑/撤回同事务 bump 会话 rev 并把新代次写进消息行(插新消息不动 rev);新端点 `GET /v1/convs/{id}/changes?since_rev&limit` 返回 `rev > N` 的行(含墓碑),`GET /v1/convs` 列表项带 `rev`。撤回的 `revokedAt` 以前根本没落库,现在写进 `updated_at`。**边界**:同一行多次改只返回最终一行;改名/成员变动不 bump;编辑成相同正文仍 bump(幂等应用无害)。
- **#3 云盘额度(已实现)**:`GET /v1/me` 增 `storage{used_bytes,quota_bytes,max_file_bytes,hard_cap_bytes}`;`used_bytes` 口径同 initiate 预检(含 uploading、不含已删)。
- **#4 我的文件列表 + 删除(已实现,按用户改判)**:`GET /files`(仅本人,uploading 不入列,keyset 游标)、`DELETE /files/{id}` —— **即使被消息引用也照删**,磁盘立即释放;文件行留墓碑,历史消息仍可显示「文件名 · 已删除」;任何读取已删文件 → `410 ERR_FILE_DELETED`(带 name/size)。副作用:GC 回收与用户删除现在共用同一码(`status=deleted` 区分不出来源),`ERR_FILE_RECYCLED`/`ERR_UPLOAD_EXPIRED` 不再由数据面返回,已在 ERRORS.md 标注废弃。
- **#5 我的群角色(已实现)**:`GET /v1/convs` 列表项增 `my_role`(owner|admin|member)。
- **#6 管理端能力(已交付)**:按 `docs/ADMIN-DESIGN.md` 实现(2026-10-26):只读三表+用户详情、停用/恢复/改角色/重置口令/踢线;停用四处同时生效(标志位+凭证 revoked+设备撤销+踢线),API §1.25–§1.33。
- **#7 设备 ua(已实现)**:`AUTH.client_caps.device_name`(兼容 `ua`)→ `devices.ua`;引擎默认上报 `imtree-cli <GOOS>/<GOARCH>`。未给则空(不回退 HTTP User-Agent —— 帧面 TCP 没有该头,两条路径口径会不一致)。
- **#8 心跳下发值(已修)**:`AUTH_OK.heartbeat_interval` 改为下发**真实生效**间隔(默认 15),不再硬编码 25。
- **#9 sender_id 形态(已成文)**:线协议恒为 principal(`user:<id>`),库内与 HTTP 控制面为裸 id;写入 PROTOCOL §2.3,标注为已知契约而非缺陷。
- **#10 HTTPS 外部证书 + 热加载(已实现 a/b/c/g 的 a/b/c)**:新包 `internal/tlsx`(`Reloader`,size+mtime 指纹热加载、失败保留旧证书、原子替换);配置 `tls.cert_file`/`tls.key_file` 成对校验;只作用于浏览器 HTTPS 口,帧口/节点口仍自产 CA。RUNBOOK 补 Certbot IP 证书步骤与反代 `X-Forwarded-For` 陷阱。(d) 已核对:仓库内只有帧口/节点口用 `RootCAs` 拨号,没有 `http.Client` 直连 HTTPS 口并 pin 自产 CA 的路径。(f) 静态托管与 (g) `GET /v1/ca` 未做。**2026-11-02 复核:前端仍未定型** —— `DESIGN-FRONTEND.md` §79 的默认路线是"Web 独立部署 + 后端开 CORS"(已实现),同源 `web_root` 只是 `PLAN-FRONTEND.md` D2 里的备选,由连通性 spike S1 决定;S1 尚无结论,故本项继续挂着,不抢先实现。注意:**同源≠同机** —— 静态文件在 443、API 在 8443 仍是跨源;真同源必须由 imtreed 单端口同时发静态与 `/v1`。
- **#11 HTTP 续期(已实现)**:`POST /v1/token/refresh`(refresh 换新对),**只轮换凭证、不登记设备**,因此不会触发同 device_id 顶号踢掉在线 WS 连接;旧 refresh 重放按 TV-07 吊销全部会话。单测钉住「续期后该设备 superseded 计数为 0」。

## 执行顺序与验收(本批)
1. 文档:API.md 补 §1.7-§1.11 与 CORS 配置节;ERRORS.md 同步;PROTOCOL.md 补 G-10/G-11/G-13 三处口径
2. 代码批 A:控制面(决定 1 + 决定 2 + logout)
3. 代码批 B:CORS + WS Origin 白名单(配置 `http.allowed_origins`)
4. 代码批 C:`pkg/imtreeclient` 迁移 + StateStore + 稳定 device_id
5. 验收:`go build ./... && go vet ./... && go test ./... -count=1` 全绿 + 本文件末尾四条前端验收脚本化(两账号建群/重启免 L1/Origin 白名单)

**未纳入本批(留 TASKS.md 待办)**:G-4 群名、G-5 SVC_LIST 入口、G-6 对端已读、G-8 current 标记、G-9 备选方案、G-14/G-16/G-17 三个确认项、E-4 事件化细节、E-5/E-6/E-7/E-8。
