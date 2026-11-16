# 前端 → 后端:第三批建议(缺陷 + 前端实现期缺口)

日期:2026-10-22 · 基线:后端 `74ebd82` · 取代前端仓库里的 `BACKEND-BUGS-2026-10-22.md`
惯例同前:文档即契约;每条给证据、期望、验收;**优先级是"前端要做哪个功能就卡在哪"**,不是后端工作量。
本文自包含:后端读它就够。前两批(G/E 系列、第二批 6 条)已全部处置,见后端 `docs/BACKEND-GAPS.md`、`docs/BACKEND-CHANGES-2026-10-22.md`。

## 总览

| # | 优先级 | 条目 | 卡住的前端功能 |
|---|---|---|---|
| 1 | P0 | BUG-EDIT-AUTHZ:编辑落库却回「无权限」(**根因读码推断为漏置 `author=true`**) | 消息编辑 |
| 2 | P1 | BUG-OFFLINE-UPDATE:离线期间的编辑/撤回补拉不到 | 撤回对离线方生效、编辑同步 |
| 3 | P1 | 云盘额度与上限不可见 | 上传前提示、配额条 |
| 4 | P1 | 没有「我的文件」列表与删除 | 云盘页 |
| 5 | P1 | 会话列表缺「我的群角色」 | 群管理按钮显隐(改名/踢人/加人) |
| 6 | P1(自用可降 P3) | 管理端缺读接口(用户/邀请/会话列表、停用账号) | 管理员页 |
| 7 | P2 | 设备列表 `ua` 恒为空 | 「我的设备」页无法区分设备 |
| 8 | P2 | `AUTH_OK.heartbeat_interval` 报 25,实际 15 | 无害,但自相矛盾 |
| 9 | P2 | `sender_id` 两种写法未成文 | 文档卫生 |
| 10 | P1(Web 零操作前提)+ P2 | HTTPS 口加载外部证书并热加载(ECS 公网 IP 证书);根 CA 发现入口 | Web 不装 CA 就能访问 |
| 11 | P1(待 spike 证实) | 已鉴权连接内无法续期 access(HTTP 面 2h 后 401) | 长开标签页的云盘/控制面请求 |
| 12 | P2 | `tokens.access_ttl` 配置字段**没有接线**(改了不生效) | 联调/运维都无法调短 access 有效期 |

---

## 1. BUG-EDIT-AUTHZ(P0):编辑已落库,客户端却收到 `ERR_SCOPE_DENIED`

**现象**:作者编辑自己的消息 → 数据库里正文、`edited_at`、`edit_count` 都已更新,**应答却是 `ERR_SCOPE_DENIED`「仅原发送者可编辑该消息」**。
后果:用户看到"编辑失败"但内容其实改了;重试会再次计数;其他在线成员**不会**收到重投(handler 在回错后 return)。

**证据**(2026-10-22 在 `74ebd82` 重跑,单链路,`workspace/verify/diag_sender.py`):
```
edit rid 3
  收到帧 type=0x03 {"code":"ERR_SCOPE_DENIED", ... "rid_ref":3, "retryable":false}
DB after edit: [(1, 'u-alice', '改后', 1792664199455, 1), (2, 'u-bob', 'bob 发的', None, 0)]
```

**根因(读码推断,尚未在副本上跑修复验证,请以后端复测为准;修正了前端此前的猜测)**:`internal/store/messages.go` 的 `EditMessage`
签名是命名返回值 `(found, author bool, editCount int64, err error)`:
- 通过"存在性"检查后只执行了 `found = true`;
- 通过"作者比对"后**没有 `author = true`**;
- 唯一对 `author` 的赋值是 `RowsAffected()==0` 时的 `found, author = true, false`;
- 末尾 `return found, author, editCount, nil` → `author` 永远是零值 `false`。

于是 UPDATE 照常执行(落库成功),`internal/api/handlers.go:151` 的 `if !author` 必然命中,回 `ERR_SCOPE_DENIED` 并 return,后面的 MSG_ACK 与重投永远走不到。
(前端此前怀疑 `RowsAffected` 误判,不对:UPDATE 确实影响了 1 行。)

**修复**:在作者比对通过之后补一行 `author = true`(其余逻辑不动)。

