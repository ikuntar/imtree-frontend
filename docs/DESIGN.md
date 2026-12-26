# imtree 核心设计(会话共识冻结版)

状态:2026-10-12 · 核心设计冻结,细节见 OPEN-QUESTIONS.md(多方验证中)

## 1. 产品定义
- 用户与场景(默认假设):熟人/小团队多用户,自建服务器,邀请制;主力端安卓手机 + PC
- 非目标(明示不做):后台推送、E2EE、音视频、公开注册、跨云消息联邦、服务端全文搜索(客户端本地搜)
- 无推送的体验边界:打开客户端才收消息,靠重连补拉兜底

## 2. 交互效率判据(可验收)
- 发送动作 ≤2 次交互;键盘优先;UI 去填充靠结构、固定 chrome
- 消息到达 <500ms(公网端到端);断网进发送队列、联网自动补发
- 共享目录 = 挂载体验:出现在目录树,点开即用

## 3. 三平面架构
| 平面 | 位置 | 职责 | 语义 |
|---|---|---|---|
| 消息 | 云节点 | 账号/会话/消息/回执/未读 | 会话语义,单一真相 |
| 存储(云盘) | 云节点 | 落盘持久文件 | 有状态,分片续传 |
| 流经(服务代理/转发) | 局域网节点+云网关 | 任意服务转发/代理 | 无状态流经,不落盘 |

角色:
- 云节点(树根):唯一消息存储、云盘、服务网关、跨局域网转发中枢、节点证书签发
- 局域网资源节点:只做资源共享代理和转发;宿主共享目录;出站长连接(隧道)接入;不存消息
- 客户端:网页(控制面 + HTTP/云盘数据面)、小客户端(通用数据面)、WireGuard 轮廓(手机/整机)

局部性原则:用户与资源同局域网 → 优先经节点 LAN 转发入口(2026-12-24:云端鉴权、数据不过云)或既有 opt-in 直传,否则经云端转发(流式,不落盘)。
局域网断网:内部共享照常(设计内行为),对外不可用。

## 4. 文件双模式
- 共享目录(流经平面):WebDAV over HTTPS 挂载;隧道建立→注册→自动出现;**不自动同步**;
  读=穿透宿主(可临时缓存、不承诺一致性),写=直落宿主(临时文件+原子替换);ACL=会话/群组
  协议只宣告 DAV Class 1+Range GET+If-Match/ETag(不实现锁,规避 Office/davfs2 锁坑);大文件分流:50MB~4GB 走云盘分片协议而非挂载,>4GB 仅共享目录流式读(云盘硬顶 4GB)
- 云盘(存储平面):存云端;initiate/分片 PUT/complete + sha256 校验;
  单文件默认 100MB、每用户配额、未挂接文件 GC;下载鉴权=会话成员资格

## 5. 服务转发消费模型(已拍板)
1. 网页:控制面(登录/ACL/发口令,文本+二维码)+ HTTP 服务七层代理、云盘数据面
2. 小客户端(Go 单文件):贴口令 → 统一协议 → 拆流 → 本地端口(默认仅绑 127.0.0.1),启动打印映射表
3. WireGuard 轮廓:opt-in 进阶形态(独占 VPN 槽+常驻通知+用户态耗电),不做默认;手机默认=原生 APK 小客户端(FGS 常驻,绑 127.0.0.1);Termux 仅高级用户文档(Q7 裁决)
4. 裸公网端口:基本不做;仅游戏服类显式"低安全模式"(IP 白名单+短时开启)

## 6. 安全模型与不变量
- 传输 TLS 1.3;**不做 E2EE**(明示:服务器可见消息/云盘明文);四层透传流(SSH 等自带加密)保持端到端加密
- 不变量:**网关 = 鉴权 + 限速 + 透传,禁止解析内层协议(哑管道)**;协议终结模块白名单制基本废弃
- 后端服务保留自身认证(纵深防御),不许把安全全押网关
- 委托凭证:签名(user, scope, exp, jti),时效 15min~2h,可撤销(jti 黑名单);
  **首次使用绑定客户端临时公钥**,此后凭证只认该设备(泄露止血)
