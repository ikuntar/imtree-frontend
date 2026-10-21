# imtree 客户端顶层设计

状态:草案 v0(2026-10-21)· 基于后端文档包快照 c937849(后端现为 a26d68f,契约无变化,仅文档/REST 语义整理)
契约来源:`docs/`(后端文档包,只读快照,**不在此处改**)。本文只写前端自己的决定。
待确认/缺口:见 `BACKEND-GAPS.md`;任务:见 `TASKS.md`。

## 1. 范围与形态

| 形态 | 职责 | 状态 |
|---|---|---|
| Web(PWA) | 控制面:登录、会话/聊天、云盘、共享目录入口、发 L1 口令(文本+二维码)、服务授权/转发到群、管理员页 | 本仓库,并行 |
| Android 原生 | 主力端:聊天 + 云盘 + 小客户端能力(FGS 绑 127.0.0.1)+ SAF DocumentsProvider | 本仓库,并行 |
| Go 小客户端 | 贴口令→拆流→本地端口;Windows 挂载 | **后端仓库已有 `imtree-cli`**,本仓库不重做(见 §6) |
| PC 桌面壳 / WireGuard | 按需 | 暂不规划 |

非目标(跟随后端 DESIGN §1):后台推送、E2EE、音视频、公开注册、服务端全文搜索。

## 2. 总体结构:一份契约,多份实现

```
conformance/        语言无关的协议夹具(JSON/hex):TV-01~TV-12 + 帧字节样本 + 错误码处理表
packages/core-ts/   协议核心(TS,零依赖):帧编解码、AUTH 状态机、重连补拉、outbox、分片上传
apps/web/           Web UI(消费 core-ts)
apps/android/       Android(Kotlin + Compose;协议核心 Kotlin 实现,同一套夹具验收)
docs/               后端契约快照(只读)
```

- 协议核心有 **TS 与 Kotlin 两份实现**(并行开发的代价),防漂移靠 `conformance/` 同一套夹具:两边 CI 都必须全过,夹具即第一份真相副本,字节级对拍后端 TV-11。
- 分层(两端同构):传输(WS / 将来裸 TCP)→ 会话引擎(AUTH、心跳、重连、PULL、outbox)→ 存储抽象(Web=IndexedDB,Android=Room/SQLite)→ UI 只订阅状态,不碰帧。
- 引擎对外只暴露**状态 + 命令**(`sendText(conv, body)`、`openConv`、`uploadFile`…),UI 不见 rid/seq 细节。

## 3. 必须从架构上规避的坑(来自对契约的推演)

1. **同 device_id 重复 AUTH = 顶号**(PROTOCOL §3.4)。Web 多标签页共享一个 device_id 会互踢 → **一个浏览器只保留一条 WS**:Web Locks 选 leader 持连接,其他标签页经 BroadcastChannel 读状态/发命令(SharedWorker 在 Android Chrome 等环境不稳,不作主方案)。Android 同理:连接归 Service 单实例。
2. **refresh 一次性 + 旧值重放吊销全部会话**(§3.1/TV-07)。刷新必须**全局串行**(Web Locks / 单进程互斥),**先持久化新 refresh,再使用**;遇 `ERR_TOKEN_REVOKED` 清凭证引导重登,**绝不自动重试**。崩溃/重试窗口是主要风险点,需专项测试。
3. **登录/续期只有 WS 的 AUTH 帧**,HTTP 面(/v1、/files、/proxy)只认 AUTH_OK 下发的 access。→ 传输与 AUTH 先于一切 HTTP 能力;HTTP 客户端从会话引擎取 access,过期由引擎续期。
4. **HTTP 只认 Bearer 头**(不收 Cookie/query)。`<img>`/`<a download>`/`<iframe>` 带不了头 → 文件与缩略图一律 `fetch`→Blob URL(带缓存与回收);大文件下载走 fetch 流写盘(File System Access / StreamSaver 类方案,按平台降级)。
5. **seq 单真相**:排序只比 seq;消息列表以 `(conv_id, seq)` 为键;空洞检测按 §4.4(二次 PULL 仍缺则报 `ERR_SEQ_GAP`、游标不前进);墓碑行游标正常越过、不入搜索。
6. **outbox 必须有显式"失败待人工"态**:`ERR_FILE_RECYCLED`/`ERR_TOKEN_REVOKED`/`ERR_MSG_TOO_LARGE` 禁止自动重试;重试策略按 ERRORS.md 表驱动(从夹具生成,不手写 switch)。
7. **两层 retryable**:帧层看 ERR.retryable/after_ms;HTTP 层看 `error.retryable` + `Retry-After`;**不得因 5xx 自动重试**;`ERR_QUOTA_EXCEEDED` 在帧层=群满、在 /files=个人配额。
8. **时间戳**:`msg_ts`/`edited_at` 是 epoch **毫秒**;RFC3339 仅用于少数字符串字段(L1 `expires_at`)。`/v1/devices.last_seen`、grants `exp` 却是**秒**(G-19)。统一在边界层归一为 ms number。
9. **PING 必须回 PONG**(回填 nonce);`heartbeat_interval` 取 AUTH_OK 下发值(文档"示意 25"与实际 15 不一致,以下发为准)。收不到 ERR 的连接关闭也按协议错误处理(ERRORS §6①)。
10. **客户端发送 MSG 必须省略 seq**,唯一例外 `kind=edit`(=目标 seq,代码如此,文档字段表漏写,见 BACKEND-GAPS)。
11. **纯核销邀请有 FK 隐患**:注册始终带 username/password(API §5-11)。
12. **证书**:自签 CA。Android/小客户端 pin 根 CA 的 SPKI SHA-256(TOFU+口令带外验证);Web 只能依赖系统/浏览器信任库 → 首次接入页提供"安装根 CA"引导(含 Firefox 独立库、iOS 手动启用),"忽略警告"仅列最低档。

