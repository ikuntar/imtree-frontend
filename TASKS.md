# imtree-frontend 待办

状态约定:[ ] 待办 · [~] 进行中 · [x] 完成。路线与验收见 `PLAN-FRONTEND.md`(M0–M8);结构与不变量见 `DESIGN-FRONTEND.md`;给后端的请求见 `BACKEND-REQUESTS-batch3.md`(编号 #1–#12)。

## 待你拍板(默认值见 PLAN §1,无回复按默认走)
- [ ] D1 验收部署:后端部署到 ECS(我按「主要后端在 ECS」理解);开发期本机 WSL + Playwright
- [ ] D2 Web 零操作方案:ECS 公网 IP + Let's Encrypt IP 证书(shortlived,自动续期);需阿里云开放 80 做验证;未实测
- [x] D3 技术栈:Svelte 5 + Vite + TS(已落地:apps/web)
- [x] D4 Android 路线改为「原生壳 + Web 界面 + 引擎前台服务」(已定;真机 spike 见 M7)
- [x] D6 Web 访问局域网资源节点一律经云端转发(已拍板);局域网直连只给桌面壳/Android
- [x] D5 后端请求 #4/#6:后端已全部落地,前端已接(云盘页 / 管理台)

## 已完成(协议核心,`packages/core-ts`)
- [x] 帧编解码(半包/粘包、TV-11 逐字节)、连接序 0x49、AUTH(口令/refresh)、心跳(PONG 回填)
- [x] refresh 串行 + 先落盘后使用;自动重连退避;发送队列(同 client_msg_id 补发,仅内存)
- [x] MSG 幂等、MSG_ACK、NOTE(read)、群管理、编辑/撤回、PULL 补拉 + 空洞检测、墓碑游标
- [x] 本地存储:内存仓 + 快照落盘(Node 原子写)
- [x] 夹具 `conformance/`(frames / errors)、真链集成 `scripts/e2e-core.py`(19 项;编辑项已由后端修复转为强断言,2026-10-23 实测通过)
- [x] 后端 G-1~G-20、E-1~E-5/E-7/E-8、第二批 6 条均已交付并验收(归档:`archive/VERIFY-2026-10-22.md`)
- [x] 外部 module 能导入 `pkg/imtreeclient`(go.work + replace);后端定档不改 module 路径,前端 CI 需 checkout 后端

## M0 连通 spike 与环境
- [x] 仓库配 Gitea 远端(当前无 remote)并 push 一次
- [x] npm workspaces 配置;`apps/web` 骨架 + dev/build 脚本(Svelte 5 + Vite,自托管 Geist/Geist Mono)
- [ ] S1 ECS 公网 IP 证书连通:手机移动网络访问 80 → Certbot 申请 IP 证书 → 手机/电脑浏览器零安装访问 + wss + CORS → 回填 DESIGN §5;失败退路=自签 CA
- [x] S2 `WebSocketTransport` 对真链跑现有集成(19 项 × TCP/WS 双传输全过)
- [x] S3 续期与顶号实测 → **2026-10-29 契约变更后改为 HTTP 续期**(`POST /v1/token/refresh`),实测连接不换
- [x] S4 Playwright 双上下文跑通"A 发 B 收"(现为 19 项旅程)
- [x] 候选依赖核对:@noble 不用(自研增量 SHA-256)、二维码延到 M6(零依赖)、Playwright 已用

## M1 核心补齐
- [x] WebSocketTransport(浏览器 + Node)
- [x] HTTP 客户端:Bearer、错误信封、两层 retryable、`Retry-After`、401 触发续期;`/v1/*` 自助面已覆盖(`/files/*` 分片待 M3)
- [x] 持久化:键值后端抽象(IndexedDB `IdbKv` + `MemoryKv`)、写穿存储(`PersistentStore`,只写脏键)、`KvCredentials`、**发送队列持久化**(重启按原 client_msg_id 恢复)
- [x] 更新感知存储:同 seq 且 `head.edited_at` 更大 → 覆盖;墓碑 → 覆盖且不许旧正文复活
- [x] 会话同步服务:`/v1/convs` 分页合并、本地排序、未读、用户名目录缓存
- [x] 续期策略:到期前 5 分钟 **HTTP 续期**(不重连不顶号)+ refresh 不重放 + 401 兜底 single-flight
- [x] `ChatService` 门面(状态订阅 + 命令:登录/会话列表/打开会话/发送/已读/编辑/撤回/建会话/群管理/找人)
- [x] AUTH 带 `client_caps.device_name`(后端 #7 落地前被忽略)
- [x] 单测 58 项 + 真链集成 26 项 × TCP/WS 双传输全过(含门面 7 项)
- [x] 多方式登录与双方式改密/改邮箱（2026-12-19）：同步 `conformance/errors.json` 与 `errors.ts`（`ERR_MAIL_UNAVAILABLE`）；`@imtree/core` 支持 `authPassword` 传 `identifier`、`authEmailCode`、能力探测/发码/双方式改密与绑改邮箱；Web `session.svelte.ts` 改为先鉴权拿不可变 `user_id` 再分 IndexedDB 库；`Login.svelte` / `AccountPane.svelte` / `AdminPane.svelte` 全量接入；`npm test`（90/90）、`npm run typecheck`、`npm run web:build` 全过
- [x] 浏览器真 IndexedDB 路径:`npm run e2e:web` 走的就是真 IndexedDB(登录/收发/附件/断网补发)

## 契约变更(后端 2026-10-29 审计批次,快照 c279384)
- [x] 错误码表:新增 `ERR_CONV_FROZEN` / `ERR_ACCOUNT_DISABLED` / `ERR_FILE_DELETED` / `ERR_METHOD_NOT_ALLOWED`(夹具同步)
- [x] `GET /v1/convs` 新字段:`my_role`(群管理入口显隐)/ `frozen`(只读)/ `rev`(变更计数)
- [x] 群主不能退群 → 群管理里群主显示「解散这个群」(`POST /v1/convs/{id}/dissolve`)
- [x] 文件面:`GET /files` 列表、`DELETE /files/{id}`、写操作仅属主、`ERR_FILE_DELETED` 统一墓碑(见 §10 设计待改)
- [x] **变更同步**:`rev` + `GET /v1/convs/{id}/changes?since_rev=`,上线/刷列表后自动认领离线编辑与撤回(集成测试双传输各 2 项)
- [x] L3:冻结态在群管理里也禁用改名/加人/移出(已做),e2e 断言已补(2026-12-10)

## M2 Web 聊天主路径
- [x] 布局与视觉方向:按 design-taste-frontend 的 app-screen 流程出稿(`achromatic-ledger`),结果落 `UI-SPEC.md`(用户授权自定,不再等拍板)
- [x] 界面骨架:三栏/手机单列 + 底栏、会话列表、会话视图、投递账本、登录页、七种状态;演示数据可离线看(`npm run web:dev`)
- [x] 真链联调(开发形态):Vite 同源反代到本机 imtreed(`?server=dev`),免自签证书/免 CORS;
      实测 登录→会话列表→补拉→发送(已发)→对端实时推送 全通
- [ ] 真链联调(生产形态):`?server=https://…` 直连,依赖 S1 的公共证书与后端 `allowed_origins`
- [x] 缺陷已修:refresh 绝不重放(`RefreshReplayedError`)——提交过且结果未知就要求重登,先看盘上是否有轮换后的新值
- [x] 单活动标签页(Web Locks):第二个标签页让位并提示"已在别处打开",可手动接管(避免同 device_id 互相顶号)
- [x] 邀请码注册页:核销建号后立刻口令登录(字段名 `invite_code`;实测 carol2 注册→上线→空态)
- [x] 邀请码注册 / 登录 / 登出 / 改密 / 连接状态条
- [x] 会话列表(未读、预览、排序)、新建单聊(p2p 幂等)、建群(名字 + 多选成员)
- [x] 聊天页(发送三态、已读、对端已读、编辑/撤回、投递账本)
- [x] 群管理(改名/加人/移出/退群;角色未知时按钮常显 + 被拒人话);撤回(120s 窗口内);编辑(后端 #1 已修,已开)
- [x] PWA:manifest + 图标(同心年轮,自己画)+ 只缓存静态壳的 SW;断网重载实测可从缓存开出壳
- [x] 安全面:所有消息纯文本渲染(无 innerHTML);生产构建注入严格 CSP(script-src 'self'、无内联脚本)
- [ ] 生产部署时由反代**同时下发同名 CSP 头**(meta 只是兜底;头才能覆盖 worker 与重定向)
- [x] Playwright 旅程(`npm run e2e:web`):双用户收发(实时推送)、断网发送进账本、恢复后自动补发且对端收到 —— 实测 9/9
- [x] Playwright 补两条:断网期间对端连发 N 条后补拉恰得 N 条;刷新页面不丢待发(2026-12-10;另断言 outbox 落盘 IndexedDB、刷新后补发不重复)
- [ ] 手机验收(需 D1 的可达部署)

## M3 云盘与附件
- [x] 设计定稿:DESIGN-FRONTEND §10(流式 sha256 / 分片并发 3 / 客户端记已传片 / 不声明分片 hash / 阈值分流)
- [x] 核心 `files.ts`:流式 SHA-256(自研增量,零依赖)+ 分片计划 + initiate/PUT/complete + 422 精确补片
- [x] 续传账本:KV `kv` 分区按内容指纹键(`upload:{sha256}:{size}:{name}`),成功后即删,24h 过期丢弃
- [x] 附件消息:上传完成后 `head.attachments` 发消息(kind=image/file);ACK 本地落库同样带 head(不修则"对端有、自己看不到")
- [x] 下载与缩略图:fetch→Blob URL(LRU 40 + revoke)、256 档缩略图、`thumb_status≠ready` 出占位
- [x] 阈值与错误体验:>100MiB/4GiB 本地拦,413/507/410/422 人话 + 下一步
- [x] 云盘页(后端 #4 已落地,降级方案扶正):列表过滤墓碑、上传、下载、删除
- [x] 单测 6 项:分片计划、sha256 与 node `createHash` 对拍(含 55/56/64 边界与分块喂入)、续传对账、bad_chunks 补片、超限零请求
- [x] 真链:9MiB 跨两片上传 → ready/一致 → 列表 → 下载字节一致 → 重复内容命中账本 → 附件消息对端可见 → 删后墓碑 + 410
- [x] Playwright:上传 → 消息出附件卡片 → 对端同一条(旅程 11/11)
- [x] 大图预览(1024 档 + 点击放大浮层)、图片按发送方解出的 w/h 预留占位(列表不跳)
- [x] 大文件:>50MiB 走 File System Access 流式写盘(边读边写 + 进度),否则整包 Blob
- [x] 已删附件态:下载回 410 后消息里标"文件已删除"并撤掉下载按钮(墓碑文件仍在列表里被过滤)
- [x] Playwright 补一条:上传中途断网 → 失败提示且 uploading 归零 → 解除拦截重传成功、对端收到(2026-12-10)

## M4 服务控制面
- [x] 设计定稿:DESIGN-FRONTEND §11(信息架构/来源标签第一信息/口令一次性/授权两种生命周期/状态表)
- [x] 服务清单页(`GET /v1/services`):来源徽标(我的/授权/群共享/共享目录)、在线位、协议、
      局域网地址只写"网页不直连,需桌面端/手机端"(D6);离线行保留并标"云端转发暂停";展示名缺省回退 service_id 后半段
- [x] 发配对口令(`POST /v1/auth/l1`):15/30/60/120 分钟(服务端夹 [15m,2h])、分组显示、倒计时、
      复制给原文、关闭即抹内存、过期变灰 + "再发一个"
- [x] 授权:从服务卡"分享"→ 给人(2 小时)/ 给群(长期);签发后就地进"我发出的授权",可撤销;
      重复撤销回 `revoked:false` 时提示"这条授权已经不在了"
- [x] 我的页:设备(本机置顶 + 按最后活跃排序、同 id 合并、本机禁吊销)、改密(说明"其他设备会下线")、
      登出(清凭证不删消息缓存)、我发出的/我持有的授权、共享目录(只做发现 + 挂盘符指引)
- [ ] 二维码:零依赖不引 QR 库,留到 M6 桌面壳配对时再定(网页出码 or 壳里出码)——拍板项 D7
- [x] 把 `imtree-node` 也纳入开发网关:`gateway.py start --with-node` 自动建/复用 node 证书、示例 HTTP 服务、WebDAV share-docs 与 shares 声明;stop/status 一并管理(2026-12-10)

## M5 管理员页
- [x] 设计定稿:DESIGN-FRONTEND §12(只对 admin 渲染入口 / 四处护栏置灰 / 明文一次性 / 链校验置顶)
- [x] 入口:Rail + 底栏按 `role=admin` 出现(冷启动也要取角色 —— 只在 login() 里取会丢)
- [x] 用户:搜索、建号(重名 409 人话)、停用/恢复(说明四处同时生效)、重置口令(明文一次性)、
      改角色、踢线;自己这一行与"最后一个管理员"的停用/降级全部置灰
- [x] 邀请:签发(备注)→ 明文一次性 + 复制;列表状态(待使用/已核销/已过期/已撤销);
      只对 pending 给吊销,已核销回 400 时提示"已经用掉了"
- [x] 会话(只读)+ 冻结/解冻;`changed=false` 提示"本来就是";明确"管理员不解散群"
- [x] 审计:24h/7d/30d 窗口、动作透传、链校验置顶(不受窗口影响)、安全事件标记
- [x] 会话列表分页/筛选、审计动作下拉(2026-12-10)
- [x] 用户详情页(`GET /v1/admin/users/{id}`:设备列表、会话数、存储用量)(2026-12-10)

## M6 桌面壳(Windows)
- [x] S5 spike:Wails 交叉编译 + 复用 `pkg/imtreeclient`(报告 `archive/SPIKE-S5-20261030.md`)
- [x] 骨架入库 `apps/desktop`(main.go / app.go / go.mod / wails.json)+ `scripts/desktop-build.sh`
- [x] 界面嵌入:`VITE_BASE=./` 相对路径 → 拷进 `apps/desktop/frontend/dist` → 编进 exe
- [x] 自动化(不需要 Windows):`scripts/verify-desktop.sh`(产物静态验收)、
      `npm run e2e:engine`(真链:发口令→引擎登录→映射→取内容,5/5)、
      `internal/engine` 单测 4 项、浏览器"壳内界面契约"6 项
- [x] 压测模式 `npm run e2e:engine:stress`:修了自伤(`-seconds 40` 写死、LAN 直传短路不算中继),
      并加断言"必须走 relay";后端 `55bb441/3c9a15b` 修复后:600s 全成、0 次 ERR_BAD_FRAME、
      强杀节点后映射自愈(失败窗口 ≈8s,引擎不重启)
- [x] 服务页在线状态每 8 秒重算(节点上下线不刷新页面也能跟上)
- [x] 连接抖动去毛刺:offline 未满 15 秒按"重连中"显示,不闪红、不清列表
- [x] Windows 真机首跑(2026-11-12,自动化):窗口起来、加载我们的界面、**免证书**登录成功、
      真实会话与历史消息可见、从 Windows 发出的消息落库(seq=70)。做法=壳内 Go 本地反代
      (WebView 只连 127.0.0.1),`docs/DESKTOP-WINDOWS-AUTOMATION.md` 有全过程与脚本
- [x] 反代对 WS 升级路径补日志(WS START/HIJACK/END + PROXY ERR,不含凭据与请求体)(2026-12-10)
- [x] 引擎接线(Windows 实测):配对(L1)→ online → 自动映射 → 本地端口可取到上游内容 → 「打开」拉系统浏览器;
      device_id/refresh 落 `%APPDATA%\imtree\engine.json`(待换 Windows 凭据库)
- [x] 映射管理页:起映射(端口可指定,留空自动)、显示真实映射地址、「打开本地映射」可用
- [x] 服务转发改为**按需映射**:启动引擎不占端口,点「映射」才监听,可单独停止(headless 探针验收)
- [x] 修复 Windows 原生文件对话框关闭导致进程退出（Wails #6745）：`apps/desktop/third_party/wails` 内嵌 v2.17.0 + 上游焦点延迟修复（PR #6748）；真机打开/关闭文件选择框后进程存活
- [x] 桌面引擎自托管配置：证书模式沿用登录页保存值，一键自动配对持久化 `imtree.engineCloud`；真机连 ECS 公网帧口配对后显示 `运行中 · online`（资源服务清单仍依赖节点 `imtree-node` 注册）
- [ ] `Platform` 接口 Windows 实现:托盘、开机自启(默认关)、装根 CA、`net use` 挂载与回退
- [ ] 单实例锁(第二次启动聚焦已有窗口)
- [ ] 打包:exe + WebView2 检测/引导;安装包(NSIS)可选

## M7 Android(真机已跑通,详见 `docs/ANDROID.md`)
- [x] 真机 spike(2026-12-01,LG G8 / Android 10 / arm64):`lib*.so` 从 nativeLibraryDir exec 成功;
      前台服务保活;父进程消失 1s 内自退
- [x] 原生壳:WebView 载入同一份 Web 界面 + 本机 Go 进程(静态站点 / 反代 / 引擎控制面),用户零证书
- [x] 真链:登录、收发、历史消息;服务配对 → online → 按需映射 → 数据面取到上游内容;「打开」拉起系统浏览器
- [x] 息屏 30 分钟存活验收(2026-12-01:进程/映射监听/数据面全程存活,见 `docs/ANDROID.md`)
- [ ] SAF DocumentsProvider(把共享目录暴露给系统文件选择器)
- [ ] 正式签名/发布包(内置开发根 CA 只留 debug;开机自启默认关)

## M8 硬化与可选
- [ ] 断网冷启动(WS 不可达)目前只出壳、不渲染本地缓存会话与待发(队列已落 IndexedDB,但界面要等 AUTH 后才恢复);是否做离线只读视图待拍板(2026-12-10 T-A3 发现,已用 IndexedDB 落盘断言绕过该限制)
- [ ] 证书信任引导页(仅自签 CA 退路时才做)
- [ ] 本地搜索(wa-sqlite + OPFS,覆盖率披露)
- [ ] 完整多标签页代理(BroadcastChannel)
- [ ] Linux 桌面适配(WebKitGTK 范围、gio/davfs2/rclone 选型、NSS 装 CA、托盘降级)
- [ ] 验收:后端 DESIGN §9 三旅程 + 安全底线复测

## 等后端(`BACKEND-REQUESTS-batch3.md`)
- [x] #1 编辑授权 bug(P0)· #2 离线编辑/撤回补拉(P1)· #11 access 续期(P1,待 S3)——后端已交付(见 imtree/TASKS.md #1–#11,2026-10-23)
- [x] #3 额度可见 · #4 文件列表/删除 · #5 群角色 · #6 管理端读接口(均 P1,可降级)——已交付
- [x] #7 设备名 · #8 心跳值 · #9 sender_id 成文 · #10 外部证书加载(P1,Web 零操作的前提)+ 根 CA 发现入口(P2)——已交付
- [x] 安卓真机三件事(见 M7)属前端验证项,不等后端——2026-12-01 真机已验(见 M7)
- [x] 会话文件抽屉:会话头部「文件 N」→ 聚合本会话附件(过滤/搜索/下载)
- [x] 后端 #15:按会话列附件接口(有它才能覆盖未同步的历史)——后端 2026-12-10 已交付,前端抽屉在线走服务端分页、离线/旧后端回退本地扫描
- [x] 会话「资源」抽屉:调 `/v1/convs/{id}/resources`,分服务/目录两组,绑定/解绑可用
- [x] 三层模型落地:解散回执撤销数提示、目录按来源标注(公共/本群/授权)、绑定/解绑入口
- [x] 后端 #17 已修(361cd38):属主解绑后仍可见(`visible_reason=owner`,优先级最高);前端已显示「我的目录 · 挂在本群」
- [x] 聚合挂载根:多目录合成一个本地根(Windows 只挂一个 W:),PROPFIND href 前缀重写,单测覆盖路由/去前缀/404
- [ ] 盘符真机验收:net use 需要 WebClient(启动 + BasicAuthLevel),本机未跑

## 安全与架构审计整改（2026-12-09）

### Phase 1（P0 安全红线，已完成）
- [x] C-5 Android `android-shell` 控制面增加 32B 能力令牌（`X-Imtree-Shell-Token` + `Origin` 校验）与 `http://` 非环回后端拒连；`MainActivity` 限制内部导航仅限 `shellUri` origin、HTMLEscape 错误文案；`android-build.sh` 仅 `Debug` 构建内嵌 `dev-root-ca.pem`
- [x] C-6 Desktop `proxy`/`mount` 收窄 CORS Origin 白名单并移除伪造请求头；`mount` 根页 HTML 转义并限定 XML 改写仅用于 `PROPFIND`/207（避免破坏普通 XML 下载）；`app.go` 修复 `StartProxy` 热切后端、盘符校验及退出卸载

### Phase 2（P1 高危与核心可用性缺陷，已完成）
- [x] H-10 Web 端 `IdbKv` 按账号/服务器隔离缓存命名空间，登出彻底清理 IndexedDB、`localStorage` 与 `blobUrls.clear()`
- [x] D-5 Android 端固定本地壳端口/origin 防止冷启动丢失登录态与缓存；`AndroidManifest.xml` 声明 `FOREGROUND_SERVICE_DATA_SYNC` 适配 Android 14+；`MainActivity` 实现 `onShowFileChooser` 支持文件选择上传

### Phase 3（P2 中危与状态/功能一致性缺陷，已完成）
- [x] M-8 Desktop `engine.Status()` 深拷贝结构与 slice，消除并发读写 map panic
- [x] M-9 `core-ts` `http.ts` 中 `bindShare`/`unbindShare` 补齐 `encodeURIComponent`
- [x] D-6 `core-ts` 状态机修复：实时 `MSG` 保留 `revCursor`、`touchConv` 不跳推 `cursor`、登录后启动自动重连并清内存明文口令、HTTP 401 续期失败停重放、`logout()` 置 `relogin`、`forceTakeOver` 传 `force=true`、补齐 `loadServiceData` 与 `ensureService` 调用 `blobUrls.use`
- [x] D-7 修复 Desktop 内置文件浏览器 `StartMount` 缺 `http://` 前缀与 `browse.go` 根路径/`Href` 层级错乱；允许修改 `engine.json` 后免 L1 重启生效；`app.go` 公网/HTTPS 正式证书模式改走系统根证书池


## 后续路线与 UI 热点流程整改（2026-12-10）

### Priority 1：UI 与热点操作流程全量审计与整改
- [x] 全局:非聊天页也能看到错误/提示/下载进度;登录页不吞壳错误、区分口令长度与邀请码错误
- [x] 会话列表:搜索可用、附件消息预览、自己发的最后一条不再误标为对方
- [x] 聊天热点:IME 回车不误发、普通成员可见群信息/退群、显示名替代裸 id、管理员撤回 + 二次确认、对端已读
- [x] 文件:内置浏览器快捷键不误删、根目录禁写、删除二次确认、下载走 fetch、a11y 告警清零;云盘删除确认;共享目录自动取数与引擎引导
- [x] 引擎/服务:免 L1 重启、一键自动配对、响应式告警清零;授权撤销确认
- [x] 我的/管理台:口令长度校验、破坏性操作二次确认、冻结/解散状态展示、删除死代码

### Priority 2：真机与生产路径验收
- [ ] ECS 公网 IP + Let's Encrypt IP 证书(S1)零安装 Web + 自动续期
- [ ] Windows 真机:命名管道、StartMount 内置浏览 + WebClient `W:`、engine.json 免口令重启、托盘/单实例
- [x] D-5 Android 真机复测(2026-12-11,LG G8/Android 10):固定回环端口 47821 在 force-stop 与整机重启后会话/历史保持;文件选择器上传通过(c3-upload.txt 33B 已落库并发出)
- [x] Android 下载落盘(2026-12-12):ShellBridge 分片写 MediaStore `Downloads/imtree`,LG 实测 33B 文件保存并校验一致;FileBrowser 与聊天附件共用
- [x] Android 映射可选局域网监听(2026-12-12):默认回环;引擎页开关后 0.0.0.0,LG 实测同网段 PROPFIND 207,关闭后端口收回
- [x] Android 13+ 通知权限 / API 34 FGS 类型(2026-12-12,API34 模拟器):POST_NOTIFICATIONS 弹窗并授权,EngineService foreground type=dataSync 正常
- [x] 窄屏非聊天页可见性(2026-12-12):修复 `data-view="section"` 下 `.chat` 被隐藏(LG 真机服务页恢复)
- [x] C-5 Android 控制面安全复测(2026-12-14,API34 模拟器 + LG G8/Android 10 真机):`/healthz` 200;无壳头/缺 token/错 token 均 **403**;正确 token 200;`Origin: https://evil.example` **403**,同源 `http://127.0.0.1:47821` 200。token 由 `run-as` 读取壳进程环境(仅调试包可做,普通 App 拿不到)
- [x] 手机/壳端离线演示入口(2026-12-15):`enterDemo/leaveDemo` + `?demo=1`;LG 真机 CDP 验证可进会话演示、切文件页、返回登录;修复登录页 400→390 横向溢出、演示状态文案、管理员 5 项底栏
- [ ] UI 审计后续(2026-12-15,详见 `docs/UI-AUDIT-2026-12-15.md`):移动触控目标(消息动作 26×16.5、btn 38px 等)、登录证书折叠为高级设置 + 正确单选组、离线演示是否补文件/服务样例、状态契约/矩阵、元数据「待发 1/4」与 12px 字号
- [x] 服务页层级重做(2026-12-15):顶部发口令、页签计数、协议全称、在线/局域网状态分行;`svcs__bar` 可换行,390px 不横向溢出
- [x] Android 系统返回黑屏(2026-12-15):WebView 启动占位页 → 壳页历史未清导致返回落回黑屏;`onPageFinished` 首屏后 `clearHistory`,CDP `Page.getNavigationHistory` 只剩 1 条
- [x] 扫码临时访问（2026-12-17 全部落地）：后端 v13 `svc:forward`/v14 `temp_shares`+`temp_sessions`、`POST/GET/DELETE /v1/temp-shares`、接收方 `POST /v1/temp-shares/{id}/stop`、`inspect`/`redeem`、agent token、`/s` 落地页、`/proxy` 唯一 cookie+严格路径+授权缓存+`CloseByShare`、grant/停用用户/群解散级联撤销与审计；前端服务页临时分享对话框（`qrcode-generator` 二维码、链接复制、倒计时、停止）与 mine/managed 隔离列表；Android `imtree://share` 仅转发模式（`AgentToken` + `OnlyService` 单服务映射、ForwardOnly 视图、停止/过期/退出撤销，不碰聊天库/engine.json）。**真机**：LG G8 深链进入 → `node:webdav` 本地回环映射 PROPFIND 207 → 停止按钮撤销（DB `recipient_stop`）→ 撤销后 ticket 拒绝；正常启动回登录页。方案见 `docs/TEMP-FORWARD-DESIGN-2026-12-15.md`（实现状态已更新），登录二维码见 `docs/QR-TEMPORARY-ACCESS-2026-12-15.md`
- [ ] 临时转发真机残余验收：用手机相机实扫二维码（非 adb 注入深链）；用真实 `proto=http` 服务验证 ForwardOnly「在浏览器打开」（当前 dev 网关的 `node:webdav` 注册为 TCP，仅验证了深链/映射/停止）；LG 熄屏时 `input keyevent 4` 不被系统回放，返回键退出清理路径未做按键实测（UI「停止转发」与代码路径已覆盖）

### Priority 3：架构清债
- [x] 拆分 `apps/web/src/lib/state.svelte.ts` 为领域 store(2026-12-10:1613→243 行;stores/session|chat|files|services|admin + errors/mappers,`app.*` 门面 100% 兼容,e2e-web 39/39 + e2e-browser 8/8)
- [x] 更新 `DESIGN-FRONTEND.md` 中过时的 Android 原生/gomobile 段落(2026-12-10)

## 安全与业务逻辑审计整改（2026-12-18）

详单与精确代码位置见 `docs/SECURITY-LOGIC-AUDIT-2026-12-18.md`（基线 `main` `9ec192d`）。

### P0（安全止血与严重功能缺陷）
- [x] `SEC-01` 登出与桌面退出联动清理：停止本机引擎/反代/挂载、卸载盘符并删除 `engine.json`（代码与单测/交叉编译已通过，待桌面/Android 真机复测）
- [x] `BIZ-01` 桌面端 `ChatService.bootstrap()` 改用 `logicalServer|userId` 判定 `account_owner`，修复每次重启随机端口清空本地聊天缓存/outbox/续传账本
- [x] `SEC-02` Android `imtree://share` 深链增加用户确认与独立 `engine.Manager`（确认前不杀主引擎）、禁止回环/私网 SSRF（代码与单测/Kotlin 编译已通过，待真机复测）
- [x] `SEC-03` `proxy`/`mount` 强制校验 `Host` 白名单、`mount.Spec.Upstream` 限回环、收敛裸 WebDAV 写面（`X-Imtree-Mount-Token`）并处理 Android 47821 端口冲突告警
- [x] `SEC-04` 桌面/Android `engine.json` 接入系统凭据库/Keystore 加密（Windows DPAPI + Android Keystore AES-256-GCM）；移除 Git 跟踪的 `workspace/wintest-pki/*.key` 并收口脚本硬编码口令与 `trust-ca.cmd` 指纹核验（待 Windows/Android 真机复测）

### P1（中危安全与核心业务缺陷）
- [x] `BIZ-02` Web 裸访 `/` 默认进登录页（演示入口默认隐藏；仅 `VITE_ENABLE_DEMO=1` 或 `localStorage.imtree.demoEnabled=1` 才在登录页显示按钮，`?demo=1` 直接进入演示），清理生产 UI 中的 `?server=dev` 文案
- [x] `BIZ-03` 接入 `BroadcastChannel` 修复多标签页“在这里接管”并发冲突与全端吊销；持久化 `spentRefreshHash` 防止刷新重放
- [x] `SEC-05` 修复 `NodeTcpTransport` 默认 TLS 校验、桌面 `StartProxy` URL scheme 校验、桌面 `StartEngine` 公网系统根与 Android `devca` build tag
- [x] `SEC-06` Android `ShellBridge.saves` 增加大小/并发上限与超时回收；`imtree-open` 校验端口属于当前映射
- [x] `SEC-07` 修复 `sw.js` 导航缓存投毒（排除 `/s` 与 `/__shell`，仅缓存 `res.ok` 的壳 HTML）
- [x] `BIZ-06` 修复 `retryFailed` 复用 `client_msg_id`、消除乐观 `seq` 竞态、区分纯云盘 `expect_message` 并在 `core-ts` 边界统一时间戳为毫秒

### P2（加固、体验与文档收敛）
- [x] `SEC-08` 反代与 `proxy.go` 下发 HTTP 安全头（含 `frame-ancestors 'none'`）；`android-shell` `decode()` 加 `MaxBytesReader`；`mount` 补齐超时
- [x] `SEC-09` 下载补齐客户端 SHA-256 校验与安全 MIME；收敛 `resolveCA` 错误；优化 `FrameReader` 缓冲与 `store-node` 临时文件
- [x] `BIZ-04` 优化单客户端双设备登录体验（壳内登录自动启动/配对本机引擎并与登出联动）
- [x] `BIZ-05` Android 下载改流式落盘（`saveStreamAndroid` 分片流式写入 + 让出事件循环，避免 100 MiB 整包 Blob OOM/卡顿）
- [x] `BIZ-07` Windows 盘符可配置、断开联动停挂载/端口、同名共享目录去重、帧地址支持 IPv6/自定义端口并同步临时分享文档口径

> 2026-12-18 整改验证：`npm test`（82/82）、`npm run typecheck`、`npm run web:build`、`apps/desktop` `go test ./...`、`GOOS=windows GOARCH=amd64 go build ./...`、`GOOS=android GOARCH=arm64 go build ./cmd/android-shell`、`apps/android` `./gradlew compileDebugKotlin compileReleaseKotlin`、`git ls-files | grep -E '\.key$'`（空）、`py_compile` 全部通过。

## 后端变更同步（2026-12-24，契约快照 `83f7cd0`）

- [x] 消息编辑移除（后端 `83f7cd0`）：删除 `client.editMessage` / `ChatService.edit` / `state.editMessage` 与 `Conversation.svelte` 编辑入口、编辑框及样式；`store.ts` 同 seq 非墓碑重复投递一律忽略、撤回墓碑为终态；单测与集成改测「不可编辑」与「离线撤回变更同步」；`errors` 码表无新增
- [x] 登录能力探测补 `email_login_enabled`（后端 `f84836a`/`195cb42`）：为 `false` 时隐藏「邮箱验证码」登录 tab 并切回密码登录；`email_code_enabled` 继续控制注册/改密/绑邮箱的验证码入口
- [x] 用户名约束（后端 `195cb42`）：注册与管理员建号拒绝 32 位十六进制（保留给用户 ID）；`isReservedUserIdName` 由 core-ts 导出并单测覆盖
- [x] 管理台「邮件」标签页（后端 `f84836a`）：`GET/PUT/DELETE /v1/admin/mail` 与 `POST /v1/admin/mail/test` 接入 core-ts/http、service、admin store 与 AdminPane；展示生效来源/当日用量/密码状态，保存热生效、恢复启动配置（两步确认）、测试发信诊断（stage/error）；审计动作补 `mail_config_update` / `mail_test`
- [x] 开发脚本跟随节点证书鉴权（后端 `5031d5c`）：`gateway.py` 节点配置 `user/pass` → `owner`、清理环境键改 `IMTREE_NODE_OWNER`；`e2e-engine.sh` 同步
- [x] 契约快照同步到后端 `83f7cd0`（`docs/` 共享文档 + `交付说明.md`；保留前端自有的 `WINDOWS-MOUNT.md` §7）；`DESIGN-FRONTEND.md` 补 §12.7 与编辑移除口径
- [x] 开发/测试脚本适配后端浏览器 HTTPS 自签叶（每进程 ECDSA，不挂根 CA）：`gateway.py` 的 HTTPS 探针改为仅回环不校验证书（帧口仍 pin 根 CA）；`e2e-core.py` 的 ws 分支改 `NODE_TLS_REJECT_UNAUTHORIZED=0`;`e2e-web.mjs` 追加邮件页 4 项断言
- [x] 验证（后端 `83f7cd0` + 脏文件 1）：`npm test`（91/91）、`npm run typecheck`、`npm run web:build`；`e2e-core.py both` TCP/WS 各 36/36（含离线撤回变更同步）；`e2e-web.mjs` 44/44；`gateway.py start --with-node` 节点证书+owner 注册通过（services/shares 属主=alice）；实测 `/v1/auth/capabilities` 两字段与 `/v1/admin/mail` GET/PUT/test/DELETE 全通

## 桌面端/移动端软件内配置服务与共享目录（2026-12-25 已落地，后端 `f82194d`，交接 `BACKEND-HANDOFF-20261224-APP-NODE-CONFIG.md`）

后端已在 `f82194d` 按方案 A 交付全部接口与 `imtree/pkg/nodecore`，契约快照与 `交付说明.md` 已同步到 `f82194d`。
- [x] 后端 P0-1：节点自助 enroll / 列表 / 续期 / 吊销 HTTP 端点（Ed25519 CSR 签发、服务端统一分配 `app-<16hex>`、每用户上限 8、`AUTH`/`SVC_REG`/`LAN_AUTH_REQ` 强绑定属主与证书序列号、软吊销与级联清理、停用用户级联吊销、审计与限速）
- [x] 后端 P0-2：可嵌入节点核心公共包 `imtree/pkg/nodecore`（方案 A，纯原生类型、内存凭据、多共享目录 WebDAV `share:<node_id>:<name>`、状态回调、LAN Relay）
- [x] 前端 P0-3：`@imtree/core` 接入 4 个端点与毫秒归一；`secretstore` 扩充 `BlobStore`（`sync.Once` 缓存 `IMTREE_STATE_KEY` 供 `engine.json`/`node.json` 共用）；新增 `apps/desktop/internal/localnode`（CSR 私钥不出 Go、公钥校验、DPAPI/Keystore 加密落盘、热重启）；桌面 Wails 与 Android Go/Kotlin 壳接线；Web 新增 `服务 → 本机资源`（`LocalNode.svelte`）、`buildMountSpecs` 优先匹配 `share:<node>:<name>`、登录后自动启动与临期静默续期
- [x] 后端与前端 P1：到期前 30 天自动续期、吊销界面、`我的 → 我的节点`（与设备并列）、LAN Relay ServerAuth 证书补签与显式开关风险提示、管理台「节点」页签（`?all=1` + 强制吊销）与审计动作 `node_enroll`/`node_renew`/`node_revoke`/`lan_relay`
- [x] 后端回执：`BACKEND-HANDOFF-20261224-APP-NODE-CONFIG.md` §8 六项已由后端 `f82194d` 定案（方案 A `pkg/nodecore` / Ed25519 CSR / 服务端分配 `app-<16hex>` / `SVC_REG.owner` 强制等于绑定账号 / enroll 与 renew 支持 `lan_csr_pem` 一并签发 / 复用既有错误码）
- [x] 自动化验收（2026-12-25）：`npm test`（93/93）、`npm run typecheck`、`npm run web:build`；`apps/desktop` `go test ./...` 全绿；Windows `amd64` 与 Android `arm64`（含/不含 `-tags devca`）交叉编译全过；Android `./gradlew compileDebugKotlin compileReleaseKotlin` BUILD SUCCESSFUL；`bash scripts/e2e-localnode.sh`（真实 `imtreed f82194d` 全链路 8/8 PASS：enroll/越权 403/上线/服务与共享可见/Bob 经云端读取字节一致/加密重启免 enroll/热续期补签 LAN 证书/吊销与 Reset）；`npm run e2e:web`（48/48 PASS）、`node scripts/dev/e2e-browser.mjs`（8/8 PASS）；`bash scripts/desktop-build.sh windows/amd64 && bash scripts/verify-desktop.sh`（9/9 PASS，含 `imtree/pkg/nodecore` 符号检查）
- [ ] 真机手工复测：Windows 桌面端与 Android（LG G8）真机运行「服务 → 本机资源」完成注册、本机服务/共享目录暴露、重启恢复与登出清理（Android 系统级 SAF `DocumentsProvider` 仍为待办）

## 产品级升级（Phase 1–3，2026-12-25）
- [x] Phase 1 P0 业务闭环与 IA 收口（云盘 `pinned`/48h GC 豁免/零上传副本、忘记密码 `reset_password`、统一 `ShareDialog`、三页签 `ServicesPane`、`#invite=` 链接）
- [x] Phase 2.1 Windows 桌面常驻壳（系统托盘、单实例、Toast、开机自启、`installer/imtree.iss`、`AccountPane` 常驻开关）
- [x] Phase 2.2 Android 本地通知（`MessageNotifier.kt`）、SAF 目录选择器、`CAMERA` 同源授权与 `imtree://qr` 深链、移动端 44px 触控与演示数据补齐
- [x] Phase 2.3 高频 IM（引用回复、`@` 提及、本机历史搜索、未读分隔线、草稿、多附件≤8+取消续传）、离线冷启动、群角色与转让群主
- [x] Phase 2.4 扫码临时登录前后端全链路（`poll_secret` 隔离、`session_max_exp` 独立临时设备、`/qr` 落地页）——2026-12-26 审计修复完成，并在小米 13 Pro(Android 16)真机验证全链路 13/13 通过（见下节）
- [x] Phase 3.1 零成本 wake-only 离线推送引擎（migration v21、零依赖 RFC 8291/VAPID、SSRF 阻断、5s 合并、410 删除、10 次禁用、吊销联动清理、`sw.js` v3 与 `AccountPane` 管理）
- [x] Phase 3.2 一键部署与诊断（`web_dir` 仅主 mux 托管、WS 严格同源修复、`imtreed doctor`、`deploy/docker/`）
- [x] Phase 3.3 管理台系统概览与按用户配额调整（`GET /v1/admin/overview`、`PUT /v1/admin/users/{id}/quota`、`AdminPane` 概览默认页签与配额编辑器）
- [x] Phase 3.4 文档同步（`API.md`、`PARAMS.md`、`RUNBOOK.md`、`DESIGN-FRONTEND.md`、`TASKS.md`）——2026-12-26 审计后已重同步到后端 `818ce5d`（原 `f82194d` 快照确认落后）

## 前端 Phase 1–3 审计与契约对齐（2026-12-26，详见 `docs/AUDIT-PHASE1-3-20261226.md`）
- [x] [H] 扫码深链兼容落地页格式 `imtree://qr?server=…&id=…`（`session.svelte.ts:extractQrRequestId` 同时识别 `/qr#`、`imtree://qr#` 与 query `id`；`/qr` 路径 hash 也识别；manifest 注释同步）
- [x] [H] 壳内本地反代改写 `Host`：`proxy.go` Director 设 `r.Host = target.Host`，修复桌面/Android 壳生成的 `qr_url`/临时分享链接指向回环；新增 `TestProxyRewritesHostToBackend`
- [x] [M] 桌面扫码核销后展示 `user_id` 并请用户确认（`Login.svelte` 新增 `confirm` 态；确认前不建链不落凭证，取消即清内存凭证）
- [x] [M] 错误码表与夹具补 `ERR_QR_INVALID`（`packages/core-ts/src/errors.ts` + `conformance/errors.json`；docs 重同步后 `ERRORS.md` 已含）
- [x] [M] 重同步契约快照到后端 `818ce5d`（11 份共享文档一致；`交付说明.md` 提交号 `f82194d`→`818ce5d`；`WINDOWS-MOUNT.md` 保留未覆盖）
- [x] [L] QR `redeem` 改 body `{poll_secret}` 为主并保留头兼容（新增单测）
- [x] [L] 管理台概览显示 `disk.level` 水位档（正常/提示/预测告警/写保护/紧急只读），删除后端不存在的 `free_bytes/used_pct/total_bytes`
- [x] [L] 云盘配额为 0（禁止上传）时显示红色配额提示并禁用上传按钮/拖放
- [x] [L] 上传账本记录 `expectMessage`/`pinned`（冲突丢弃重建，新增单测）；`sendAttachment`/`sendAttachments` 失败或取消时尽力删除已 complete 的孤儿文件
- [x] [L] 图片粘贴/选文件/拖拽统一走 `sendFiles()`：携带 `buildHead()` 并在发送后清空 `replyTo`/`pickedMentions`
- [x] [L] 桌面 Toast 冷启动解析 `--conv=`/`imtree:conv=`（`TakeInitialConv()` + 前端上线取一次）；Android SAF 授权返回后 `onResume` 续用原目录且保存 `pendingDirReqId`/`pendingDirPosix`；`shell-shim.js` token 动态获取；installer 已 vendor `ChineseSimplified.isl`（Inno Setup 6.5.0+，含英文回退）
- [x] [待拍板→已定] 本地通知保留发送者+正文摘要（消息已在本机解密；服务端 push 仍严格 wake-only 无正文）；如要锁屏隐私模式另立需求
- [x] 真机验证（2026-12-26，小米 13 Pro / Android 16，`adb reverse 8443/8444` + 开发网关换根 CA 签发 HTTPS 证书 + 新 APK）：扫码登录全链路 13/13 通过（宿主机登录页 → `/qr#id` 落地页 → `imtree://qr?server=…&id=…` 深链 → 真机 QrApproveDialog 展示设备信息并批准 → 宿主机核销展示 `u-alice` 二次确认 → 取消分支不建链 → 确认后登录为 alice）；壳内反代生成的 `qr_url` 为 `https://127.0.0.1:8443/qr#…`（非本机反代端口 47821）；冷启动带 `extra_conv_id` 直达 bob 会话并在线；顺带修掉真机发现的新壳首次登录服务器地址默认填成本机反代 origin 的问题（`Login.svelte` 改用 `shellApp()` 判断，重装清数据复验输入框为空）。脚本在 `workspace/real-qr-e2e.mjs`、`workspace/android-*.mjs`
- [ ] [需人工/真机补测] 桌面 Windows Toast 点击冷启动（`--conv=`/`TakeInitialConv()` 代码与桌面构建+verify 9/9 通过，未实际点 Toast）；Android SAF 系统目录选择 UI 往返（设备锁屏需 PIN，无法操作 DocumentsUI；代码编译通过）；壳进程崩溃重启后 token 动态获取（需注入 native 进程重启）；Inno Setup 中文安装包实际编译（环境无 ISCC）；真机验证中 WebView 直接访问开发网关自签 HTTPS 会因系统不信任开发根 CA 失败（开发期固有限制，生产公网证书不受影响）

## GitHub 展示与离线演示改版（2026-12-31）
- [x] README 重写：前后端都以「用即时通讯的用户 / 群关系转发内网资源」为主线，补充适用场景、核心模型、在线演示入口、客户端形态与截图；资源转发功能排在常规聊天 / 云盘之前
- [x] 离线演示数据改为资源转发主题（`demo.ts`）：服务覆盖 HTTP / TCP / UDP（SSH、Jellyfin、Ollama、PostgreSQL、Minecraft、WebDAV 共享目录、节点离线示例）；会话改写为群授权 / 个人授权 / 临时分享 / 端口映射讨论；补 `demoGrants()`/`demoTempShares()` 供「我分享的」只读展示
- [x] 纯演示站（`VITE_DEMO_ONLY`）默认落「服务」页，新增 `.demo-intro` 导览（节点注册 → 按关系授权 → 客户端映射），服务行可点「连接 / 打开」模拟 `127.0.0.1:<端口>` 映射并可停止 / 复制；纯演示站隐藏「退出离线演示并登录 / 返回登录」按钮；UI-SPEC 登记 §9
- [x] 验证：`npm test`（101/101）、`npm run typecheck`、`npm run web:build`；`VITE_DEMO_ONLY=1` 构建 + Playwright 验证默认落服务页、8 个示例服务、映射/停止/复制、我分享的（临时分享 2 + 授权 3）、群聊/文件/共享目录切换；1440×1000 与 390×844 无横向溢出（`scrollWidth === innerWidth`）；默认构建裸访 `/` 仍停登录页、`?demo=1` 仍落对话页