**为什么单测没拦住**:`internal/api` 的测试用 `stubStore`(`api_test.go:315`),不经过真实 SQL 层;`internal/store` 层看起来没有"作者编辑成功"的正向断言。

**期望行为**:
- 作者编辑 → `MSG_ACK(seq=目标 seq, status=ok)`,并向其他在线成员重投 `MSG(kind=edit, seq, body)`;
- 非作者/系统消息 → `ERR_SCOPE_DENIED`;目标不存在 → `ERR_MSG_NOT_FOUND`(这两种现状正确,别改坏)。

**验收**:
1. `internal/store` 加两条用例:作者编辑返回 `(found=true, author=true, count=1)`;他人编辑返回 `(true, false, 0)` 且**库内正文未变**。
2. `scripts/e2e` 加一例:作者编辑 → ACK;他人编辑 → `ERR_SCOPE_DENIED`;编辑后 PULL 拿到新正文且 `head.edited_at` 存在;对端在线连接收到 `kind=edit` 重投。
3. 前端集成测试里已有"编辑"断言挂着 SKIP(`packages/core-ts/test/integration.ts`),修好后跑 `npm run e2e` 会自动转强断言。

**顺带自查同类**:凡是"命名返回值 + 分支提前 `return nil`"的鉴权函数,都值得扫一遍有没有漏置位(撤回路径 `RevokeTarget` 的授权在别处判,实测正常)。

---

## 2. BUG-OFFLINE-UPDATE(P1):离线期间的编辑/撤回,补拉永远拿不到

**现象**:`PULL` 只返回 `since_seq < seq ≤ since_seq+limit` 的区间(PROTOCOL §4.4);编辑/撤回是**原地更新旧 seq**、不产生新 seq。
离线期间别人撤回/编辑了你已经拉过的旧消息 → 你重连补拉得到 0 条,**本地永远保留原文**,没有任何提示。

**证据**(2026-10-22 重跑,`workspace/verify/probe_offline_revoke.py`):
```
alice 首拉: [(1, 'text', '要撤回的')] max_seq= 1
撤回应答: 0x11 ... status ok
重连补拉消息数: 0 max_seq= 1
补拉是否带回墓碑: False
结论: 无法同步(离线方看到的仍是原文,且无任何提示)
```
这是产品语义问题:撤回的意义是"对方看不到了",对离线方失效等于撤回功能打折;而本产品无推送,**离线是常态**,不是边角。

**补充观察(读码,请核对)**:`RevokeMessage(ctx, convID, targetSeq, revokedAt)` 的 UPDATE 语句没有把 `revokedAt` 落列,撤回时刻目前不留痕;`messages` 表只有 `edited_at`,没有"最近一次变更"的统一时间/版本。要做增量变更同步,需要先有这个"变更戳"。

**建议方案(任选,前端都能接;推荐 A)**:

- **A(推荐):会话级变更计数 `rev`**
  - `conversations` 加 `rev INTEGER`;`messages` 加 `rev INTEGER`。编辑/撤回在同一事务内 `conversations.rev += 1` 并把新值写进该消息行的 `rev`(插入新消息不动 rev)。
  - 新端点 `GET /v1/convs/{id}/changes?since_rev=N&limit=200`,返回 `rev > N` 的消息行(含墓碑形态)+ 当前会话 `rev`。`GET /v1/convs` 的列表项附 `rev`,客户端对比本地即知"有无变更",无需逐会话探测。
  - 优点:不依赖时钟,单写连接下天然单调;游标是整数,幂等应用。
- B:`messages.updated_at`(毫秒)+ `GET .../changes?since_ts=`,客户端用 `>=` 并幂等应用(同毫秒可能重复返回,无害)。实现更小,但吃时钟精度。
- C(不改后端的兜底):前端重连后重拉"最近 N 条"比对。**可行**(PULL 对已存在行返回其当前内容,含墓碑与编辑后正文),但窗口外的更新仍丢,且编辑无时限,所以只能当过渡。**前端会先做 C,等后端落地 A/B 后切换。**

**验收**:`probe_offline_revoke.py` 改为:离线期间撤回 + 编辑 → 重连后通过变更接口拿到 `seq=1` 的墓碑与 `seq=2` 的新正文;再次以新游标请求返回空。

---

## 3. 云盘额度与上限不可见(P1)

