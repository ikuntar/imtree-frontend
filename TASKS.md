# imtree-frontend 待办

状态约定:[ ] 待办 · [~] 进行中 · [x] 完成。顶层设计见 DESIGN-FRONTEND.md;给后端的请求见 BACKEND-GAPS.md(编号 G-*/E-* 与之对应)。

## 待拍板(阻塞项)
- [x] 把 BACKEND-GAPS.md 交给后端项目,取回 4 项决定 —— 2026-10-22 已裁决并实现(见 VERIFY-2026-10-22.md)
- [x] G-7 CORS + WS Origin 白名单 —— 已实现,实测通过
- [ ] 确认技术栈默认值:Web=Svelte、桌面=Wails、Android=Kotlin+Compose

## 已由后端解决(2026-10-22 验收)
- [x] G-1 会话列表 / G-2 用户目录 / G-3 自助建会话 / G-6 对端已读 / G-8 current / G-18 登出 / G-4 群名 / G-5 服务清单
- [x] G-10/G-11/G-13/G-19 文档口径;G-12 OPEN-QUESTIONS 已随快照同步
- [x] G-14 撤回授权(含真实安全缺口修复)/ G-16 注册流程 / G-17 用户名唯一
- [x] G-20 自助 L1;E-1~E-5、E-7、E-8 引擎改造
- [x] 第二批改动已交付并验收(74ebd82):rid=0、Map 端口、schema 注释、module 路径定档不改、--parent-pid、android/arm64 产物、安卓回环可见性落档 —— 见 VERIFY-2026-10-22.md 第二批
- [ ] 安卓真机三件事待做:lib*.so 形式 exec、FGS 拉起+父进程自退、息屏 30min 存活
  (原 `updated_ts` 秒精度:前端本地按 msg_ts 排序覆盖,判定不追,见 VERIFY)

## 阶段 0 契约与 spike
- [x] 后端 docs 快照更新到 0e7aa27(含 OPEN-QUESTIONS/BACKEND-GAPS/MODULES 等)(`交付说明.md` 提交号同步),并补入 OPEN-QUESTIONS.md(G-12)
- [ ] conformance/:TV-01~TV-12、帧字节样本(含 TV-11)、ERRORS 表驱动处理表(JSON)
- [ ] spike:浏览器(前端域名)→ 自签 CA 后端的 wss + fetch 连通性(混合内容/私网访问限制),结论写入 DESIGN §5
- [ ] spike:Android OkHttp 钉根 CA SPKI(TOFU)+ WebSocket 连通
- [x] 外部模块能否导入 pkg/imtreeclient —— 已验证(go.work+replace 编译通过)
- [ ] spike:Android 守护模式真机验证(Go 二进制 exec、FGS、socket;E-6 取消后的新路线)
- [ ] spike:Wails 壳内嵌 clid(本地 replace),验证聊天(webview 内 TS)与引擎并存、两个 device_id 互不顶号
- [ ] 本地起 imtreed(bootstrap→邀请→核销)作为集成测试夹具,脚本化

## 阶段 1 协议核心(TS 已完成首刀;Kotlin 待开始,同一套夹具)
- [x] 帧编解码(半包/粘包、长度前缀含头不含己、大端、rid 规则)—— `test/frame.test.ts` 对拍 TV-11
- [x] 连接序(0x49)、AUTH(password/access_token)、AUTH_OK 参数 —— 真链通过
- [x] 心跳(PING→PONG 回填 nonce/rid)、自动重连退避循环(start/stop)
- [x] refresh 串行 + 先持久化后使用 —— `credentials.ts` single-flight;测试覆盖并发/落盘失败(TV-07 不重放)
- [x] 发送队列(断网不丢、联网自动补发、重启保留待做)、自动重连退避、主动 reconnect()
- [x] MSG 发送 + client_msg_id 幂等重发、MSG_ACK(ok/duplicate)—— 真链 duplicate 同 seq 通过
- [x] NOTE(read)、GRP_ADD/KICK/LEAVE、edit/revoke —— 真链通(编辑受后端 BUG-EDIT-AUTHZ 阻塞,已挂跳过断言)
- [x] 本地存储:快照序列化 + 落盘实现(原子写),重启后消息/游标仍在
- [x] PULL 补拉、seq 空洞检测(二次仍缺→ERR_SEQ_GAP、游标不前进)、墓碑游标越过
- [ ] (已并入上一行)
- [ ] HTTP 客户端:Bearer、错误信封、两层 retryable、Retry-After、/files 分片上传(自记 idx)/下载/缩略图
- [x] 对真实 imtreed 的集成测试:`scripts/e2e-core.py`(11 项:登录/建会话/发消息幂等/断线/补拉)

## 阶段 2 聊天主路径(Web / Android 并行)
- [ ] 邀请核销注册(始终带 username/password)、登录、登出(本地,G-18 前)、改密、设备列表/吊销
- [ ] 会话列表/聊天页/未读/已读、断网发送队列、重连补拉
- [ ] Web:多标签页单连接(Web Locks leader + BroadcastChannel)
- [ ] Android:连接归 Service 单实例
- [x] mock 层不再需要(G-1/2/3 已落地)

## 阶段 3 转发与数据面
- [ ] 引擎宿主:StateStore(系统凭据库实现)、事件桥(E-1~E-5 已交付)
- [ ] go.work 接入后端本地克隆(module 仍为 imtree;CI 需 checkout 后端)
- [ ] 桌面壳 Windows:Wails 工程、套 apps/web、引擎嵌入、托盘、开机自启(默认关)、WebDAV 挂载(复用 clid 挂载函数)、装根 CA
- [ ] Platform 接口定稿(Mount/Unmount/TrustRootCA/SecretStore/Autostart/Tray)
- [ ] Web:发 L1 口令页(文本+二维码,依赖 G-20)、服务列表(依赖 G-5)、授权单人(2h)、转发到群、撤销、"打开本地映射"
- [ ] 云盘:选文件→分片上传(并发 2-4,续传)→消息附件;缩略图;下载(fetch 流)
- [ ] 大文件分流提示:>50MB 云盘分片、>100MB 引导共享目录、>4GB 仅共享目录
- [ ] Android:守护模式接入(前台服务拉起引擎、绑 127.0.0.1)、息屏 30min 存活验证、SAF DocumentsProvider

## 阶段 4 管理员与硬化
- [ ] 管理员页:建号、建会话、邀请签发/吊销、审计查询
- [ ] 限速/退避/磁盘满/配额等错误体验
- [ ] 证书信任引导(装根 CA,Firefox/iOS 说明)
- [ ] 本地搜索(Web wa-sqlite+OPFS / Android FTS5),覆盖率披露
- [ ] Linux 桌面适配:WebKitGTK 支持范围、Platform 的 Linux 实现(gio/davfs2/rclone 选型;系统+NSS 装 CA;托盘降级)
- [ ] 验收:后端 DESIGN §9 三旅程 + 安全底线复测

## 待后端修(BACKEND-BUGS-2026-10-22.md)
- [ ] BUG-EDIT-AUTHZ:编辑落库但回 ERR_SCOPE_DENIED(阻塞编辑功能)
- [ ] BUG-OFFLINE-UPDATE:离线期间编辑/撤回补拉拿不到(撤回对离线方不生效)
- [ ] sender_id 裸 id/principal 形态文档化;heartbeat_interval 25 vs 15

## 备胎/挂账
- [ ] 若 E-1 迟迟无结论:engine/ 内 fork clid(须标注待回归上游,并保留回迁任务)
