# imtree 已决参数(Q4-Q16 一般解调研拍板,2026-10-12)

> 依据:5 路子代理调研(NIST/RFC/SQLite 官方/Matrix/Slack/Telegram/Discord/Discourse/frp/Tailscale/ZeroTier 源码与文档,详单见调研报告)。
> 原则:技术选型性能优先,安全/正确性不妥协。本文件为拍板值,可整体否决。

## 传输治理(Q4/Q15)
- 路由:跨局域网取文件=流式不落盘;显式落盘仅 3 触发:用户选"经云盘发送"、>4GB 引导、接收方"保存副本";全部走云盘分片协议,网关不建 temp 缓冲
- 云盘分片:8MB/片,每上传并发 2-4 片;流式路径 idle 60s + 绝对 deadline=size÷512KB/s
- 三层令牌桶(云网关侧,`x/time/rate` 包装 Reader/Writer,burst 64KB):
  L1 单 bulk 流 1MB/s;L2 单用户 bulk 聚合 2MB/s(key=user,防多分片绕过);L3 全节点 bulk 总额=出口标称×80%(留 20% 给交互+ACK;落地=config.BWLimit.NodeBulkBps,默认 10MB/s 占位,部署须按出口标称 80% 配);交互面(消息/控制)不限字节
- 并发:每用户 in-flight bulk ≤3(FIFO 排队,队列≤20,满拒并回队列位置);每节点中继流 ≤8;预估排队 >10min 提示改走云盘
- 连接生命周期(2026-10-16 整改批次2 拍板):会话发送队列上限 256 帧或 8MiB(先到者,超限回 ERR_QUEUE_FULL 后真断连);写 deadline 30s/帧;服务端主动心跳 interval 15s,连续 3 周期无入站/无 PONG → 先 CLOSE(ERR_STREAM_TIMEOUT) 再拆连接;读 deadline=3×interval(防 slowloris);并发连接上限 MaxConns 1024 / PerIPConns 64(0=不限,config 可调)
- 文件 GC/备份参数(2026-10-17 魔法数字收敛):Files.HoldDays 30(幂等 hold)/UploadGraceHours 24/ReadyGraceHours 48/GCTickSeconds 3600;Backup.EveryHours 24/KeepCopies 7(均为 config 字段,0=默认)
- 体验锚点:10Mbps 独享 100MB≈1.8min;3 并发各≈4.9min 且消息延迟不受影响

## 网络判定与 UDP(Q5/Q6)
- 同网判定三段式(替代静态判定):①网段+源 IP 只做候选提示,资源节点上报 LAN 私网地址;②直传前实测探测(RTT 阈值),失败即走云端;③直连带 deadline+自动降级+冷却重试,**云端转发永久可用**;判定缓存带 TTL,网络切换事件作废
- 同网直传必须用节点通告的 LAN 私网地址(防 hairpin NAT 回环坑)
- UDP 转发:客户端 4-tuple 伪连接表;30s 空闲回收;单包上限 65535B(超 MTU 不分片即丢);背压满丢不阻塞;回程源校验(RFC 9298),禁转发 localhost/link-local/多播/广播/自身;**回程目标允许被认证包迁移**(mosh 语义;验收:mosh 切网零中断)
- UDP 流单独低优先级带宽档,防被 bulk 饿死

## 平台(Q7)
- 手机默认=原生 APK 小客户端(Go 核 + foreground service specialUse,绑定 127.0.0.1);targetSdk 37 前评估 ACCESS_LOCAL_NETWORK;Termux 仅入高级用户文档
- 监听绑定(Q7/H-3):`listen_addr`(默认 `127.0.0.1:8443`)、`frame_addr`(默认 `127.0.0.1:8444`)、`node_addr`(默认 `127.0.0.1:8445`)默认均仅绑回环地址;可通过 config JSON 或环境变量 `IMTREE_LISTEN_ADDR`/`IMTREE_FRAME_ADDR`/`IMTREE_NODE_ADDR` 覆盖
- WireGuard 轮廓=opt-in 进阶(独占 VPN 槽+常驻通知+用户态耗电),不做默认
- 验收:息屏 30min 后跨 LAN 直传/云转发各一次皆通