**现状**:`POST /files` 才会因超限回 413/507;客户端**事先无法知道**:单文件上限(默认 100MiB,管理员可调)、硬顶(4GiB)、本人配额(`user_quota_bytes`)与已用量。`AUTH_OK` 只有 `max_frame_bytes`;`GET /v1/me` 无相关字段。
**影响**:选了个 300MB 的文件,要等 initiate 被拒才知道;配额条/"还能传多少"做不出;前端若硬编码 100MiB,管理员一改就错。
**期望(最小形态)**:`GET /v1/me` 增补只增字段:
```json
{ "user_id": "u1", "name": "alice", "role": "member", "device_id": "dev-1",
  "storage": { "used_bytes": 123456, "quota_bytes": 2147483648,
               "max_file_bytes": 104857600, "hard_cap_bytes": 4294967296 } }
```
`used_bytes` 口径与 initiate 预检一致(含 `uploading`,不含缩略图)。
**验收**:`contract_controlplane.py` 加一例:上传一个文件后 `used_bytes` 增加该文件 size;配置改 `max_file_size_bytes` 后 `max_file_bytes` 随之变。

## 4. 没有「我的文件」列表与删除(P1)

**现状**(API §0.6 端点总览可核对):`/files` 只有 initiate/分片/complete/hold/release/下载/缩略图;**没有列表,没有 DELETE**。文件只能经消息附件间接找到。
**影响**:DESIGN 把云盘当独立平面("云盘发文件"),但客户端做不出"我的文件"页,也没法主动释放配额;配额满了(`ERR_QUOTA_EXCEEDED`)用户无路可走,只能等 GC。
**期望**:
- `GET /files?status=ready|linked&limit=&cursor=` 只列**本人**文件:`id,name,size,mime,status,conv_id?,created_at(ms),hold_until?,thumb_status`;
- `DELETE /files/{id}`:仅属主;已被消息引用(`linked`)时的语义请后端裁决(建议:拒绝并回 409 带引用提示,或允许删除并让消息附件变"文件已删除"——前端两种都能接,但需写进文档)。
**若不做**:前端把云盘页降级为"最近发送的附件"(从本地消息里聚合),并在文档里明示"无法主动释放配额"。请给结论。

## 5. 会话列表缺「我的群角色」(P1)

**现状**:`GET /v1/convs` 的 `members` 是按角色排序的 id 数组,**不带角色**;改群名限 owner/群 admin,加人/踢人限 owner。
**影响**:前端不知道"我能不能改名/踢人",只能先点后被 403,或从排序顺序去猜 owner(脆弱)。
**期望**:列表项增补只增字段 `my_role: "owner|admin|member"`;可选 `roles: {user_id: role}`(与 `members_read` 同形)。
**验收**:contract 脚本里建群者 `my_role=owner`,被加入者 `member`。

## 6. 管理端缺读接口(P1;若管理员只用 CLI/SQL 则降 P3)

**现状**:Admin 端点只有:建号、建会话、签发邀请、吊销邀请、审计查询。**没有**:用户列表、邀请列表(看状态/是否已核销)、会话列表、停用/删除账号、重置口令。
**影响**:管理员页只能做"新建",做不了"查看和管理已有";忘了吊销哪张邀请码、想停用离职成员都无从下手。
**期望(按价值排序,可分批)**:
1. `GET /v1/admin/users`(id,name,role,created_at,last_seen,disabled);
2. `GET /v1/admin/invites`(id,note,status,created_at,expires_at,redeemed_by);
3. `POST /v1/admin/users/{id}/disable|enable`(停用=吊销全部设备 + 拒绝登录,落审计);
4. `GET /v1/admin/convs`(分页)。
**说明**:这是"自用"取舍点——请后端按真实使用方式裁决;前端先不做对应页面,只做建号/邀请/审计。

## 7. 设备列表 `ua` 恒为空(P2)

**证据**:`internal/adapters/auth_adapter.go:209`:`a.Svc.UpsertDevice(ctx, uid, deviceID, "", "")`,`ua` 参数传了空串;API §1.2 的示例是 `"ua":"imtree-cli/1"`,但真实登录路径不会写入。
**影响**:"我的设备"页只有一串 `device_id`(浏览器是随机串、引擎是 `eng-<hex16>`),用户无法分辨哪台是哪台,也就不敢放心吊销。
**期望**:`AUTH.client_caps` 增只增字段 `device_name`(或 `ua`),登录时写入 `devices.ua`;客户端不给就退回 WS 升级请求的 `User-Agent`。前端会在 AUTH 里带上「Web · Chrome · Windows」之类的可读名。
**验收**:登录后 `GET /v1/devices` 的 `ua` 非空。