- 节点认证:云端签发节点证书;假节点注册为明示攻击面,需证书+审计
- 滥用控制:登录/发消息/上传/连接分项限速;访问审计日志(who/what/when);fail2ban 仅兜底
- 部署:systemd 低权用户 + 加固项(照 Gokapi 模式)

残余攻击面(防不住,明示):凭证被偷后时效内被用、网关/后端 0day、云主机被入侵、
七层代理处明文可见、元数据(谁/何时/多大)不防护。

## 7. 数据模型(15 表 + 运行期 2 表:auth 层 l1_codes/issued_tokens,共 17,见 db/schema.sql)
users(id,name,email,pass_hash) · email_codes(id,email,user_id,purpose,code_hash,salt,attempts,max_attempts,expires_at,consumed_at,created_at) · devices(id,user_id,token_hash,last_seen,ua) ·
conversations(id,type[p2p|grp],seq) · conversation_members(conv_id,user_id,role,last_read_seq) ·
messages(conv_id,seq,sender_id,client_msg_id,body,head) PK(conv_id,seq) ·
files(id,owner_id,conv_id,size,sha256,path,status) · file_chunks(file_id,idx,size,hash) ·
nodes(id,name,addr,tunnel_status,pubkey) · shares(id,node_id,name,path,mode[dir|cloud],bind_conv) ·
services(id,node_id,name,proto[tcp|udp|http],local_addr,bind_conv) ·
grants(id,principal,resource,perm,exp,jti) · audit_log(id,ts,actor,action,target) ·
system_settings(key,value_json,updated_by,updated_at) · mail_send_log(id,day_utc,email,purpose,invite_hash,status,created_at)

判定点 → 消费者:
- conv 内 seq(事务内递增)→ 补拉空洞检测、未读、回执游标(三路共用一个真相)
- client_msg_id 唯一索引 → 客户端重试去重
- 内存 presence → 直推/只落库、typing、在线展示
- last_read_seq → 未读数、对方"已读"
- 资源→节点定位 → 挂载发现、传输路由
- 同局域网判定(三段式:候选提示→实测探测→中继永久兜底;缓存 TTL+网络切换作废;直传用节点通告的 LAN 私网地址) → 直连短路 vs 云端转发
- grants 验签 → 挂载/下载/服务连接放行