## 存储(Q8)
- PRAGMA:journal_mode=WAL; synchronous=NORMAL; busy_timeout=5000; journal_size_limit=64MB; page_size=4096;凌晨 wal_checkpoint(TRUNCATE),每周 integrity_check
- 写路径:应用内单写连接+写队列串行化(单 writer goroutine);读连接池
- PG 迁移触发点(命中任一评估,命中两条执行):①BUSY(5s 未消)>0.1% 且连续 2 周升 ②消息 p99>400ms 归因写锁 ③库文件>8GB ④需第二进程写 ⑤持续 >100 写/s
- 上线前真机 `fio 4k randwrite` 重估(云盘 IOPS 可能缩 1-2 个量级)

## 磁盘水位与备份(Q14)
- 预算(36G):OS+二进制 4G|消息库≤2G|审计 1G|云盘≤12G(用户默认 2G/人)|余量≥4G;稳态≤75%
- 水位:75% 提示;85%(或<4G)预测告警(avail 斜率推 <48h 写满即通知);90%(或<2G)写满保护——云盘 initiate/WebDAV PUT/MKCOL/COPY/MOVE 按 Content-Length 预检,不足一律 507;审计降级只记鉴权;**消息写入永不拒**;96%(<1G)紧急回收(未挂接 GC 提前/缓存清空)+云盘只读横幅
- 备份全部离场(同盘备份不算备份):每日 `VACUUM INTO`→gzip→加密→第二目标(留 30 日+12 周);restic 增量每日+append-only 仓+每周 `check --read-data-subset=10%`;manifest 对账(DB 快照点+files 摘要);每月 test-restore 脚本、每季度完整演练(RTO<1h/RPO≤24h);"没演练过的备份视为不存在"