## 8. `AUTH_OK.heartbeat_interval` 与实际心跳不一致(P2)

`internal/api/server.go:23` 常量 `heartbeatSeconds = 25` 填进 AUTH_OK(2026-10-22 集成测试观察到 `hb=25s`),而 `internal/api/heartbeat.go` 的实际 PING 间隔是 15s;PROTOCOL 写"固定 15、以 AUTH_OK 下发值为准"。文档与实现自相矛盾。
**期望**:AUTH_OK 直接下发真实间隔。前端按下发值/收到 PING 即回 PONG 处理,不依赖此值,故无害。

## 9. `sender_id` 形态未成文(P2,文档)

线上载荷(MSG 投递、PULL_RESP)的 `sender_id` 是 principal(`user:u-alice`);库内 `messages.sender_id`、会话 `members`、`/v1/users?ids=` 是裸 id(`u-alice`)。前端已提供 `bareUserId()` 归一。**请在 PROTOCOL §2.3/§4 与 API 里明写**,或统一一种。

## 10. HTTPS 口加载外部证书并热加载(P1,Web「零操作」的前提);根 CA 发现入口(P2)

**背景(用户拍板)**:不买域名,且客户端不做任何额外操作。方案:ECS 公网 IP 使用 Let's Encrypt 的 IP 地址证书(2026-01-15 正式开放;须 shortlived 档,有效期约 6 天,只能 http-01/tls-alpn-01 验证;Certbot ≥5.4 `--ip-address`)。浏览器默认信任,无需装根 CA。以上来自官方公告,前端 spike S1 将在 ECS 上实测,后端不必等结论即可开工。
**现状**:`cmd/imtreed/main.go:91` `serverTLS` 只用自带 CA 现签叶证书,叶证书 DNSNames 仅 `localhost`/主机名、IP 仅回环;没有配置项加载外部证书,节点口 `nodeTLS := tlsCfg.Clone()` 与 HTTP/帧口共用同一证书。
**期望**:
- a) 配置项(config.json 或环境变量)指定外部证书与私钥路径,**只作用于浏览器访问的 HTTPS 口**;未配置时行为不变。
- b) **热加载**:证书文件变化(或收到信号)后,不重启进程即换用新证书(`tls.Config.GetCertificate` 读最新文件);6 天证书每 2–3 天换一次,重启会断全部长连接。
- c) **帧口 8444 与节点口 8445 保持自带 CA**:原生端固定根 CA 的 SPKI,节点口还要 mTLS,二者不能换成公共证书。
- d) 请核对:有没有**原生端直连 HTTPS 口并固定自带 CA** 的路径(前端在 `pkg/imtreeclient` 里只看到帧口 TLS 拨号固定 CA,未见 http.Client,但没有逐条确认);有则换证书后会断。
- e) 文档(RUNBOOK)补「ECS 上用 Certbot 申请 IP 证书并续期」的步骤与安全组需开放的端口(验证用 80 或 443;`listen_addr` 默认仅回环,需显式对外)。
- f)(可选,P2)静态托管 `web_root`:网页与 API 同源,免 CORS;若 S1 里发现跨端口源的 CORS 麻烦再提。
- g)(P2)`GET /v1/ca` 返回根证书 PEM,`/healthz` 附 `ca_spki_sha256`:给原生端/脚本带外核对指纹用;**不是**解决浏览器首次信任(那已由公共证书解决)。
**若后端实际仍在 WSL 经 frp 暴露、ECS 上用反代终止 TLS**:则另需「仅信任指定反代地址的 `X-Forwarded-For`」——当前后端按 IP 做登录限速(连错 5 次冷却 15 分钟)且故意不信该头,放在反代后所有人来源都是 127.0.0.1,一人输错会锁住全体。
**验收**:自带 CA 的原生端(帧口/节点口)不受影响;浏览器用 `https://203.0.113.10:<端口>` 无需装任何 CA 即可 fetch + wss;替换证书文件后 ≤N 秒新连接用新证书、已有连接不断。