## 4. 已决定的假设(可否决)

| 项 | 默认 | 备注 |
|---|---|---|
| Web 栈 | TypeScript + Vite + Svelte | 包小、响应式状态简单;核心包无框架依赖,可换 UI 层 |
| Web 部署 | **独立域名/端口,后端开 CORS**(用户拍板 2026-10-21) | 衍生后果见 §5 |
| Android 栈 | Kotlin + Jetpack Compose,OkHttp WebSocket | 协议核心 Kotlin 实现(见 §2);Go 核+gomobile 作为备选,待 §6 |
| 本地存储 | Web=IndexedDB;Android=Room | 本地搜索(FTS5/trigram)放二期,Web 需 wa-sqlite+OPFS |
| 同步 | 快速档(last_read_seq 前 200)+后台全量(500/批,断点续拉),移动网络默认只拉快速档 | 跟随 PARAMS Q16 |
| 上传 | 8MiB 分片,并发 2-4;断点续传**客户端自记已成功 idx**(服务端 chunks 恒空,API §5-3);>50MB 引导走云盘分片,>100MB 单文件上限引导共享目录 | |
| 仓库/分支 | 单仓、单 `main`;commit `feat:/fix:/docs:/chore:`+中文;每个可跑状态一提交 | 小项目约定 |

## 5. 独立域名部署的后果(必须提前知道)

- **后端必须加 CORS**:允许前端 Origin、`Authorization`/`Content-Type`/`If-Match`/`Range` 请求头,暴露 `Retry-After`/`ETag`/`Content-Range`;预检 OPTIONS 要免鉴权。目前后端无任何 CORS 代码。
- **WS 当前 `CheckOrigin` 全放行**(TODO P2),生产应收紧为 Origin 白名单——配合独立域名一并做。
- **`/proxy/*`(网页七层代理)在独立域名下无法直接嵌入**:iframe/跳转无法带 Bearer;Service Worker 只能拦截自己 Origin 的请求,管不到跨域的 `/proxy`。可选解法需后端配合(见 BACKEND-GAPS G-9):短时票据(ticket)、或为 /proxy 另给同源入口、或 Web 不承载七层代理(只提供"发口令/授权",访问交给小客户端)。**在拍板前 Web 不做 /proxy 嵌入。**
- 证书:前端域名与后端 API 的信任需分别解决(前端若是正规域名+公网证书,API 仍是自签 CA → 浏览器需信任根 CA,且混合内容/私网访问限制要实测)。**这是个高风险项,阶段 0 做一次真机/真浏览器连通性 spike。**

## 6. 小客户端与 Android(待决)

- 后端 `cmd/imtree-cli` 已实现 L1 口令登录、服务表、本地端口映射、Windows 挂载、trust-ca,但在 `internal/clid`(Go internal 包,外部模块不可导入)。
- Android 要在 FGS 里跑"小客户端"能力,选项:
  - A. Kotlin 重写拆流/端口映射(与 TS/Kotlin 两份协议核心一致,无 gomobile 构建链,但多一份 DATA/yamux 之外的转发逻辑——注意客户端腿只走帧 DATA,不涉及 yamux);
  - B. 后端把 `clid` 提升为可导入的公共包(如 `pkg/imtreeclient`),Android 用 gomobile 封装;
  - C. 先只做聊天+云盘,小客户端能力二期。
- 默认假设:**C 起步,A/B 在阶段 3 前用 spike 定**。需要后端侧决定是否开放公共包。

## 7. 阶段与验收

- **阶段 0 契约与 spike**:BACKEND-GAPS 反馈;夹具生成(TV-01~12+帧字节);浏览器连通 spike(自签 CA+CORS+wss);Android pinning spike。
- **阶段 1 协议核心**(TS/Kotlin 并行):夹具全过 + 对真实 imtreed 的集成测试(起本地服务跑旅程一"双人聊天+杀进程重连补拉")。
- **阶段 2 聊天主路径**:登录/注册(邀请核销)→会话→收发→补拉→已读→outbox 断网重发;依赖后端补"会话列表/用户目录"(G-1/G-2),缺则用 mock 层顶住,**mock 必须在一个文件里、标注待删**。
- **阶段 3 云盘与服务**:分片上传/续传/下载/缩略图;服务授权与"转发到群";L1 口令页;Android 小客户端能力。
- **阶段 4 管理员与硬化**:邀请/用户/审计页;限速/退避体验;证书引导;搜索(二期)。

每阶段:验证 + commit + push 远程(Gitea);意外深查,必要时调计划。验收对齐后端 DESIGN §9 三条旅程与安全底线复测。
