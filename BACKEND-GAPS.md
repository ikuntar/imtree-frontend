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
- G-1~G-3:用两个普通账号,不借助管理员,完成"建群→拉人→互发→杀进程重连补拉"。
- G-7:独立 Origin 的页面可 fetch `/v1/*`、`/files/*` 并建立 wss;未列入白名单的 Origin 被拒。