## 消息 schema(Q12)
- messages 增列:`kind`(text|image|file|audio|video|revoke;`edit` 已于 2026-12-24 移除,DDL CHECK 保留兼容旧库);`body`≤4000 rune(超长拒收不拆分);`attachments` JSON 数组≤8 项 `[{file_id,kind,name,mime,size,w?,h?,dur?,thumb_*?}]`;整条消息落库≤64KB
- **消息不可编辑(2026-12-24 拍板)**:发送后不可修改,仅可撤回;`edited_at`/`edit_count` 列保留历史兼容(新行恒 NULL/0);撤回=原地 kind=revoke+清空 body/attachments,**保留 seq 墓碑行,禁止物理删行**(否则补拉空洞检测/游标全崩)
- 撤回权限与时限(G-14,2026-10-21 拍板):撤回=作者或管理员;**作者撤回窗口 120 秒**,管理员不受窗口限制(治理动作落审计)
- 撤回窗口可配:`config.tokens.retract_window`(缺省 `120s`;≤0 用协议缺省 120s)。窗口从消息 `created_at` 起算,服务端时钟为准
- 服务绑群(协议 v1.1 可选字段):节点侧 `config.node_service_binds`(`imtree-node` 自己的 config 文件键名为 `svc_binds`;`{"node:webdav":"c-xxxx"}`)或环境变量 `IMTREE_SVC_BINDS`(同形 JSON)。`imtree-node` 启动会加载 config 文件(`-config` / `IMTREE_NODE_CONFIG` / 缺省 `$XDG_CONFIG_HOME/imtree/node.json`),取值优先级 **flag > 环境变量 > 文件 > 内置默认**(`svc_binds` 例外:文件非空优先,env 兜底)
- 共享目录声明(`SVC_REG.shares`,只增字段):`imtree-node` config 文件 `shares` 数组,或环境变量 `IMTREE_NODE_SHARES`(同形 JSON,非空即整体覆盖文件值;`[]`=不声明)。元素 `{"name":"docs","path":"/srv/docs","bind_conv":"c-xxxx"}`:`name`=挂载发现展示名(必填,空白视为非法配置,启动报错并指明第几项);`path`=节点宿主路径;`bind_conv`=可选,绑定的会话 id(空=未挂载,对全体可见)。非法 JSON 与空 name 一律拒启,不静默降级
- 应用自助节点(2026-12-24):`POST /v1/nodes/enroll` / `POST /v1/nodes/{id}/renew` / `DELETE /v1/nodes/{id}` / `GET /v1/nodes`(L2;详见 API.md 端点表与 PROTOCOL §3.3)。约束:每用户活跃自助节点上限 **8**;enroll/renew 按用户+IP 双键复用 `KindLogin` 档防刷;节点 ID 服务端生成 `app-<16位小写hex>`(长度 20≤59,禁止客户端指定/保留字);CSR 仅接受 Ed25519(Android 10 采用 App 侧生成私钥 + DPAPI/Keystore AES 信封加密);`nodes` 迁移 v18 增 `enrollment_source`(默认 static)/`enrolled_by`/`revoked_at`/`revoked_by`/`lan_cert_serial`/`lan_cert_expires_at` 及 owner/cert_serial 索引;吊销只软删保留墓碑(禁物理 DELETE)。
- 节点身份与资源属主(v1.1 只增字段 `SVC_REG.owner`,2026-12-24):节点认证=`AUTH(method=node_cert,device_id=node:<证书CN>)`,仅 mTLS 节点口(:8445)可用,主体 `node:<id>`,不建节点账号/口令。资源属主=真实账号:`SVC_REG.owner`(user id/用户名)解析活跃用户后落 `services.registered_by`/`shares.owner_id`/`nodes.owner_id`(migration v17);node_cert 节点必填(缺/不存在/停用→`ERR_SCOPE_DENIED`);旧 password 节点会话省略时回退会话用户。内置节点 `config.node.owner`(留空=首个活跃 admin);独立 `imtree-node` `-owner`/`IMTREE_NODE_OWNER`/`node.json` `owner` 必填;旧的 `-user`/`-pass`/`IMTREE_NODE_USER`/`IMTREE_NODE_PASS` 已移除
- LAN 节点转发(2026-12-24 拍板,opt-in;PROTOCOL §6.4):node 侧配置 `lan_relay`(内置节点 `config.json` `node.lan_relay:{enabled,listen,advertise}`;独立节点 `lan_relay:{enabled,listen,advertise,cert,key}` 或 `IMTREE_NODE_LAN_RELAY_LISTEN/ADVERTISE/CERT/KEY`),默认关闭。启用时 `listen` 必填;`advertise` 显式或由非通配 listen 推导;证书/私钥必填(内置节点自动签发,独立节点用 `imtree-certgen -server`)。证书=本 CA 签 ServerAuth-only 叶,CN 与 DNS SAN=node_id;非回环 listen 为显式 opt-in。云端内存 ticket TTL **15s**、一次性、上限 4096;节点 LAN 入口并发上限 16;失败回落云端 relay,不做中途迁移;UDP 与 `/proxy/` 不走本模式
- 缩略图:服务端 complete 后异步生成,仅 image 一期(标准库可解码的 jpeg/png/gif);**256/1024 两档 JPEG**;像素上限 32M;EXIF 剥离;`thumbs/<file_id>_<size>.jpg`;不计配额(派生产物);blurhash 不做(预留 info 字段)

## 文件状态机(Q13)
- files.status:`uploading→ready→linked`,`deleted`;**ready→linked 置位与 messages INSERT 同一 SQLite 事务**(单库红利)
- GC 判据:`(ready ∧ 引用 0 ∧ completed_at 超 48h) ∨ (uploading ∧ initiated_at 超 24h)`;分片(session)先删
- outbox 续命:`POST /files/{id}/hold`(或 initiate 带 expect_message=true),hold=30 天(对齐幂等窗),到期自动回 ready;用户可主动 release
- 补发遇"文件已回收"错误码→引导重传,禁止死循环重试;删除先 tombstone 30 天再物理删

