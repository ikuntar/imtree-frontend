# imtree-frontend 待办

状态约定:[ ] 待办 · [~] 进行中 · [x] 完成。顶层设计见 DESIGN-FRONTEND.md;给后端的请求见 BACKEND-GAPS.md(编号 G-*/E-* 与之对应)。

## 待拍板(阻塞项)
- [ ] 把 BACKEND-GAPS.md 交给后端项目,取回 4 项决定:E-1 公共包/module 路径、G-20 自助 L1、G-9 /proxy 取向、G-1~3 接口形态
- [ ] G-7 CORS + WS Origin 白名单 —— 阻塞 Web 真联调
- [ ] 确认技术栈默认值:Web=Svelte、桌面=Wails、Android=Kotlin+Compose

## 阶段 0 契约与 spike
- [ ] 后端 docs 快照更新到 a26d68f(`交付说明.md` 提交号同步),并补入 OPEN-QUESTIONS.md(G-12)
- [ ] conformance/:TV-01~TV-12、帧字节样本(含 TV-11)、ERRORS 表驱动处理表(JSON)
- [ ] spike:浏览器(前端域名)→ 自签 CA 后端的 wss + fetch 连通性(混合内容/私网访问限制),结论写入 DESIGN §5
- [ ] spike:Android OkHttp 钉根 CA SPKI(TOFU)+ WebSocket 连通
- [ ] spike:gomobile bind + Go 1.26 兼容性(以 clid 本地 replace 引用试一次)
- [ ] spike:Wails 壳内嵌 clid(本地 replace),验证聊天(webview 内 TS)与引擎并存、两个 device_id 互不顶号
- [ ] 本地起 imtreed(bootstrap→邀请→核销)作为集成测试夹具,脚本化

## 阶段 1 协议核心(TS / Kotlin 并行,同一套夹具)
- [ ] 帧编解码(半包/粘包、长度前缀含头不含己、大端、rid 规则)
- [ ] 连接序(0x49)、AUTH 状态机(password/access_token)、AUTH_OK 参数
- [ ] 心跳(PING→PONG 回填 nonce)、断线退避重连、顶号/吊销处理
- [ ] refresh 全局串行 + 先持久化后使用(专项测试:并发/崩溃窗口)
- [ ] MSG 发送 + client_msg_id outbox(30 天窗,失败待人工态)、MSG_ACK(ok/duplicate)
- [ ] PULL 补拉、seq 空洞检测(二次仍缺→ERR_SEQ_GAP、游标不前进)、墓碑
- [ ] NOTE(read)、GRP_ADD/KICK/LEAVE、edit/revoke
- [ ] HTTP 客户端:Bearer、错误信封、两层 retryable、Retry-After、/files 分片上传(自记 idx)/下载/缩略图
- [ ] 对真实 imtreed 的集成测试:旅程一

## 阶段 2 聊天主路径(Web / Android 并行)
- [ ] 邀请核销注册(始终带 username/password)、登录、登出(本地,G-18 前)、改密、设备列表/吊销
- [ ] 会话列表/聊天页/未读/已读、断网发送队列、重连补拉
- [ ] Web:多标签页单连接(Web Locks leader + BroadcastChannel)
- [ ] Android:连接归 Service 单实例
- [ ] mock 层(会话列表/用户目录),单文件标注待删,G-1/2/3 落地后替换

## 阶段 3 转发与数据面
- [ ] 引擎宿主:StateStore(凭据库实现)、事件桥(依赖 E-1~E-4)
- [ ] 桌面壳 Windows:Wails 工程、套 apps/web、引擎嵌入、托盘、开机自启(默认关)、WebDAV 挂载(复用 clid 挂载函数)、装根 CA
- [ ] Platform 接口定稿(Mount/Unmount/TrustRootCA/SecretStore/Autostart/Tray)
- [ ] Web:发 L1 口令页(文本+二维码,依赖 G-20)、服务列表(依赖 G-5)、授权单人(2h)、转发到群、撤销、"打开本地映射"
- [ ] 云盘:选文件→分片上传(并发 2-4,续传)→消息附件;缩略图;下载(fetch 流)
- [ ] 大文件分流提示:>50MB 云盘分片、>100MB 引导共享目录、>4GB 仅共享目录
- [ ] Android:引擎接入(gomobile,前台服务绑 127.0.0.1)、息屏 30min 存活验证(后端 TASKS Q7)、SAF DocumentsProvider

## 阶段 4 管理员与硬化
- [ ] 管理员页:建号、建会话、邀请签发/吊销、审计查询
- [ ] 限速/退避/磁盘满/配额等错误体验
- [ ] 证书信任引导(装根 CA,Firefox/iOS 说明)
- [ ] 本地搜索(Web wa-sqlite+OPFS / Android FTS5),覆盖率披露
- [ ] Linux 桌面适配:WebKitGTK 支持范围、Platform 的 Linux 实现(gio/davfs2/rclone 选型;系统+NSS 装 CA;托盘降级)
- [ ] 验收:后端 DESIGN §9 三旅程 + 安全底线复测

## 备胎/挂账
- [ ] 若 E-1 迟迟无结论:engine/ 内 fork clid(须标注待回归上游,并保留回迁任务)