## 11. 已鉴权连接内无法续期 access,HTTP 面 2h 后失效(**已由后端解决:新增 `POST /v1/token/refresh`,2026-10-29**)
**现状**:HTTP 面只认 access(2h),access 只能经 WS 的 `AUTH` 帧换取;而 `internal/api/server.go:268` 对已鉴权连接再发 `AUTH` 回 `ERR_PROTOCOL_STATE`。API 里没有 HTTP 刷新端点。
**推断后果(读码,未实测)**:常开的网页标签,access 到期后 `/v1/*`、`/files/*` 全部 401,而 WS 连接可能还活着;续期只能**新开一条连接、用 refresh 做 AUTH**,同 device_id 会顶掉旧连接(旧连接收 `ERR_SESSION_SUPERSEDED`),在飞请求要重试。可行,但每 2h 一次"断线重连式续期"很难看,且与"同 device_id 顶号"语义纠缠。
**期望(任选)**:
- a) 允许已鉴权连接再发 `AUTH(method=access_token, token=refresh)` 做**原地续期**(同 device_id、同连接,返回新 access/refresh;旧 refresh 仍一次性);
- b) 新增 `POST /v1/token/refresh`(用 refresh 作凭证),语义同帧面续期;
- c) 不改后端:前端在 access 到期前 5 分钟主动"新连接 + refresh 续期 + 切换"。前端会先按 c 做,spike S3 实测顶号窗口内是否丢消息。
**验收**:连接保持在线、不重连的前提下,2h 后 HTTP 请求仍 200;或文档明确"续期=重连"并给出推荐时序。

---

**实测结论(前端 S3,2026-10-23;对照组用把 `accessTTL` 常量改短的副本)**:
- access 到期后 HTTP 面回 `401 ERR_NOT_AUTHENTICATED`(第 6 秒,与 TTL 一致);**同一时刻 WS 帧面仍可用**,还能发消息并拿 `MSG_ACK` —— 聊天不受影响,只有云盘/控制面失效;
- 用 refresh 新开连接(同 device_id)续期:45ms 完成、拿到新 access/refresh;**旧连接先收到在飞消息的 ACK,随后才收到 `ERR_SESSION_SUPERSEDED` 并被断开** —— 顶号窗口内不丢消息;
- 旧 refresh 重放 → `ERR_TOKEN_REVOKED`,且该用户新换的 access 立刻 401(全端吊销),与 §3.1 一致。
**前端据此的落地方式(不需要后端改)**:提前(默认 5 分钟)主动重连,并在重连的 AUTH 里用 refresh 轮换 —— 把不可控的 401 变成计划内重连。**#11 可降为 P3/不做**;若后端将来愿意做原地续期(a 或 b),前端改为不重连即可,是纯增益。

## 12. `tokens.access_ttl` 配置字段没有接线(**已修:后端 3d66ab1 接线**,前端实测 10s TTL 生效)

**现状**:`internal/config/config.go:124` 有 `tokens.access_ttl`(默认 2h,注释指向 §3.1),`load.go` 也会从 config.json 读它,但**签发用的不是这个值**:`internal/auth/session.go:15` 是包级常量 `accessTTL = 2 * time.Hour`,`cmd/imtreed/main.go:171` 构造 auth 服务时不读配置。文档写了可配,实际改了不生效。
**证据(前端 S3,2026-10-23)**:数据目录放 `config.json` 写 `{"tokens":{"access_ttl":"6s"}}` 后登录,解 JWT 载荷 `exp−now = 7200s`(仍是 2h);把常量改成 6s 才生效。
**影响**:联调与压测无法压短 access 生命周期;运维以为能调、实际不能(比"不支持"更容易踩坑)。前端不受功能影响。
**期望(任选)**:a) 接线——auth 服务从 `cfg.Tokens.AccessTTL` 取 TTL(推荐,几行);b) 承认不可配——从 config.json 与 PARAMS 里删掉该字段,注释说明固定 2h。
**验收**:改 config.json 的 `access_ttl` 后新签发的 access 的 `exp` 随之变化(或文档明确写"固定不可配")。