## 同步与搜索(Q16)
- 两档:快速档=会话列表+每会话 last_read_seq 往前 200 条;后台全量档=每会话分批 500 条,`sync_state(conv_id,cursor,done)` 断点续拉,INSERT OR IGNORE 幂等
- 本地索引:SQLite FTS5 external-content+触发器增量(中文 trigram tokenizer);墓碑不进索引;覆盖率随同步单调增长
- UI:进度"已同步 N/M(可搜最近 X 天)"、搜索覆盖率诚实披露、"立即同步全部"手动;移动网络默认只拉快速档,全量等 WiFi;全量档可关(仅最近 3 个月,老历史按页拉、拉一条索引一条)

## 审计日志(Q9)
- 分级必录:登录失败/grant 签发撤销/邀请码核销/管理员操作/节点注册摘除;STREAM_OPEN 必录但精简;**不录 DATA 内容**(哑管道原则)
- tamper-evident:seq+prev_hash+entry_hash(SHA-256 哈希链),链头周期签名存独立文件(防末端截断);不宣称 tamper-proof
- 保留:热表 180 天→按月 gzip JSONL 归档 1 年;磁盘预算 1GB(80% 告警,触顶删最旧归档,再触顶只删非安全事件,绝不静默删安全事件);轮转/删除动作本身入审计
- 应用自管轮转(内置定时),不依赖 logrotate

## 邀请(Q10)
- invites(id, code_hash, issuer, max_uses=1, use_count, expires_at=7d, status pending|redeemed|expired|revoked, redeemed_by, created_at, note);码只存哈希
- 核销单事务:`UPDATE … SET status='redeemed' WHERE status='pending' AND use_count<max_uses`,affected=0 即失败(防并发双花)
- 防滥用:注册端点 IP 限流 10/h、连续失败 5 次冷却 15min、每邀请人每周签发配额 5-10;**新账户默认无签发权**(仅管理员);一键 revoke;inviter→invitee 全链入审计

## 凭证与 PKI 参数(L2/CA,2026-10-12 拍板)
- L2 长会话凭证(人用):access 2h + refresh 7d 滑动续期(每次使用续期,累计 30 天强制重登);refresh 轮换即旧失效,
  **旧 refresh 重用=泄露信号→吊销该用户全部会话**;改密/登出/管理员吊销→jti 黑名单+devices.token_hash 删除
- L1 口令维持 15min~2h;agent TTL≤1h(见前节)
- PKI:根 CA=Ed25519、10 年、离线保存;**客户端 pin 根 CA 的 SPKI SHA-256(非叶证书)**,叶证书才能自由轮换
- 叶证书(服务器/节点):Ed25519、397 天(行业上限惯例)、到期前 30 天自动换发;节点吊销=主动不续签(不做 CRL 分发)
- token 签名密钥:Ed25519,轮换=双密钥重叠(签发用新、验签接受新旧至旧过期)

## agent 与服务发现(Q11)
- agent=L2 凭证的 principal 类型,不新建体系:`signed(user, agent_id, scope, exp, jti, cnf)`;每 agent 独立注册/撤销;审计 actor=`user:<id>/agent:<id>`
- scope 词表白名单校验(拒未知):`svc:connect`、`msg:send`、`file:read`、`file:write`、`dav:mount`;禁 admin:*;agent TTL≤1h;jti 黑名单共用;轮换=重走"一次性核销码→首用绑 agent 密钥";限速按 agent_id 独立计
- SVC_LIST JSON:`{svc_schema:1, services:[{id(稳定), name(可弃), node:{id,online,lan}, proto, http_hints?, required_scope, access, direct_hint:lan|relay, limits:{rps,conns}, desc}]}`;
  原则:id 稳定 name 可弃;机器执行字段全在 spec 区且缺省=最安全;desc 等描述永不参与鉴权;经现有会话帧拉取(带 svc_schema 兼容窗),well-known HTTP 二期且必带鉴权

## TLS 外部证书(2026-10-23)
- `tls.cert_file` / `tls.key_file`(`IMTREE_TLS_CERT_FILE` / `IMTREE_TLS_KEY_FILE`):
  只作用于浏览器 HTTPS 口;成对配置,缺一启动失败。热加载靠 `size+mtime` 指纹。
- 帧口/节点口不受影响,永远用自产 CA 叶证书。