## 8. 已决事项表(默认值,可整体否决)
| 项 | 默认 |
|---|---|
| 账号来源 | 邀请制,管理员发邀请码;**注册只经邀请码**(码 + 用户名 + 口令,2026-10-21 拍板:G-16 移除纯核销模式);管理员直建号是管理手段、bootstrap 只用于首管理员 |
| 账号登录与邮箱验证(2026-12-19 拍板) | 密码登录支持 `users.name`(唯一且禁 `@`)/ `users.id` / `users.email`(小写规范、部分唯一索引 `ux_users_email`);邮箱+验证码登录走 `POST /v1/auth/email-code` + 帧面 `AUTH(method="email_code")`(只增可选字段,保持协议 v1 兼容);修改密码支持「旧口令」或「绑定邮箱验证码」互斥二选一,成功后除当前设备外全端下线;首次绑定邮箱需「当前口令 + 新邮箱验证码」,修改邮箱支持「当前口令」或「原邮箱验证码」二选一 + 必验「新邮箱验证码」,改绑成功后作废未用验证码并除当前设备外全端下线;邀请注册邮箱选填(填了必验 `purpose="register"` 验证码);不做独立未登录忘记密码入口;SMTP 走标准库 `net/smtp`(支持 465 隐式 TLS / 587 STARTTLS,开发可选 `provider="log"`);软件未发布不考虑存量用户迁移 |
| 邮件管理配置与防刷日限(2026-12-21 拍板) | 管理面在线配置(`GET/PUT/DELETE /v1/admin/mail` + `POST /v1/admin/mail/test`):SMTP 密码经 `<DataDir>/pki/settings.key`(0600)AES-256-GCM 加密存 `system_settings` 表,热切换 `mail.Sender` 无需重启;优先级 DB 动态配置 > 环境变量 > `config.json` > 默认值(`DELETE /v1/admin/mail` 可恢复启动配置);邮箱域名有效性预检:对新目标邮箱发码(`register`/`bind_email`/`change_email_new`)在 `provider="smtp"` 且 `mx_check=true` 时执行 DNS MX(无 MX 回落 A/AAAA、拒 RFC 7505 Null MX `0 .`)预检,2s 超时 + 内存 TTL 缓存,瞬时 DNS 故障 fail-open,`provider="log"` 自动跳过;四层持久化防刷配额(`mail_send_log` 按 UTC 自然日计数):全局日上限默认 200、软阈值默认 80%(触发后自动暂停未登录 `login` 验证码,保留注册/改密/换绑)、单邮箱日上限默认 10、单未核销邀请码累计发码上限默认 5;发信失败自动释放配额并回滚本次 60s 冷却;管理员可开关「邮箱验证码登录」(`login_code_enabled`,默认 true),关闭时同时拒绝 HTTP `POST /v1/auth/email-code(purpose=login)` 与帧面 `AUTH(method=email_code)`;运维面 `/metrics` 暴露邮件发信计数、日用量占比、配额拦截与 MX 校验指标并接入 `deploy/monitoring/alerts.yml` |
| 服务互信与分享(2026-10-17 用户拍板) | **互信与否由用户自行控制,系统不做默认**:服务属主可把服务「转发到群/会话」,该会话全体成员即有权使用(入群生效、退群失效、撤销即止,持久至撤销);也可单独授权某人(2h 限时)。系统默认=属主独享,分享是用户动作 |
| 设备访问控制(2026-10-17 用户拍板) | **仅账号层够用**:设备列表/单设备吊销/改密全端下线;授权绑设备、设备白名单**不做**(grant cnf 机制保留为预留,不接通设备公钥) |
| 群上限 | 50 人 |
| 历史消息 | 永久保留;**管理员"删除"= 撤回(墓碑,内容不可读、行与 seq 保留)**,不物理删行——物理删会毁掉补拉空洞检测与审计追溯(Q12) |
| 消息排序 | 只认 seq,时间戳以服务器为准 |
| 幂等窗口 | client_msg_id 保留 30 天 |
| 消息不可编辑/撤回(2026-12-24 更新) | **编辑已移除**(2026-12-24 拍板,发送后消息不可修改;kind=edit 从协议词表删除 → ERR_BAD_FRAME);撤回=原地墓碑(作者 120s 窗口 / 管理员不限时,其余 403);机制沿用协议 v1 冻结语义,无新帧型;DB edited_at/edit_count 列保留历史兼容恒 NULL/0 |
| typing/在线状态 | 二期顺手做(内存 presence) |
| 跨局域网取文件 | 流式转发不落盘 |
| 挂载缓存 | 默认无缓存(纯穿透) |
| 消息跨节点 | 不做;消息只存云节点 |
| UDP 服务 | 支持转发;不支持组播/广播 |
| 云盘单文件上限 | 默认 100MB、管理员可调、硬顶 4GB;>4GB 仅共享目录流式(Gokapi 磁盘炸弹教训 × Q1 WebClient 坑 合成裁决,v1.0 勘误) |
| 加密 | TLS 1.3,证书由 imtree 自产 CA 签发(免购买/免域名/免权威 CA);自有客户端配对时钉公钥指纹(TOFU+口令带外验证),第三方客户端配对装根 CA;不做 E2EE;静态加密不做 |
| 根 CA 私钥存放 | 与服务进程同机(自建单机取舍,2026-10-16 文档化):主机被入侵则 PKI 根失守(已在残余攻击面);缓解=私钥文件 0600+低权用户读、叶证书 397 天自动换发泄洪、根 10 年轮换;**不**做 HSM/离线根(超出熟人自建场景成本) |
| 管理端能力(2026-10-23 设计稿) | 薄治理四原则(薄/留痕/幂等不泄露/防自锁);三条授权轴(系统角色 / 群内角色 / 资源属主)互不越界;v1 = 只读三表 + 停用/恢复/改角色/重置口令/踢线,不做删号、解散群、代发消息、impersonation、全站搜索。详见 `docs/ADMIN-DESIGN.md` |
| 监听绑定(Q7) | 默认 127.0.0.1:8443 仅回环;部署对外监听须显式配置 listen_addr(2026-10-16 拍板,替代「默认 :8443 全网卡」)。引擎映射端口默认绑回环;2026-12-12 起 Android 引擎可显式 opt-in 绑 0.0.0.0(界面开关默认关、显示局域网地址并提示风险),桌面/CLI 默认路径不变。**安卓没有按 App 隔离回环 —— 回环映射期间同机任何 App 都能连该端口**(2026-10-22 明示;对策=随机端口/用完即关/界面提示) |
| 浏览器信任路径 | 主路径=装根 CA 藏进配对动作(注意 Firefox 单独信任库、iOS 手动启用完全信任、证书含 IP SAN/serverAuth);兜底=页面自建应用层加密(WebCrypto,自举边界明示);小客户端/agent 永远 pinning(rclone --ca、curl --cacert 等按客户端配置);"忽略证书警告"仅列最低档应急(只防被动窃听,防不了中间人) |
| 并发写共享目录 | 后写覆盖(last-writer-wins),不锁——"不自动同步/不承诺一致"的既定代价 |
| 具体参数 | Q4-Q16 调研拍板值见 docs/PARAMS.md(传输治理/UDP/平台/SQLite/水位备份/消息 schema/文件状态机/同步/审计/邀请/agent/SVC_LIST) |
| 委托凭证 | 两段式:L1 一次性核销码(Crockford base32 ≈130bit,存 code_hash,15min~2h)+ L2 绑定长会话凭证;格式 JWT(钉死 EdDSA)或 PASETO v4.public;首用绑设备公钥(cnf+proof,DPoP 式);jti 黑名单有界+短时效自愈 |
| 前端契约:会话/用户目录(2026-10-21 拍板) | G-1~G-3 走 HTTP 控制面(`GET /v1/convs`、`GET /v1/me`、`GET /v1/users`、`POST /v1/convs`),不扩帧;p2p 建会话幂等(同两人一条);"被拉进新群"不设事件,约定重连/打开列表时重拉;未读= max_seq−last_read_seq 由客户端算。详见 docs/BACKEND-GAPS.md 第三部分 |
| L1 签发权(2026-10-21 拍板) | 任意登录用户可自助签发,但 `user_id` 只能是本人(admin 可指定他人);引擎必须用独立 device_id 与独立 L2 会话,**不与聊天会话共用 refresh**(共用触发 TV-07 全端吊销) |
| Web 七层代理 | Web 前端不承载 `/proxy/*`(纯网页用户无转发能力);转发/挂载只存在于装了原生引擎的机器;/proxy 保持 Bearer 头供脚本与原生客户端 |
| 引擎库化(2026-10-21/22 拍板) | `internal/clid` → `pkg/imtreeclient`(StateStore/运行期映射/结构化事件/daemon 守护模式);**module 路径不改**(2026-10-22 定档:自用,前端 go.work+replace,tag 锁版本;需外地 go get 时再做全局改名)。pkg 在仓库根下可 import `internal/*`,故 frame/auth/pki 不迁移 |
| 撤回权限(2026-10-21 拍板,G-14;2026-12-24 编辑移除) | 撤回=作者或管理员;**作者撤回窗口 120 秒**,管理员不受窗口限制(治理动作落审计);**消息不可编辑**(发送后仅可撤回,原「编辑仅作者」已废止);机制沿用 PROTOCOL §4.3 墓碑原地更新 |
| LAN 节点转发(2026-12-24 拍板) | 同局域网客户端优先走**节点 LAN 转发入口**,不直接暴露服务端口:`STREAM_OPEN(lan_relay=true)` 云端照常 `canConnect`/scope/服务存活判定;节点启用了 `lan_relay` 时云端**不开云端流、不占并发槽**,回 ACK `{transport:"lan_relay", relay_addr, ticket, node_id, expires_at}`(一次性内存 ticket,TTL 15s,绑定 uid/设备/节点/服务);客户端与节点 TLS1.3(根 CA + ServerName=`node_id`,节点持 ServerAuth-only CN/DNS SAN=node_id 证书)握手后发 ticket,节点经已有节点证书隧道 `LAN_AUTH_REQ(0x92)` 给云端原子消费并**重新**验服务/属主/canConnect 后回 `LAN_AUTH_RESP(0x93)`;节点仅拨 `services[service_id]` 的本地 TCP(非 UDP)并双向透传;任何 LAN 失败且未转发业务字节则回落普通 `STREAM_OPEN` 云端 relay(永久兜底),已开始数据不中途迁移。节点入口默认关闭,显式配置 `lan_relay`;数据不过云故无云端逐字节限速/实时断流,节点按本地并发上限执行,云端在 LAN_AUTH_REQ 核验时留开流审计(不报字节用量);旧 `svc_lan_map` 直连是另一 opt-in 模式,不复用字段语义 |
| 应用内嵌节点自助注册(2026-12-24 拍板,修正版) | App 内配置服务/共享目录的前提:`POST /v1/nodes/enroll` 用 L2 提交本机 **Ed25519 CSR**(私钥不出 App;Android 10 无原生 Keystore Ed25519,采用 App 侧 DPAPI/Keystore AES 信封加密)领 ClientAuth-only 叶,服务端统一分配 `app-<16hex>` 节点 ID(≤59 字节、禁抢内置/静态节点),`nodes` v18 增 `enrollment_source/enrolled_by/revoked_at/revoked_by/lan_cert_*` 并保留墓碑禁止物理删行;续期替换 `cert_serial` 后旧证失效;`AUTH(node_cert)`/`SVC_REG` 对自助节点强校验未吊销、当前证书序列号、属主未停用且 `SVC_REG.owner` 等于绑定账号(不符拒绝+审计),旧静态/内置节点豁免;吊销同事务软摘服务/删共享/撤 grants/temp_shares 并踢隧道、清注册表与 LAN 票据;服务注册表展示名不再作全局唯一键,App 服务/共享 ID 带节点前缀(`share:<node_id>:<name>`);后端提供 `pkg/nodecore` 公开封装(内存凭据、状态/致命错误、多共享目录 WebDAV),`cmd/imtree-node` 共用;Android SAF 目录选择仍为前端待办 |
| 服务绑群(2026-10-22 拍板,协议 v1.1) | 服务可绑定会话(`SvcEntry.bind_conv`,可选字段,旧节点字节不变);该会话成员即可连接(SVC_LIST/STREAM_OPEN/代理同口径,退群即失效);绑定会话不存在时注册照常成功、绑定丢弃 |
| 内置资源节点(2026-12-23 默认;2026-12-24 归属修正) | 同机部署在 imtreed `config.json` 增 `node` 节:进程内起 `noded.NodeCore`,自动签发节点客户端证书(CN=node.id),经本机 `node_addr` mTLS + 标准 `SVC_REG` 注册(复用 `internal/noded`/`internal/services`/`internal/sharewebdav`,不直写注册表);**节点身份=证书(AUTH method=node_cert,主体 node:<id>),不建节点账号/口令**;资源属主=真实账号(`node.owner` id/用户名,缺省首个活跃 admin),经 `SVC_REG.owner` 解析落 `services.registered_by`/`shares.owner_id`/`nodes.owner_id`(migration v17);`services`/`shares`/`webdav`(默认仅回环)按节点配置语义;`svc_lan_map` 按服务 opt-in 直传(不配=relay,同机中继仅本机回环一跳);同局域网直传仍须本地服务真的监听 LAN 地址且显式 opt-in;远程局域网主机仍用独立 `imtree-node`+`node.json`(同样用 `owner` 与节点证书,不用节点账号),不做云端在线编辑节点本机路径/证书 |
| 用户名唯一(2026-10-21 拍板,G-17) | `users.name` 加 UNIQUE;建号/邀请核销重名 → 409 `ERR_CONFLICT`;存量库重名时拒绝启动并点名(改名后重启) |
| 隧道复用 | yamux v0.1.2 over TLS1.3,显式配置(KeepAlive 15-30s/流窗口分级/流 deadline);bulk 与交互分两条 TCP;Transport 接口首字节协商预留 QUIC(quic-go 二期,需 Go≥1.24,300ms 回退) |
| 共享目录挂载 | WebDAV 仅 Class 1+Range+ETag(不宣告锁);Windows=小客户端内置挂载为主、WebClient 映射为 fallback(.reg 包);安卓=App 内 SAF DocumentsProvider;imtree 根 CA 配对时装入系统信任根 |
| HTTP/2 | 仅网页控制面/云盘数据面,不做隧道 mux |
| 产品级升级 Phase 1–3(2026-12-25;审计修复口径 2026-12-26) | ①云盘常驻 `pin` 豁免 48h GC;`copy` 优先硬链(零磁盘增长、写保护档允许),回退拷贝前查水位,副本按 `expect_message` 30 天 hold 并异步生成缩略图;②自助找回密码 `reset_password` 验证码绕过软降级但只占全局硬顶,`password-reset` 成功吊销全部凭证并作废未用 `email_codes`/`l1_codes`;邮箱登录 80% 软阈值只统计 `login` 用途;③群治理 owner/admin/member + `role`/`transfer`,帧面 GRP_ADD 放宽 owner|admin、GRP_KICK 层级化,授权判定与成员写入同事务(GRP_ADD/KICK/LEAVE),群主退群在本事务内拒;④扫码临时登录(90s 单次、2h 硬上限、session_max_exp 继承、受限会话不可签 L1/不可批准新扫码、`device_id` 服务端生成、限速按端点分档);⑤wake-only 离线推送(webpush/unifiedpush/webhook,VAPID ES256,RFC 8291 加密,SSRF 黑名单含 IPv6 隧道,订阅 20 上限单事务校验,关停取消在途、单订阅独立超时,消息热路径异步扇出并仅通知有订阅者);⑥管理台概览(disk 序列化 level、单 SQL 聚合+5s 缓存、错误显式)与 `PUT quota`(缺字段/非法/超限 400、null 恢复默认、审计旧值);⑦`web_dir` 启动校验、`/assets/*` 缺失 404、拒点文件/越界符号链接;`allowed_origins` 启动归一化校验、显式列表不回退同源;⑧QR 契约补全(桌面确认 `user_id`、手机确认设备信息、docs/ERRORS 补齐,`ERR_QR_INVALID`;`X-QR-Poll-Secret` CORS)。详见 docs/API.md结尾、PROTOCOL.md §4、PARAMS.md、RUNBOOK.md |
| 流级缓冲与流控(H-4 裁决,2026-12-10) | 流级缓冲按字节有界(4MiB/流),溢出只关该流,不阻塞会话读循环;真正的流级信用窗口留待协议 v1.1 |

## 9. 验收标准
1. 协议一致性测试全过(PROTOCOL.md 测试向量)
2. 三条端到端旅程:①双人聊天+杀进程重连补拉 ②云盘发文件(断点续传) ③共享目录挂载+跨局域网取文件
3. 安全底线复测:限速生效、口令过期/设备绑定生效、审计日志可查
4. 控制面契约验收:`scripts/e2e/contract_controlplane.py`(会话/用户目录/L1 自助/登出/邀请注册/CORS 相关接口)
5. 引擎验收:`scripts/e2e/restart_engine.py`(重启免新 L1)+ `scripts/e2e/daemon_smoke.py`(守护模式 status/services/map/unmap/stop)