## 状态更新(2026-10-29,后端审计批次后)
- #1 编辑授权:已修(前端强断言通过)
- #2 离线编辑/撤回:已落地为 `GET /v1/convs/{id}/changes?since_rev=`(**待前端接入**)
- #3 额度可见、#4 文件列表/删除、#5 群角色:已落地(`/v1/me.storage`? 以后端文档为准;`GET /files`、`DELETE /files/{id}`、`my_role`)
- #6 管理端读接口:已落地
- #7 设备名、#8 心跳、#9 sender_id:已落地
- #10 外部证书:帧口/节点口保持自带 CA,HTTPS 口加载外部证书 + 热加载 —— 后端已支持
- #11 续期:后端新增 `POST /v1/token/refresh`(推荐路径),前端已改用它
- #12 `tokens.access_ttl` 未接线:已修

## 不追的条目(供追溯,避免重复讨论)

- `updated_ts` 秒精度 → 前端本地按 `msg_ts`(毫秒)+`seq` 排序覆盖。
- 无推送/不推会话事件 → 产品非目标;前端靠"打开/重连时重拉列表"。
- `/proxy/*` 不给浏览器用 → 已定"引擎映射 127.0.0.1"。
- module 路径不改、`go.work + replace` → 前端 CI checkout 后端,已定。

## 验收怎么跑

脚本在前端仓库 `workspace/verify/`,依赖后端的 `scripts/e2e/journeys.py`;**必须从后端仓库根目录启动**(imtreed 从 cwd 读 `db/schema.sql`):
```bash
cd ~/project/imtree
python3 ../imtree-frontend/workspace/verify/diag_sender.py          # 期望修复后:edit 应答是 0x11,不是 0x03
python3 ../imtree-frontend/workspace/verify/probe_offline_revoke.py # 期望(方案 A/B 落地后):变更接口带回墓碑
cd ../imtree-frontend && python3 scripts/e2e-core.py                # 前端整体(18 项,编辑一项转强断言)
```

## 13. `node_online` 与 `nodes.tunnel_status` 不一致(**已修:后端 55bb441**,根因见 #14)

观察(2026-11-05,后端 `e921782`):节点隧道已连上(`nodes.tunnel_status='up'`,
`last_seen` 持续更新,节点日志打印「隧道会话就绪 services=2」),但同一时刻
`GET /v1/services` 返回 `node_online=false`,`direct_hint` 也退化成 relay
(按契约 LAN 只来自活表,所以这条是连带结果)。

复现:
1. `python3 scripts/dev/gateway.py start`,起 `imtree-node`(SVC_REG 两个服务);
2. 确认 DB `nodes.tunnel_status='up'`;
3. `GET /v1/services`(Bearer)→ 观察 `node_online`。

影响:网页只显示"节点离线",但配对/授权不受影响(属主判定 `svcReg.Lookup` 仍能命中)。
怀疑活表会话位在"网关重启后节点重连"这一路径上没有回填。请后端确认是回归还是
我们对"活表 vs DB"的理解有误。

## 14. 节点隧道约 45 秒被 `ERR_BAD_FRAME` 断开 + 重连后映射失效(**已修:后端 55bb441**)

现象(2026-11-05,后端 `e921782`,本机 8445):节点稳定运行时,客户端(引擎)刚建起一条
映射流,**节点侧**立刻收到 `ERR_BAD_FRAME frame: 非法帧(断连重连): 长度前缀截断`,
随后 `noded: 云端干净断流(帧边界 EOF)` → 隧道断,退避 1 分钟重连;同一时刻引擎的映射
读请求得到 `ECONNRESET`。

复现(自动化):`npm run e2e:engine` —— 网页发 L1 → 引擎登录 → 建映射 → 通过映射 GET 上游。

**更强的新证据(2026-11-09)**:节点冷启动后连续 3 轮用例全过;但节点**运行一段时间/
经历几次引擎会话后**,会在下一次引擎建流时断(`ERR_BAD_FRAME 长度前缀截断` +
`云端干净断流`),随后 1 分钟退避;此刻引擎侧表现为 `mapping` 事件正常、访问即 `ECONNRESET`。
即:不是首连问题,而是**连接复用/并发写**路径的问题,桌面端长时间挂着会随机失效。
- 第 1 次(节点已运行约 45 秒):引擎 online、映射建立,但 GET 被 reset;节点日志出现上述 ERR_BAD_FRAME。
- 重启节点后立刻再跑:5/5 全过。