## argon2 并发闸(2026-11-02,压测发现)
- argon2id 固定 64 MiB/次(`m=65536`);**同时进行**的哈希/校验限制为 **4 路**(峰值 ~256 MiB),
  其余排队。原因:50 并发登录需要 ~3.2 GiB 瞬时内存,2 vCPU/1.6 GB 的目标机会直接 OOM。
- 部署建议:`GOMEMLIMIT=1.1GiB`(留出系统与页缓存);不要在 2C1.6G 上与反代/隧道抢内存。

## 心跳(§2.3,2026-11-12 补实现约束)
- `heartbeat_interval` = **15s**(服务端下发值优先,客户端不要硬编码);失联判定 = 连续 **3** 个周期
  无入站帧(= 45s)。PING/PONG 必须双向实现:缺一端的后果是会话每 45 秒被拆一次。
- PING/PONG 不受 bulk 限速与背压影响(直接入队)。

## 外键动作:services/shares.bind_conv
- `ON DELETE SET NULL`(2026-11-12 由 CASCADE 收口):删除会话只清 ACL 绑定,不删服务/共享行
  (服务属于节点,不因某个会话消失而消失)。存量库由 `migrateBindConvSetNull` 整表重建迁移。

## 授权 kind(2026-11-15)
- `kind='token'`:短时凭证(L1/分享口令),`exp` 必填并按 2h/3650 天规则夹取;
- `kind='acl'`:长期策略行(目录挂载/服务分享到会话),`exp=0` 表示不自动过期;
  读路径统一 `(kind='acl' OR exp > now)`。撤销仍是显式动作(`revoked=1`),不靠过期隐式失效。

## 邮件与验证码(2026-12-19,`mail` 配置节)
- `mail.provider`:`""`(默认,未启用,邮箱验证码端点回 503 `ERR_MAIL_UNAVAILABLE`)| `smtp` | `log`(开发用,验证码写服务端日志,仍按通道可用处理)。
- SMTP 连接:`mail.host`、`mail.port`、`mail.tls_mode`(`""` 按端口推断:465→`implicit`、587→`starttls`;`implicit`=465 隐式 TLS;`starttls`=587 STARTTLS;`none` 仅允许回环地址/开发,非回环必须带 TLS)、`mail.username`、`mail.password`、`mail.from`、`mail.from_name`;实现走标准库 `net/smtp`,支持 465 隐式 TLS 与 587 STARTTLS。
- 时效与防爆破:`mail.timeout` 默认 `10s`;`mail.code_ttl` 默认 `10m`;`mail.code_cooldown` 默认 `60s`;`mail.max_attempts` 默认 `5`。验证码 6 位数字,库中存 `code_hash` + 独立 `salt`。
- 环境变量:`IMTREE_MAIL_PROVIDER`;SMTP 各项由 `IMTREE_SMTP_*` 覆盖(`IMTREE_SMTP_HOST`、`IMTREE_SMTP_PORT`、`IMTREE_SMTP_TLS_MODE`、`IMTREE_SMTP_USERNAME`、`IMTREE_SMTP_PASSWORD`、`IMTREE_SMTP_FROM`、`IMTREE_SMTP_FROM_NAME` 等)。取值优先级:环境变量 > 配置文件 > 默认。
- 限速档:`KindEmailCode` = **5/小时/邮箱 + 60s 冷却**(超冷却或超小时配额均 429 `ERR_RATE_LIMITED`);`KindEmailCodeIP` = **15/小时/IP**;`POST /v1/email` 绑定/换绑提交复用 `KindLogin` 双键限速(账号 + IP)。
- 配额与开关(2026-12-21 新增):`mail.daily_limit`(默认 `200`,`0`=不限)、`mail.daily_soft_ratio_pct`(默认 `80`,`0`=不软降级,取值 `0..100`)、`mail.per_email_daily_limit`(默认 `10`,`0`=不限)、`mail.per_invite_send_limit`(默认 `5`,`0`=不限;按未核销邀请码跨天累计)、`mail.mx_check`(默认 `true`;仅 `provider="smtp"` 生效,`log` 自动跳过)、`mail.login_code_enabled`(默认 `true`;false 时同时拒 HTTP `login` 发码与帧面 `AUTH(method="email_code")`)。
- 环境变量(2026-12-21 新增):`IMTREE_MAIL_DAILY_LIMIT`、`IMTREE_MAIL_DAILY_SOFT_RATIO_PCT`、`IMTREE_MAIL_PER_EMAIL_DAILY_LIMIT`、`IMTREE_MAIL_PER_INVITE_SEND_LIMIT`、`IMTREE_MAIL_MX_CHECK`、`IMTREE_MAIL_LOGIN_CODE_ENABLED`。
- 配置优先级(2026-12-21):DB 动态配置(`system_settings` 表 `key='mail'`,经 `<DataDir>/pki/settings.key` AES-256-GCM 加密 SMTP 密码)> 环境变量 > `config.json` > 默认值。
- 保留与 GC:`mail_send_log` 由 `PruneExpired` 保留 **30 天**后物理清理。