怀疑:节点侧"单 TLS 连接上多流复用"的**并发写**没有串行化(两个 goroutine 同时写一帧,
长度前缀与实际载荷交错)→ 对端读长度前缀时截断。请后端看 `cmd/imtree-node`/`internal/noded`
帧写入是否集中在一个 writer(或加 mutex),并考虑把 ERR_BAD_FRAME 的 detail 带上
"期望/实际读取字节数"便于定位。

影响:桌面端首跑如果撞上,表现是"映射建立但一访问就断",很迷惑;文档里已写进失败诊断。

### #14 的可复现证据(2026-11-12,自动化压测)

`npm run e2e:engine:stress`(每秒建流一次,默认 600s)在 60s 版本里稳定复现:

```
PASS  引擎登录成功(state=online)
PASS  服务映射建立(mapping 事件带本地地址)  127.0.0.1:44162
… 压测 60s(每秒 1 次建流;节点断链计数基线 0)
FAIL  压测 60s:全部请求成功(60 次)  失败 20 次,首次 40s 起:fetch failed
FAIL  压测期间节点隧道没有 ERR_BAD_FRAME  新增 1 次
```

节点日志同一时刻:

```
08:59:07 INFO noded: 隧道会话就绪 services=2
08:59:52 WARN noded: 云端 ERR detail="ERR_BAD_FRAME frame: 非法帧(断连重连): 长度前缀截断"
08:59:52 WARN noded: 隧道断线,退避重连 ... backoff=2s
08:59:54 INFO noded: 隧道会话就绪 services=2
```

两个可量化的事实:
1. **约 40 秒(≈40 条流)后必现**:服务端判「长度前缀截断」把节点隧道断掉;
2. **隧道重连后,已建立的映射不再恢复**:40s→60s 的 20 次请求全部失败(mapping 事件仍显示正常,
   访问一律 reset)。对桌面端意味着"挂一段时间后,本地转发静默失效,直到重启引擎"。

验收线(后端修好后应当成立):`npm run e2e:engine:stress` 全程 0 失败、`ERR_BAD_FRAME` 新增 0 次,
且隧道即使重连,既有映射也能自动恢复。

### #13/#14 结论与更正(2026-11-12,后端 `55bb441` / `3c9a15b`)

**真实根因(后端给的,已接受)**:
1. **两端都不回 PONG** —— 服务端心跳 15s×3 判失联;节点帧循环把 PING 落到 `default` 忽略,
   `pkg/imtreeclient` 读循环同样忽略。于是约 45 秒必被判定失联。
2. **旧会话清理按 nodeID 全删** —— 重连后新会话刚登记的条目被一起删掉,所以映射"看起来在、
   访问即 reset",`node_online` 也被误置。

**我(前端)在早先交接文档里写的怀疑是错的**:我猜 `internal/noded/core_auth.go` 的两处
`frame.WriteFrame(ctrl, …)` 绕过了 `sendFrame` 的写锁、造成半帧交错。后端复核:AUTH 与 SVC_REG
在帧循环启动前严格线性执行,不存在并发写。已在前端文档里更正,避免后人照着改错地方。

**而且我最初的"40 秒必现"证据本身也是假的,两处自伤**:
1. `engine-smoke` 被写死 `-seconds 40` —— 第 40 秒起引擎自己退出,请求当然全失败;
2. 测试环境给服务设了 `IMTREE_SVC_LAN_MAP`,引擎走的是**局域网直传短路**(直接连 127.0.0.1:8081),
   **根本没经过节点隧道** —— 所以"杀节点不断"那几次实验其实什么都没测到。

修正后(去掉 LAN 提示 → `direct_hint=relay`,引擎存活时间跟随压测时长)才真正测到中继路径:
- 70s 压测中途 `kill -9` 节点:第 6–13 次(fetch 失败窗口 ≈8s)失败,节点回来后**继续访问即恢复,
  引擎未重启**(中继自愈成立);
- 600s 压测(无干扰):600 次全成、`ERR_BAD_FRAME` 新增 0 次。

教训两条:**"约 45 秒周期断链"先查心跳(PING/PONG)**;**测中继必须先确认没走 LAN 直传短路**,
否则杀节点/断链实验全部无效。

**修复后的验收(前端跑)**:`STRESS_SECONDS=600 npm run e2e:engine:stress`
—— 600 次建流 0 失败、`ERR_BAD_FRAME` 新增 0 次;另需人工强杀节点验证映射自愈。

## 15. 需要"按会话列附件"的只读接口(前端已用本地历史兜底)

**背景**:前端把"群里的文件"做成会话文件抽屉,数据来自本机已同步消息的 `head.attachments`。
换设备/历史未拉全时看不全,需要服务端按会话给一份索引。

**期望**(形状可商量,只要稳定可分页):

```
GET /v1/convs/{conv_id}/attachments?before=<seq|ts>&limit=50
→ { items: [ { file_id, name, size, mime, w, h, sender_id, msg_seq, created_at } ], next?: <cursor> }
```

- 只读、按 `msg_seq` 倒序、游标分页;权限与消息一致(能读该会话消息就能读这些附件头)。
- 不含 blob 内容,复用现有下载/缩略图端点。
- 冻结/解散的群:仍可读(历史),但不再新增。

**前端已做的兜底**:本地聚合 + 去重 + 类型/关键词过滤,并在抽屉底部注明"只统计本机已同步的历史"。
**优先级**:P2(群文件多了才痛;不影响聊天/上传/下载主链路)。

## 16. 会话侧"资源归属"缺口(想在会话里看到本会话的服务/目录)

**现状(可用的部分)**:
- 服务分享到会话:`POST /v1/grants` 的 `principal: "conv:<id>"` 已支持,属主签发、成员动态判定、退群失效。
- 服务注册时 `bind_conv` 也生效,`/v1/services` 里 `source=conv_share`、`via=<conv_id>` —— 这条**能按会话归属**。
- 共享目录:`/v1/shares` 已按"未绑定 or 我是该会话成员"过滤,`bind_conv` 字段直接可用。

**缺口**:
1. `source=grant` 的行,`via` 是 **grant id**,不是会话 id。别人把服务授权给我的群时,
   客户端无法判断"这个授权是不是本会话的"(GET /v1/grants 的 `grants` 只按 `principal` 字面命中,不展开群成员)。
2. 共享目录没有"把某个目录绑到某个会话"的写接口:只能在节点注册时带 `bind_conv`。

**建议**(二选一,取小的即可):
- A. `/v1/services` 每行补 `conv_id`(授权来自 `conv:` principal 时填 conv,否则空串);或
- B. 加只读聚合 `GET /v1/convs/{id}/resources` → `{ services:[…], shares:[…] }`,内部按"conv_share + conv 授权 + 目录 bind_conv"求并集。

**另外**:若要支持"网页上把目录挂到会话",需要写接口(如 `POST /v1/shares/{id}/bind` + 属主校验)。
**优先级**:P2(不影响已有分享/授权/连接;影响的是会话内"一眼看到本会话资源"的体验)。

## 17. 目录属主解绑后看不到自己的目录(**已修:后端 361cd38**,`visible_reason=owner`,优先级 owner>public>bind_conv>grant;前端已接)

**发现**:2026-11-15 前端真链验收(后端 `v0.3.10` / `6925749`),详细记录见
`BACKEND-HANDOFF-RESOURCE-LIFECYCLE-20261115.md` §11。

**现象**:`shares.owner_id = u-alice` 的目录,`POST /v1/shares/{id}/bind` 绑定后再 `DELETE .../bind`,
`GET /v1/shares` 返回 `[]` —— 属主自己那条也消失,前端「我的 → 共享目录」里再没有对象可操作
(直接用 id 再 bind 仍然成功,说明数据没坏,只是列不出来)。

**原因**:`internal/store/shares.go ListSharesForUser` 的 WHERE 只有
`public=1 | bind_conv 成员 | grants 命中`,没有 `s.owner_id = :uid`。

**建议**:加 `OR s.owner_id = :uid`,并给 `visible_reason='owner'`
(判定顺序 owner > public > bind_conv > grant)。

**验收**:属主解绑后仍能看到该行(reason=owner)并可再次 bind;非属主看不到;其余场景不变。
**优先级**:P1(不阻塞已有功能,但属主会被自己的操作"锁在外面")。