## 离线唤醒推送与静态托管（2026-12-25；2026-12-26 审计修订）
- `web_dir`（环境变量 `IMTREE_WEB_DIR`）：可选 SPA 静态前端产物目录，仅挂载主 `mux`（绝不挂载 `proxyMux`），带严格安全头与缓存策略。启动时校验必须存在且为目录，否则启动失败；`/assets/*` 缺失返回 404（不回落 index.html）；拒绝点文件/点目录与指向根外的符号链接；`/ws,/healthz,/s,/qr,/v1/,/files/,/proxy/` 为保留前缀。
- `allowed_origins`（顶层键；环境变量 `IMTREE_ALLOWED_ORIGINS`，逗号分隔）：每项须为 `http(s)://host[:port]`（小写归一化、去尾斜；含路径/查询/非法项启动失败）。留空=严格同源（或匹配 `public_url` 的 Origin），`/ws` 拒绝跨站升级；显式列表仅放行命中项（同源也须列入，不回退同源）；`["*"]` 全放行。CORS `Allow-Headers` 含 `X-QR-Poll-Secret`。
- 扫码临时登录限速（按来源 IP）：`KindQRStart` 10/分钟、`KindQRRedeem` 30/分钟、`KindQRStatus` 180/分钟；`/v1/push/test` 按用户 10/分钟（`KindPushTest`）。
- 邮件软降级口径（2026-12-26 修订）：80% 软阈值**只统计 `purpose='login'` 的当日用量**；`reset_password` 绕过软降级但仍占全局日硬顶与单邮箱/单 IP 配额；`change_password/register/...` 不把邮箱验证码登录推过软阈值。
- `push` 配置节（零成本 wake-only，绝不发送消息正文；`enabled=false` 时订阅/测试端点回 400）：
  - `push.enabled`（环境变量 `IMTREE_PUSH_ENABLED`，默认 `false`）
  - `push.subject`（环境变量 `IMTREE_PUSH_SUBJECT`，须为 `mailto:user@domain`（含非空本地部与域名）或 `https://host/...`，默认 `mailto:admin@example.com`）
  - `push.coalesce_seconds`（默认 `5` 秒，按 `(user_id, conv_id)` 合并）
  - `push.max_fails`（默认 `10` 次连续失败自动禁用；404/410 立即删除）
  - `push.timeout_seconds`（默认 `8` 秒；单订阅独立超时，慢端点不影响同批其他订阅）
  - `push.allowed_hosts` / `push.allow_private_webhook_hosts`（默认拦截内网/回环/链路本地/云元数据地址；含 IPv4 保留段 192.0.0.0/24、198.18.0.0/15 与 IPv6 NAT64/6to4 内嵌 IPv4 复用黑名单、Teredo/本地 NAT64 整段拒绝）。
  - 订阅单用户上限 20 在单个事务内校验；订阅密钥（`auth_secret`/`secret_token`）在 DB 中为明文，请按凭据保护 `imtree.db`（备份加密/文件权限）。
- 备份：除 `imtree.db`、`blobs/`、`pki/settings.key` 外，`pki/vapid.key` 与 `pki/token_keys.json` 也必须一并备份，否则既有 Web Push 订阅与节点证书失效。
