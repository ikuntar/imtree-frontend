# imtree 客户端顶层设计

状态:v3(2026-12-24)· 契约快照取自后端 `82883e7`(见 `交付说明.md`);G/E 系列诉求已全部处置,不再逐条追
契约来源:`docs/`(后端文档包,只读快照,**不在此处改**)。本文只写前端自己的决定(结构/不变量/假设)。
开发路线与验收:`PLAN-FRONTEND.md`(M0–M8);任务勾选:`TASKS.md`;给后端的请求:`BACKEND-REQUESTS-batch3.md`;
界面规范(风格/布局/状态/文案口径):`UI-SPEC.md`。
前两批诉求的原文与后端裁决:后端仓库 `docs/BACKEND-GAPS.md`;验收记录:`archive/VERIFY-2026-10-22.md`。

## 1. 范围与形态

浏览器无法监听本地 TCP/UDP 端口、无法挂载盘符,所以"服务资源转发/WebDAV 挂载"这类**数据面**能力 Web 做不了,必须由原生端承担。分工:

| 形态 | 职责 | 备注 |
|---|---|---|
| Web(PWA) | **控制面**:登录/注册、聊天、云盘、发 L1 口令(文本+二维码)、服务授权/转发到群、管理员页;"一键打开本地映射" | 独立部署(ECS 公网 IP + 公共 CA 证书) |
| 桌面壳(Windows 优先;Linux/macOS 后补) | Web UI 套壳 + **内嵌 Go 转发引擎** + 平台适配(托盘/自启/WebDAV 挂载/装根 CA) | Wails(Go+WebView) |
| Android | 原生 Kotlin 壳(`MainActivity` + `EngineService` 前台服务,`FOREGROUND_SERVICE_DATA_SYNC`)+ WebView 复用 `apps/web` 同一份界面 + 本机 Go 进程 `libimtreeshell.so`(固定监听 `127.0.0.1:47821`,WebView origin 由此稳定;该进程提供静态资源、到云端的反代与 `/__shell/*` 能力令牌鉴权控制面,进程内直接跑后端 `pkg/imtreeclient`);SAF DocumentsProvider 仍为待办 | Kotlin 壳 + WebView;无第二份 Kotlin 协议核心、无 Room、无 gomobile |
| 命令行(无桌面 Linux/服务器) | 后端已有 `imtree-cli`,Web 发口令即可 | 本仓库不重做 |

非目标(跟随后端 DESIGN §1):后台推送、E2EE、音视频、公开注册、服务端全文搜索。

## 2. 总体结构:一份协议核心 + 一份转发引擎

```
conformance/        语言无关的协议夹具(JSON/hex):TV-01~TV-12 + 帧字节样本 + 错误码处理表
packages/core-ts/   聊天/云盘协议核心(TS,零依赖):帧、AUTH、重连补拉、outbox、分片上传
apps/web/           Web UI(Svelte,消费 core-ts)
apps/desktop/       桌面壳:Wails 工程;前端=apps/web 同一份 UI;Go 侧=引擎宿主+平台适配
apps/android/       Android:Kotlin 壳(MainActivity + 前台服务)+ WebView(复用 apps/web 构建产物)+ 本机 Go 进程 libimtreeshell.so(复用后端 pkg/imtreeclient;无 Kotlin 协议核心、无 Room、无 gomobile)
engine/             (若后端不提供公共包的过渡方案)引擎宿主封装;依赖后端 clid 公共包
docs/               后端契约快照(只读)
```

- **聊天协议核心只有 TS 一份**(`packages/core-ts`):`apps/web` 与桌面壳共用,Android WebView 复用同一份 Web 构建产物;防漂移靠 `conformance/` 同一套夹具,字节级对拍后端 TV-11。
- **转发引擎只有一份(后端 Go `pkg/imtreeclient`)**,桌面壳进程内嵌入、Android 作为 `libimtreeshell.so` 子进程、CLI 三处共用——这是 G-15/E 系列的原因。引擎不进 TS。
- 桌面壳里的聊天**直接复用 core-ts**(webview 内运行),不在 Go 里再写一套网络层。聊天会话与引擎会话是**两条独立连接、两个 device_id、两套凭证**(见 §3-2)。
- 分层(聊天):传输(WS)→ 会话引擎(AUTH/心跳/重连/PULL/outbox)→ 存储抽象(Web 与 Android 都是 IndexedDB;Android 是 WebView 同源 IndexedDB,固定回环端口保证 origin 稳定)→ UI 只订阅状态,不碰帧。
- 对 UI 只暴露**状态 + 命令**(`sendText(conv,body)`、`openConv`、`uploadFile`…),不暴露 rid/seq 细节。

### 桌面壳的平台适配接口(Go)
所有平台相关能力收进一个接口,按平台各一份实现,UI 与引擎不感知:

```
type Platform interface {
    MountWebDAV(ep Endpoint, opts MountOpts) error   // Windows: net use/UNC/.reg;Linux: gio mount / davfs2 / rclone(待定)
    Unmount(target string) error
    TrustRootCA(pem []byte) error                    // Windows 系统库;Linux 系统库 + NSS(浏览器)
    SecretStore() SecretStore                        // 凭据库:Windows Credential Manager / Linux Secret Service
    Autostart(enable bool) error
    Tray() Tray                                      // 托盘/通知(GNOME 需 AppIndicator,运行期探测并降级)
}
```
Windows 先做;Linux 后补实现即可,不动 UI。Linux 的 WebKitGTK 版本(4.0/4.1)、发行版打包范围需明确后再承诺。

## 3. 必须从架构上规避的坑(来自对契约与后端源码的推演)

0. **应答关联必须"帧型 + rid"双键**(实测 2026-10-22):服务端投递 MSG 时沿用发送方 rid,与本地请求 rid 可能撞号;只按 rid 关联会把投递误判成应答。
1. **同 device_id 重复 AUTH = 顶号**(PROTOCOL §3.4)。Web 多标签页共用一个 device_id 会互踢 → **一个浏览器只保留一条 WS**:Web Locks 选 leader 持连接,其他标签页经 BroadcastChannel 读状态/发命令。Android 只有一个 WebView 实例,天然单连接(Web Locks 同样生效)。引擎的 device_id 必须与聊天的不同且唯一(E-5;现 clid 默认 `"clid"`,多机会互踢)。
2. **refresh 一次性 + 旧值重放吊销全部会话**(§3.1/TV-07)。三个使用者(聊天、引擎、其他标签页)**绝不共用同一 refresh**。刷新必须全局串行,**先持久化新 refresh 再使用**;遇 `ERR_TOKEN_REVOKED` 清凭证引导重登,绝不自动重试。引擎侧同理(E-2)。
3. **登录/续期只有 WS 的 AUTH 帧**,HTTP 面只认 AUTH_OK 的 access。传输与 AUTH 先于一切 HTTP 能力。
4. **HTTP 只认 Bearer 头**(不收 Cookie/query)。`<img>`/`<a download>`/`<iframe>` 带不了头 → 文件与缩略图一律 `fetch`→Blob URL(带缓存与回收);大文件 fetch 流写盘(按平台降级)。
4.5 **会话列表排序不能只靠 `updated_ts`**:后端 `updated_ts` 只有秒精度(同秒按 conv_id 字典序),刚收到消息的会话可能不置顶。前端本地按"最后一条消息的 msg_ts(毫秒)+ seq"自行排序,`updated_ts` 仅作服务端分页顺序。
5. **seq 单真相**:排序只比 seq;`(conv_id, seq)` 为键;空洞按 §4.4 处理(二次 PULL 仍缺报 `ERR_SEQ_GAP`、游标不前进);墓碑游标越过、不入搜索。
6. **outbox 要有"失败待人工"态**:`ERR_FILE_RECYCLED`/`ERR_TOKEN_REVOKED`/`ERR_MSG_TOO_LARGE` 禁止自动重试;重试策略按 ERRORS.md 表驱动(从夹具生成,不手写 switch)。
7. **两层 retryable**:帧层看 ERR.retryable/after_ms;HTTP 看 `error.retryable` + `Retry-After`;不得因 5xx 自动重试;`ERR_QUOTA_EXCEEDED` 帧层=群满、/files=个人配额。
8. **时间戳**:`msg_ts`/`updated_at` 是 epoch **毫秒**;`/v1/devices.last_seen`、grants `exp`、`/v1/admin/mail.updated_at` 是**秒**;L1 `expires_at` 是 RFC3339(G-19)。边界层统一归一为 ms number。消息不可编辑(2026-12-24),`edited_at` 仅历史兼容。
9. **PING 必须回 PONG**(回填 nonce);`heartbeat_interval` 取 AUTH_OK 值。收不到 ERR 的连接关闭也按协议错误处理(ERRORS §6①)。
10. **客户端发 MSG 必须省略 seq**(消息不可编辑,没有例外;`kind=edit` 已于 2026-12-24 从协议移除,旧帧回 `ERR_BAD_FRAME` 并断连)。
11. **纯核销邀请有 FK 隐患**:注册始终带 username/password(API §5-11)。
12. **证书(2026-10-22 修订)**:两套信任并存。**浏览器路径**=ECS 公网 IP 的 Let's Encrypt IP 证书(shortlived,约 6 天自动续期,零操作,不买域名,PLAN D2),后端 HTTPS 口加载外部证书。**原生路径**=自签 CA:原生端 pin 根 CA 的 SPKI SHA-256(TOFU+口令带外验证),帧口 8444 与节点口 8445(mTLS)继续用自带 CA。浏览器路径走不通时退回自签 CA + "安装根 CA"引导(Firefox 独立库、iOS 手动启用),桌面壳可经 `Platform.TrustRootCA` 一键安装。
13. ~~口令(L1)只有管理员能签~~ **已解决**(G-20):任意登录用户可自助签发,但只能给本人。
14. ~~引擎登录态只在内存~~ **已解决**(E-2):`StateStore` 先落盘后使用,引擎重启免新 L1;宿主侧负责凭据库实现。

## 4. 已决定的假设(可否决)

| 项 | 默认 | 备注 |
|---|---|---|
| Web 栈 | TypeScript + Vite + Svelte | 核心包无框架依赖 |
| Web 部署 | **独立部署(ECS 公网 IP + 公共 CA 证书),后端开 CORS**(用户拍板不买域名、客户端零操作) | 后果见 §5 |
| 桌面壳 | **Wails**(Go+WebView2)内嵌引擎;退路=Tauri+imtree-cli sidecar(需后端加守护模式 E-7) | 用户已认可 |
| Android | 原生 Kotlin 壳(MainActivity + EngineService 前台服务)+ WebView + 本机 Go 进程(**守护模式子进程**,二进制名 `libimtreeshell.so`,固定回环 47821) | 真机 spike 已过(2026-12-01,LG G8/Android 10/arm64);实现见 `docs/ANDROID.md` |
| 本地存储 | Web=IndexedDB;Android 同为 WebView IndexedDB(固定 origin) | Room 不做;本地搜索(FTS5/trigram)二期 |
| 同步 | 快速档(last_read_seq 前 200)+后台全量(500/批,断点续拉),移动网络默认只拉快速档 | PARAMS Q16 |
| 上传 | 8MiB 分片,并发 2-4;断点续传**客户端自记已成功 idx**(服务端 chunks 恒空,API §5-3);>50MB 引导走云盘分片,>100MB 单文件上限引导共享目录 | |
| Git | 单仓、单 `main`;`feat:/fix:/docs:/chore:`+中文;每个可跑状态一提交 | |

## 5. 独立部署的后果

- **后端必须加 CORS 与 WS Origin 白名单**(G-7);桌面壳 WebView Origin 也要纳入。
- **`/proxy/*` 在独立域名下无法由浏览器直接使用**(带不了 Bearer,SW 管不到跨域)。有桌面引擎/Android 后,网页服务访问改为"**引擎映射到 127.0.0.1:端口,网页提供一键打开**",**已定(G-9 选 ③)**:Web 不承载七层代理。Android 引擎可选显式局域网绑定(0.0.0.0),默认关。
- **证书路线(待 S1 实测)**:Web 用 ECS 公网 IP 的 Let's Encrypt IP 证书,零操作;风险=80/443 可达性、6 天续期、续期失败的全体故障。退路=自签 CA + 引导页。
- **Web 不直连局域网节点(D6,已定)**:浏览器连私网地址有混合内容、公共 CA 不给私网 IP 发证、Chrome 本地网络访问权限弹窗三道门槛;Web 一律经云端流式转发,局域网直连只由桌面壳/Android 引擎提供。
- **续期时序(2026-10-29 契约更新后重写)**:
  - 后端新增 `POST /v1/token/refresh`(API §1.21),PROTOCOL §3.1 明确:**长开标签续期必须用它**;
    "新开连接 + refresh 做 AUTH"会登记设备、把同 device_id 的旧连接踢掉(`ERR_SESSION_SUPERSEDED`),
    而该端点**只轮换凭证、不登记设备**。
  - 前端据此:`ChatService.renew()` 改为 HTTP 续期(不重连);`refresh` 一次性 → 提交前 `claimRefresh` 声明、
    成功后**先落盘新值再使用**;同一个值绝不发第二次(否则触发服务端全端吊销)。
  - HTTP 401 兜底触发同一路径(single-flight);`ERR_TOKEN_REVOKED` / `ERR_ACCOUNT_DISABLED` 直接进
    「需要重新登录」,不自动重试。
  - 实测(backend `c279384`,`access_ttl=10s`):到期后 WS **连接对象不变**、`expires_at` 前移、
    状态保持在线、无 `ERR_SESSION_SUPERSEDED`。
  - S3 早期结论(顶号窗口先到 ACK 再断)仍成立,但现在只在"冷启动 AUTH 用 refresh"这一条路径上出现。

- **变更同步(`rev` + `/changes`,2026-10-29;2026-12-24 编辑移除后只同步撤回)**:PULL 只按 seq 补新消息,而撤回是**原地改写旧 seq**,
  离线期间发生的撤回单纯 PULL 永远看不到(旧实现只能"重连后重拉最近 50 条"猜)。
  现在:`GET /v1/convs` 的 `rev` 当会话级游标,本地 `ConvState.revCursor` 记录"已应用到哪一代";
  上线/刷列表后 `rev > revCursor` 才请求 `GET /v1/convs/{id}/changes?since_rev=`,按 seq 覆盖(幂等),
  游标置为响应 `rev`,`has_more` 时继续。首次见到某会话即对齐游标,不做历史回填。
  **坑**:任何重建 `ConvState` 的路径(刷列表、收消息、已读)都必须把 `revCursor` 原样带过 ——
  丢了它等于每次刷列表都清空游标,同步逻辑会永远认为"第一次见"而一条也不拉。

## 6. 转发引擎(2026-10-22 验收后更新)

结论:**不重写,复用后端 `pkg/imtreeclient`(原 `internal/clid` 已迁出)**。已落地并经真链验证:
- E-1 公共包(module 路径仍 `imtree` → 前端用 `go.work`+`replace` 指向后端本地克隆;**不能 `go get`**)。
- E-2 StateStore(先落盘后使用 refresh)、E-3 Map/Unmap/Status(监听与会话解耦)、E-4 事件、E-5 `eng-<hex16>` 稳定 device_id、E-7 守护模式、E-8 `CAPEM`。
- **E-6 gomobile 被后端放弃**(历史结论,已由实际实现替代):Android 已走守护模式落地 —— Kotlin 壳(`MainActivity` + `EngineService` 前台服务)拉起本机 Go 进程,二进制名 `libimtreeshell.so` 放进 `jniLibs`(绕过 Android 10+ 对可写目录 `execve` 的限制),固定回环 `127.0.0.1:47821`。2026-12-01 真机(LG G8 / Android 10 / arm64)已验:进程随前台服务存活、配对启动、按需映射与数据面均通过。
- 遗留:`Map` 不能指定本地端口(只能自动分配;固定端口需启动配置),已向后端提出。

宿主侧(本仓库)负责:StateStore 的凭据库实现、事件→UI 桥、配对流程(Web 发 L1 → 用户在桌面壳/Android 粘贴或扫码 → 引擎登录)。

**前置依赖**:G-20(普通用户自助签发 L1)。否则只有管理员能给设备配对。

过渡方案(若后端公共包迟迟不来):`engine/` 目录 fork `clid` 一份并标注"待回归上游",成本是漂移;**不推荐**,只作为阻塞时的备胎,须在 TASKS 里挂回迁任务。

## 6.5 协议核心已落地部分(TS,2026-10-22)

`packages/core-ts`(零运行时依赖):帧编解码 / 首字节协商 / AUTH(口令与 refresh) / 心跳 /
发送队列(断网不丢、同 client_msg_id 补发)/ 补拉与空洞检测 / 自动重连退避 / 错误码表驱动重试。
传输已两种:`NodeTcpTransport`(帧口 8444,自签 CA pin)与 `WebSocketTransport`(浏览器 + Node,
后端 `/ws`,首条二进制消息为 0x49、此后一条消息一帧);同一套集成断言在两种传输下都跑。
另含:发送队列、自动重连退避、续期串行(先落盘后用)、群管理、撤回、本地快照存储(Node 原子写)。
**门面 `ChatService`**(界面唯一入口):登录/会话列表/打开会话/发送/已读/撤回/建会话/群管理/找人,
外加持久化装配(写穿存储 + 凭证库 + 队列恢复)与续期调度(提前 5 分钟主动重连 + refresh 轮换)。
单测 58 项 + 真链集成 26 项(TCP/WS 各一遍,含门面 7 项)全过。
本地存储:`PersistentStore`(内存热缓存同步读 + **按脏键写穿**到键值后端 `IdbKv`/`MemoryKv`),
凭证与发送队列同库持久化(`KvCredentials` / `OutboxPersistence`),重启后待发消息按原 `client_msg_id` 续发。
~~已知不足(2026-10-22):补拉带回的已编辑正文会被丢弃~~ **最终口径(2026-12-24)**:消息不可编辑,同 seq 非墓碑重复投递一律忽略;撤回墓碑是终态,之后到达的旧正文不得复活。

## 10. 云盘与附件(M3 设计,2026-10-29)

契约面:`docs/API.md` §2(`/files/*`)。下面是前端自己的决定,不改后端契约。

### 10.1 上传:一次哈希、一次 initiate、N 片并发、一次 complete

1. **流式算 sha256**(不整文件进内存):`Blob.slice(0, 8MiB)` 逐块喂给**零依赖自研增量实现 `packages/core-ts/src/sha256.ts`**(WebCrypto 的 `digest` 不支持增量)。边算边报进度(这是唯一的"准备"阶段)。
2. `POST /files`:`{name, size, sha256, chunk_size: 8MiB, mime, expect_message: true}`。
   `expect_message=true` 让服务端自动 hold 30 天——附件消息引用它,不续命会被 GC 回收。
3. **分片并发 2~4**(自用默认 3):`PUT /files/{id}/chunks/{idx}`,裸字节,不 multipart。
   并发上限按内存与后端 `KindUpload` 限速(10/分钟 initiate)折中;失败片退避重试 2 次。
4. `POST /files/{id}/complete`:**不声明分片 hash**(`chunks` 留空),让服务端自己算——
   声明了只会把"服务端的账"和"客户端的账"混在一起,出错更难定位。
5. `422 ERR_HASH_MISMATCH` → 按 `bad_chunks` **只重传这些 idx** 再 complete,最多 2 轮;
   仍失败 → 归"失败待人工",给"重新上传"(新 initiate,不复用旧 file_id)。
6. 完成后:以 `head.attachments: [{file_id, name, size, mime, sha256}]` 发一条消息。

### 10.2 断点续传:账在客户端

服务端 initiate 返回的 `chunks` **恒为空**(API §2.1 明写),所以"哪些片传过了"只能客户端记:

- IndexedDB 里一条 `upload:{file_id}` 记录:`{fileId, name, size, sha256, chunkSize, done: number[], createdAt}`;
- 每片成功即写穿(与消息同一套 `PersistentStore` 旁路,单独分区 `uploads`);
- 失败/刷新/重启后:同一 `file_id` 继续传,跳过 `done` 里的 idx;
- **24 小时**是服务端上传会话的上限(过期回 `410 ERR_UPLOAD_EXPIRED`):本地记录超过 24h 直接丢弃并重新 initiate。

### 10.3 下载与预览

- `GET /files/{id}` 需要 Bearer → 一律 `fetch` 成 `Blob`(`<img>`/`<a>` 带不了头,这是 DESIGN §3-4 的老坑)。
- 缩略图两档:`?size=256` 列表用、`?size=1024` 大图预览用;`thumb_status=none|failed` 时显示文件名首字+类型,
  不显示破图。
- Blob URL 用 LRU(上限 40 条)持住并及时 `revokeObjectURL`;离开会话即回收该会话的 URL。
- 大文件:支持 File System Access API 的浏览器流式写盘(`showSaveFilePicker` → `createWritable`);
  不支持则整包 Blob,并在 >200MB 时先提示"这个尺寸在浏览器里可能占满内存"。

### 10.4 阈值与分流(前后端一致)

| 条件 | 表现 |
|---|---|
| `size > 100MiB`(默认单文件上限) | 上传前就拦住:"超过单文件上限,请走共享目录";不发起 initiate |
| `size > 50MiB` | 允许,但提示"会分 N 片,预计约 X 秒"(按当前实测吞吐估) |
| `size > 4GiB`(硬顶) | 直接引导共享目录 |
| 413 `ERR_FILE_TOO_LARGE` | 兜底(管理员调过上限时):同上文案 |
| 507 `ERR_QUOTA_EXCEEDED` / `ERR_STORAGE_FULL` | "空间不够" + 指出下一步(清云盘 / 找管理员) |
| 410 `ERR_UPLOAD_EXPIRED` | 上传会话过期 → 重新 initiate |
| 410 `ERR_FILE_RECYCLED` | 附件已被回收,消息里标"文件已回收",不提供下载按钮 |

配额事先可见要等后端 #3(`/v1/me.storage`);未落地前不预判,只按 413/507 事后提示。

### 10.4b 落地记录(2026-10-29,已实测)

- **SHA-256 自己写**(`packages/core-ts/src/sha256.ts`,约 80 行增量实现):`crypto.subtle.digest`
  不支持增量,而核心包立了"零运行时依赖"的规矩,所以不引 `@noble/hashes`;正确性用 Node
  `createHash("sha256")` 在 0/55/56/57/63/64/65/120 等边界 + 13 字节步长分块喂入对拍。
- **账本键**取"内容指纹"而不是 file_id:`upload:{sha256}:{size}:{name}` —— 同一文件重选/重传
  直接命中,不必先 initiate 才知道 file_id;账本在上传成功后立即删除(不留垃圾)。
- **本地拦超限**:>100MiB / >4GiB 在发第一个请求之前就抛(`ERR_FILE_TOO_LARGE`),省一次往返。
- **422 只补坏片**:读信封的 `bad_chunks` 精确重传(最多 2 轮),重传前把这几片从账本里摘掉。
- **410 `ERR_UPLOAD_EXPIRED`**:丢账、重新 initiate 一次(只重试一次,不循环)。
- **附件消息**(产品语义):`kind = image/* → "image"`,其余 `"file"`;`head.attachments` 同时带
  `sha256`,对端校验/去重都有依据。
- **自己的附件消息本地必须有头**:ACK 落库时要把 `head` 一起写进本地行 —— 少了它,自己那条
  只剩空正文,只有"对端有、自己看不到",要等下一次全量补拉才突然出现(实测踩到,已修)。
- **云盘列表过滤墓碑**:`GET /files` 会返回 `status=deleted` 的墓碑行(消息里还要显示"已删除"),
  云盘页把这些过滤掉,只留 `ready/linked`。
- **下载/缩略图都走 Blob + LRU(40 条)**:`<img src>`/`<a href>` 带不了 Bearer;切会话不炸内存。
- **大图预览单独一档**:256 档进 LRU 列表用,1024 档只给当前打开的那一张(不进 LRU,关掉就释放);
  预览用 `<dialog>` 的 `showModal`,Esc/点背景关闭免费。
- **缩略图是异步生成的**:刚发的图 `thumb_status=generating` 时缩略图先回 404 —— 界面按
  1.2s/3s/6s 重试三次,否则新发的图会停在占位、要刷新页面才出来。
- **图片宽高由发送方解**(`createImageBitmap` → `head.attachments[].w/h`,失败就算了):
  对端据此按 `aspect-ratio` 预留占位,历史加载时列表不跳动。服务端不解码也不校验这对值。
- **大文件下载走 File System Access**:>50MiB 且浏览器支持 `showSaveFilePicker` 就边读边写盘
  (带进度),否则整包 Blob(单文件上限 100MiB,内存扛得住)。

### 10.5 验收

- [x] 单测(6 项):分片计划(末片长度/片数)、流式 sha256 与 node `createHash` 对拍、续传对账
  (命中账本不再 initiate、只补未完成片)、422 只重传 bad_chunks、超限直接拦(零请求)。
- [x] 真链(双传输各 7 项):9MiB+12KB 上传(跨两片)→ ready 且 sha256 与服务端一致 → 列表可查 →
  下载字节一致 → 重复内容命中账本 → 附件消息发出且对端收到 `head.attachments` →
  删除后保留墓碑行且下载回 410 `ERR_FILE_DELETED`。
- [x] 浏览器旅程:选文件 → 上传 → 消息里出附件卡片 → 对端同一条(11/11)。
- 真链:上传 20MiB → 中途掐网 → 恢复后只补未成功的片 → `complete` 通过 → 对端下载字节一致。
- Playwright:上传小文件 → 消息里出缩略图 → 点开大图 → 断网时上传进"失败待人工"并给出重试。

### 10.6 文件的信息架构:云盘管"我的",抽屉管"这个会话的"(2026-11-12)

**问题(用户实测提出)**:文件原本只有"个人云盘"一个独立二级页,而且内容挤在 300px 的列表列里、
右侧全空;群聊里发的文件只能靠往上滚消息找,多了就看不过来。

**两条判断**:

1. **"文件"页的定位是"我的云盘"**,不是"所有文件"——它是上传/清理/找自己东西的地方。
   把它扩成"全部文件"会让两种语义混在一起(谁传的?还能不能删?)。所以页面保留,但:
   - 内容不再挤在列表列:section 页面占满 rail 之外的全部宽度(`.shell[data-view="section"]`);
   - 宽屏按**账本表格**排(名称/大小/状态/操作四列,列头 + 1px 分隔线,数字右对齐),
     整块收在 1180px 阅读宽度内居中——铺满 1920 会让名称列吸走 1400px,右边三列又挤又空;
   - 顶部给 搜索 + 全部/图片/文件 过滤(文件多了要能收窄);
   - 拉不到列表时显示错误 + 重试,**不能假装"云盘是空的"**(实测 401 早期竞态踩过)。

2. **"群里的文件"属于会话,不属于云盘**。会话头部加「文件 N」,点开右侧抽屉:
   - 聚合**当前会话**全部附件,按时间倒序,同一 file_id 去重(取最新一条);
   - 过滤 全部/图片/文件 + 按文件名搜索;行内给 缩略图(图片)/扩展名占位、发送者、时间、大小、「下载」;
   - 数量直接写在按钮上,一眼知道这会话有多少文件;
   - 抽屉是覆盖层(绝对定位),不挤压消息列宽;窄屏退化成整宽面板。

**已知边界**:抽屉数据来自**本机已同步的消息**(`head.attachments`),不是服务端全量索引。
历史没拉全、或换设备首次登录时,只看到已同步的部分;文案里写明"更早的文件可在云盘页搜"。
要彻底解决需要后端提供"按会话列附件"的接口(见 `BACKEND-REQUESTS-batch3.md` #15)。

**验收**:单测 71;浏览器旅程 25/25(含附件上行对端可见);文件页在 1440/1920 下四列对齐、
清单居中;会话抽屉在 17 个附件的会话里列全并可下载。

## 11. 服务控制面(M4 界面设计,2026-10-29)

契约面:`docs/API.md` §1.2/1.3/1.4/1.5/1.11/1.12/1.20,协议 `SVC_LIST`(PROTOCOL §6.3)。
下面是前端自己的决定。

### 11.1 信息架构(沿用四个入口,不加第五个)

| 入口 | 内容 | 数据来源 |
|---|---|---|
| 会话 | 聊天(已做) | — |
| 文件 | 云盘(已做) | `/files` |
| 服务 | 我能用的服务清单 + 发配对口令 + 每张卡上的"分享" | `/v1/services`、`/v1/auth/l1`、`/v1/grants` |
| 我的 | 设备 / 改密 / 登出 / 我发出的授权 + 我持有的授权 / 共享目录 | `/v1/devices`、`/v1/password`、`/v1/grants`、`/v1/shares` |

授权放在两处是有意的:**签发**从服务卡进入(上下文在这里),**盘点与撤销**集中在「我的」
(用户找撤销时想的是"我发过什么",而不是"哪个服务")。

### 11.2 服务清单:来源标签是第一信息

每行 = 服务名 + 节点名 + 来源徽标 + 在线位 + 协议 + 局域网地址(可选)。

2026-12-15 UI 审计后的调整:
- 顶部固定「发配对口令」动作(服务页与引擎页共用,不再只藏在引擎页);
- 页签显示「可用服务 N / 我分享的 N / 本机引擎」,数量来自当前列表;
- 行首用 `WebDAV`/`TCP`/`UDP`/`HTTP` 全称标签替代 `T/W/S`,服务名行只保留来源徽标,
  第二行按「节点 · 协议 · 在线/节点离线」排列;非属主不再重复「来源:…」。

- 来源徽标四选一(契约 `source`):`我的` / `授权` / `群共享` / `共享目录`。**"我的"最关键** ——
  只有属主能签发授权,所以"分享"按钮只在带「我的」的卡上出现。
- **`direct_hint=lan` 不等于"网页能连"**(D6 已定):这种行在网页里只显示
  "局域网地址 192.168.x.x:8080 · 网页不直连,需桌面端/手机端",并且**节点离线时仍然显示这条**
  ——局域网直连不依赖云端节点,但网页永远用不上,所以不能因为离线就把这行做成"不可用"。
- 节点离线(`node_online=false`)≠ 服务不存在:行保留、降对比度、标注"节点离线:云端转发暂停";
  只有局域网提示那一句仍然成立。
- 本机引擎映射默认只绑 `127.0.0.1`;Android 引擎页提供显式「允许局域网访问映射端口」开关(默认关),
  开启后新映射绑 `0.0.0.0`,UI 显示「局域网 0.0.0.0:<端口>」。服务鉴权仍由上游负责,界面必须提示风险;
  已有映射改开关需先停止再映射。
- 空态:"还没有可用的服务" + 一句解释(服务由桌面端/节点注册;别人分享给你的会出现在这里)。

### 11.3 发口令(L1)

- 入口:服务页顶部"发配对口令"(不是每张卡一个 —— L1 是"给这台设备配对",与具体服务无关)。
- 对话框两步:**选有效期 → 出码**。有效期 15/30/60/120 分钟(服务端会把 `ttl_secs` 夹进
  [15min, 2h],所以不提供更长选项,也不提供自定义)。
- 出码后显示:等宽分组码(每 4 字符一空格,**只用于显示,复制时给原文**)、剩余倒计时 `mm:ss`、
  复制按钮,并明确写"这串只显示这一次,关掉就没了"。
- 关掉对话框 = 从内存抹掉明文;再要就给"再发一个"(重新签发,旧码作废由服务端 TTL/一次性保证)。
- 倒计时到 0:码变灰、标"已过期",复制禁用,主按钮变"再发一个"。
- **二维码**:原 D7 暂缓(零依赖 + 当时无扫码入口);2026-12-15 用户要求"临时登录/临时用服务最好扫码",新方案见
  `docs/QR-TEMPORARY-ACCESS-2026-12-15.md`。实现前仍只给文本码;实现后二维码只承载一次性
  HTTP ticket(短 TTL、一次性、不装口令/refresh),不复用 L1 码做网页登录。

### 11.4 授权:两种目标、两种生命周期

- 从服务卡"分享"进入。目标二选一:某人 / 某个群。
  - 人:`user:<id>`,服务端把 `exp_seconds` 夹到 ≤7200 → 界面写"2 小时后自动失效"(不给自定义时长,
    免得用户以为能填更长)。
  - 群:`conv:<id>` → 长期有效(直到撤销),界面写"群成员都能用,退群即失效"。
- 目标选择:人用 `/v1/users?q=` 搜索(与新建单聊同一套结果组件);群用本地会话列表里 `kind=grp` 的项。
- 签发成功后就地显示在"我发出的授权"里:目标名 + 资源 + 剩余时间(人:倒计时到 0 变"已过期";
  群:"长期")+ 撤销。
- 撤销:`DELETE /v1/grants/{id}` 幂等返回 `revoked:false`(不存在/已撤销/非签发者)时提示
  "这条授权已经不在了",而不是报错。

### 11.5 共享目录(只做发现与指引)

- 列表:名称、节点、路径、绑定会话(空=全员可见)、在线位。
- 每条给一段可复制的挂载命令(Windows `net use` 形态,来自 `docs/WINDOWS-MOUNT.md`),并说明
  "网页只能给你地址和命令;真正挂盘符要桌面端(M6)"。
- 离线节点:命令仍显示但标"节点离线,恢复后可用"。

### 11.6 我的:设备与账号

- 设备行:UA(空则"未知设备")、最后活跃(`last_seen` 是**秒**,显示相对时间)、`本机` 徽标。
- 吊销:**本机不可吊销**(按钮禁用 + 提示"这是当前设备,请用登出");服务端也会 400 兜底。
- 改密:旧口令 / 新口令 / 确认;成功后提示"其他设备已全部下线,本机保持登录"
  (契约副作用:除当前设备外全部凭证吊销)。
- 登出:清本地凭证并**删除本地库**(会话/元数据/消息/待发队列/缩略图 object URL 全清,
  整个 IndexedDB 删掉;同时清掉 `imtree.*` 本地偏好),回登录页。安全优先于"重登更快":
  换手机会、共用电脑、账号被转交时不能留下上一个人的消息缓存。
- 本地库按「**逻辑后端服务器 + 账号**」分段(`imtree:<serverHash>:<acctHash>`),不是按连接地址:
  桌面壳的本地反代端口会变(Android 壳固定 47821 正是为了保住 origin),按连接地址分段等于每次启动都换库。同一服务器换账号登录
  也是两个库;服务门面 `bootstrap()` 还会用 `kv.account_owner` 兜底清掉旧账号残留(未登出直接重登)。
- 授权盘点:两张表「我发出的」(可撤销)与「我持有的」;群授权按 `principal` 字面显示
  `群的会话名`(拿不到名时显示 `conv:…` 尾部)。

### 11.7 状态与文案(必须都实现,不许只做顺利路径)

| 场景 | 表现 |
|---|---|
| 服务清单为空 | "还没有可用的服务" + 一句来源解释 |
| 节点离线 | 行保留、标注"节点离线:云端转发暂停" |
| `direct_hint=lan` | "局域网地址 … · 网页不直连,需桌面端/手机端" |
| 口令过期 | 码灰、标"已过期",复制禁用,主按钮"再发一个" |
| 口令签发 429 | "发得太频繁了,稍后再试"(服务端 Kind 限速) |
| 授权签发被拒(非属主) | "只有服务的属主(或节点注册者)能分享" |
| 撤销后仍显示 | 就地改为"已撤销",不再请求 |
| 改密旧口令错 | "旧口令不对"(401 与登录同口径,不区分) |
| 设备吊销 400(自己) | "不能吊销当前设备" |

### 11.7b 落地记录(2026-10-29,已实测)

- **服务清单来自真实节点**:本机起 `imtree-node`(certgen 签 node 证书 + `IMTREE_SVC_MAP`)后,
  `/v1/services` 立刻出现 `source=owner`、`node_online=true`;设了 `IMTREE_SVC_LAN_MAP` 的那条
  才带 `direct_hint=lan` + 局域网地址,其余恒 relay —— 界面按契约原样展示,不自己编 LAN。
- **`SVC_LIST.name` 可空**:节点注册时名字常为空,界面必须回退到 `service_id` 去掉 `node:` 前缀
  的那段,否则一整列只有徽标没有名字。
- **`GET /v1/devices` 会出现同一 `device_id` 多行**:Svelte 的 keyed `each` 直接抛
  `each_key_duplicate`,整块渲染中断(表现为"设备列表不显示、本机徽标消失")。按 id 合并
  (取最近活跃、任一行为 current 即本机)后再渲染。
- **群授权的 `exp` 是 +3650 天**:显示"122 个月"没有意义,群授权一律写"长期有效",
  人授权才显示剩余时间。
- **属主真相源是内存注册表**:`grants` 的属主判定走 `svcReg.Lookup`,节点离线时**没有 DB 兜底**
  → 签发会 400「仅资源属主可签发授权」。所以测这条链必须让 node 真的连上,不能只写 DB 行。
- **口令框的密码输入不在 form 里**:浏览器会打 console 警告(不影响功能),改用 `<form>` 包裹
  或忽略;e2e 里已屏蔽这条噪音。

### 11.8 验收

- 单元:授权倒计时/过期判定的纯函数(秒级 `exp` 与 RFC3339 的混用是坑,统一按秒算)。
- 真链:种一条 owner 服务 → `/v1/services` 出「我的」→ 签发到群 → `GET /v1/grants` 的 `issued`
  出现 → 撤销 → `revoked=true`;重复撤销回 `revoked=false`。
- 浏览器:服务页渲染来源徽标与局域网提示 → 发口令出码并倒计时 → 分享到群 → 撤销。

## 12. 管理台(M5 界面设计,2026-10-29)

契约面:`docs/API.md` §1.6–§1.10、§1.25–§1.33、§1.35。

### 12.1 入口与可见性

- **只对 `role=admin` 出现**:登录后取一次 `/v1/me`(核心 `myProfile`),决定侧栏/底栏是否多出"管理"。
  不是管理员就完全不渲染入口(不是灰掉 —— 灰掉的入口等于告诉别人"这里有个你没权限的台子")。
- 手机端底栏第 5 个 tab 会给位置挤压力,所以管理台内部用**顶部标签页**(用户/邀请/会话/审计/邮件),
  不再往底栏加二级导航。

### 12.2 用户

- 顶部:搜索(名字前缀)、状态筛选(全部/在用一个停用)、角色筛选。
- 行:`名字` + 角色徽标(管理员用数据色)+ 停用标记 + 设备数 + 最后活跃(相对时间)。
- 操作(行右侧,就地展开,不做二级弹窗):
  - **停用/恢复**:停用前说明"四处同时生效:库标记、凭证吊销、设备撤销、立即断线"。
  - **重置口令**:确认后显示一次性明文(等宽大字 + 复制),关闭即清;`generated=true` 时写明"这是系统生成的临时口令,只显示这一次"。
  - **改角色**:member ↔ admin。
  - **踢线**:说明"只断当前连接,凭证仍有效(排障用)"。
- **护栏(必须置灰,不是靠服务端 400 兜底)**:
  - 自己这一行:停用、降级都禁用,提示"不能对自己做";
  - `meta.admin_count <= 1` 时:所有 admin 行的停用与降级禁用,提示"这是最后一个管理员"。

### 12.3 邀请

- 签发:备注(可空)→ 出码。**明文一次性**:等宽大字 + 复制,关闭即清;写明"7 天有效,用一次作废"。
- 列表:备注、状态徽标(pending/redeemed/expired/revoked)、签发人、有效期、核销人与时间。
- 吊销:只有 pending 可吊销;已核销吊销会 400 → 就地提示"这枚邀请已经用掉了"。
- `expired` 是读时判定,不需要"过期"按钮。

### 12.4 会话(只读 + 冻结)

- 列表:类型徽标、名称(空则"未命名群")、owner、成员数、最大 seq、最近更新。
- 冻结/解冻:幂等;`changed=false` 时提示"本来就是冻结/解冻状态"。
- 明确一句:**管理员不解散群**(解散是群主的事),这里只做只读与冻结。

### 12.5 审计

- 顶部:时间窗(24 小时 / 7 天 / 30 天)、动作筛选(空=全部)、刷新。
- **链校验单独一行且置顶**:`chain_ok=true` → "哈希链完整(共 N 条)"(绿);`false` → 红色
  "链在 seq X 断裂:原因";这一行不受时间窗影响(契约如此,窗口不能掩盖断链)。
- 行:seq、时刻、actor(去掉 `user:` 前缀)、action、target、安全事件标记。

### 12.5b 落地记录(2026-10-29,已实测)

- **冷启动必须重取角色**:只在 `login()` 里读 `/v1/me` 的话,缓存凭证直接续上的刷新会拿到
  `role=member`,"管理"入口凭空消失(实测踩到)。改成 `state=online` 事件里取一次。
- **`{@const}` 只能紧跟 `{#each}`**:写在行内 `<div>` 里会被 Svelte 编译拒绝(`const_tag_invalid_placement`),
  护栏变量要先在 each 顶部声明。
- **护栏全部前端置灰**:自己这一行的"停用/降级/重置口令/踢线"四项全禁,`meta.admin_count<=1` 时
  所有管理员行的停用与降级也禁 —— 靠服务端 400 兜底会把"点一下看看"变成报错。
- **审计链校验置顶单独一行**:`chain_ok=false` 时红底显示断点 seq 与原因,不和普通行混在一起。
- **邀请码/临时口令都是"一次性明文"**:对话框关掉即从状态里清空,只留复制按钮;
  和 M4 的配对口令是同一套交互(一次性明文 + 关闭即抹)。

### 12.6 状态与文案

| 场景 | 表现 |
|---|---|
| 非管理员访问(直接改 URL/状态) | 不渲染管理台;入口本身就不存在 |
| 建号重名 | "这个用户名已经被占用了"(409 ERR_CONFLICT) |
| 停用自己 / 最后一个管理员 | 按钮禁用 + 说明(服务端也有护栏) |
| 重置口令 | 明文一次性 + "关闭后无法再查看" |
| 邀请已核销被吊销 | "这枚邀请已经用掉了"(400) |
| 冻结幂等 | "本来就是冻结状态"(changed=false) |
| 链断裂 | 红色条目置顶,显示断点 seq 与原因 |
| 审计为空 | "这个时间窗里没有记录" |
| 邮件配置读不到 | 「邮件」页显示"还没读到邮件配置"+ 重试,不伪造空配置 |
| 保存邮件配置失败 | 显示服务端校验文案(端口越界等)或 `ERR_MAIL_UNAVAILABLE` 人话,不静默 |
| 测试发信失败 | 显示 `stage`(connect/tls/auth/…)与脱敏 `error`,不自动重试 |

### 12.7 邮件配置(管理面热配,2026-12-24)

契约面:`GET/PUT/DELETE /v1/admin/mail`、`POST /v1/admin/mail/test`(API §1.41/§1.42)。
- 管理台新增「邮件」标签页(追加在审计之后,不改既有标签顺序):
  - 顶部只读状态:生效来源(db/env/config/default)、通道是否启用、`login_code_enabled`、
    `password_decrypt_error` / `password_set` 警示、当日用量(UTC 已发/失败/剩余/软降级)、最近更新人。
  - 表单:provider(`""`/smtp/log)、host、port、tls_mode、username、password(留空=保留当前密码)、
    clear_password(与输入密码互斥)、from/from_name、超时 0–60、四层配额(0=不限)、
    mx_check、login_code_enabled;保存即 PUT 并热生效,「恢复启动配置」走 DELETE(两步确认)。
  - 测试发信:可填收件邮箱(留空用当前管理员绑定邮箱),展示 `ok` 或 `stage`/`error` 诊断。
- 密码永不回显;客户端只提交非空密码,清空必须显式勾选 `clear_password`。
- 登录页能力探测:`email_code_enabled` 控制注册/改密/绑邮箱等验证码入口;
  `email_login_enabled=false` 时隐藏「邮箱验证码」登录 tab 并切回密码登录(旧后端无该字段按 `email_code_enabled` 推断)。
- 用户名约束:注册与管理员建号都拒绝 `@` 与 **32 位十六进制**(保留给用户 ID,否则登录标识路由混淆)。

## 7. 阶段与验收

> **阶段划分已被 `PLAN-FRONTEND.md` 的里程碑 M0–M8 取代**(含工期、验收与降级方案)。下面是原阶段表,仅留作追溯。Android 路线(Kotlin + Compose 原生 UI、Kotlin 协议核心、gomobile 引擎)已被实际实现替代:**Kotlin 壳 + WebView 复用 `apps/web` 构建产物 + 本机 Go 进程 `libimtreeshell.so`(固定回环 47821)**(见 `docs/ANDROID.md`),下文相关表述一律为历史,不再代表当前架构。

- **阶段 0 契约与 spike**:后端缺口反馈;夹具(TV-01~12+帧字节);浏览器连通 spike(自签 CA+CORS+wss);Android pinning spike;gomobile + Go 1.26 spike;Wails + 内嵌 clid(本地 replace 引用)可行性 spike。(历史:gomobile 一项已废,见 §6 E-6)
- **阶段 1 协议核心**(原定 TS/Kotlin 并行;Kotlin 侧已废,只留 TS 一份):夹具全过 + 对真实 imtreed 集成测试(旅程一:双人聊天+杀进程重连补拉)。
- **阶段 2 聊天主路径**:注册/登录→会话列表/自助建会话→收发→补拉→已读→outbox 断网重发。G-1/G-2/G-3 已落地,无需 mock 层。
- **阶段 3 转发与数据面**:引擎宿主(依赖已交付的 E-1~E-5)→ 桌面壳(Windows)聊天+引擎+挂载+装 CA → Web"发口令/授权/转发到群/打开本地映射" → Android 守护模式 spike 通过后再接 + SAF(历史:守护模式已落地并于 2026-12-01 真机验收;SAF DocumentsProvider 仍未做)。云盘(分片上传/续传/下载/缩略图)在此阶段并行。
- **阶段 4 管理员与硬化**:邀请/用户/审计页;限速/退避/磁盘满等错误体验;证书引导;搜索(二期);Linux 桌面适配。
- 验收对齐后端 DESIGN §9 三条旅程:①双人聊天+杀进程补拉 ②云盘发文件断点续传 ③共享目录挂载+跨局域网取文件;及安全底线复测。

每阶段:验证 + commit + push 远程;意外深查,必要时调计划。

## 13. 资源 / 授权 / 引用:三层模型(2026-11-15)

服务资源与共享目录的生命周期**不跟随会话**。三层各管各的:

| 层 | 是什么 | 生命周期 | 谁说了算 |
|---|---|---|---|
| 资源 | 服务 `svc:` / 目录 `share:` / 文件 `file:` | 注册、在线、软删;与会话无关 | 属主(注册它的设备/账号) |
| 授权 | `(principal, resource, perm, exp, revoked)` | 显式签发、显式撤销、到期 | 资源属主 |
| 引用 pin | 会话里的那张卡 `(conv_id, resource, pinned_by)` | 随会话删除 | 会话成员(不授予权限) |

`principal` 可以是 `user:` / `agent:` / `conv:` —— **会话只是受众的一种**,不是资源的容器。

前端由此确定的三条:

1. **会话里只放引用**:会话头部「资源」抽屉显示本会话 pin 的资源 + 我能用的资源;
   删群只丢展示,资源和授权不动。
2. **权限仍按成员资格动态判定**:入群生效、退群失效;解散时后端**显式撤销**并进审计,
   前端在授权盘点里能看到"因解散失效",而不是一行无声消失的孤儿。
3. **网页只做控制面**:抽屉里的「打开/挂载」在桌面壳/手机壳里执行(引擎临时映射 / WebDAV);
   浏览器给"在桌面端打开",不假装能连。

后端改动见 `BACKEND-HANDOFF-RESOURCE-LIFECYCLE-20261115.md`。

### 13.1 落地(2026-11-15,后端 v0.3.10)

- `GET /v1/convs/{id}/resources` 驱动会话「资源」抽屉(服务/目录两组);抽屉里可解绑,也可从「我的 → 共享目录」挂载。
- `/v1/shares` 每行带 `visible_reason`:公共 / 挂在本群 / 授权可见,UI 直接展示来源。
- 解散回执里的 `revoked_grants` 显示成提示("群已解散,同时撤销了 N 条授权")。
- `grants.kind` 区分长期策略(auth=acl, exp=0)与短时凭证;`revoked_reason` 回答"为什么失效"。
- 已知缺口:属主解绑后自己也会从 `/v1/shares` 消失(`ListSharesForUser` 没有 owner 分支),
  已登记交接文档 §11;前端在解绑前加了二次确认。

## 14. 桌面端/移动端在软件内配置本机资源（2026-12-25 已落地，后端快照 `f82194d`）

后端已在 `f82194d`（`feat: 支持应用内嵌节点自助注册与前缀绑定校验`）按交接方案 A 交付全部 P0/P1 接口与公共包 `imtree/pkg/nodecore`；前端已完成核心 API、加密持久化、嵌入式节点管理器、双壳接线及 Web UI。

### 14.1 实际落地形态

- **界面入口**（复用 `achromatic-ledger` 样式令牌）：
  - `服务 → 本机资源`（`apps/web/src/lib/LocalNode.svelte`）：桌面壳/Android 壳内提供节点注册/启停/续期/注销（两步确认）、云端节点口（`:8445`）与登录后自动启动（不足 30 天静默续期）、本机服务表（短标识自动拼 `<node_id>:<key>`、协议 `http`/`tcp`/`udp`、本机 `host:port`、可选绑群）、共享目录表（名称、绝对路径 + 桌面目录选择/Android 应用共享目录、只读开关、可选绑群）、LAN Relay 显式开关（默认关、风险提示、缺证自动补签）、我的自助节点列表；纯浏览器下提示网页不可作节点，仅展示/吊销远端节点。
  - `我的 → 我的节点`（`AccountPane.svelte`）：与设备列表并列展示在线态、最后活跃、证书/LAN 证书到期日，本机节点标「本机」且吊销时同步 `NodeReset()`。
  - `管理台 → 节点` 与审计（`AdminPane.svelte`）：管理员可调 `GET /v1/nodes?all=1` 查看全量节点并两步确认强制吊销；审计动作筛选补齐 `node_enroll`、`node_renew`、`node_revoke`、`lan_relay`。
- **私钥不出 Go 与共享加密密钥**：
  - `apps/desktop/internal/localnode` 在 Go 内生成 Ed25519 密钥对与 PKCS#10 CSR，`CompleteEnroll`/`CompleteRenew` 强校验服务端签发证书公钥与内存待用私钥匹配后，经 `secretstore.BlobStore`（`AAD=imtree-local-node-v1`，Windows DPAPI / Linux Secret Service / Android Keystore AES-256-GCM）加密写入 `node.json`。
  - `secretstore/platform_other.go` 使用 `sync.Once` 进程级缓存 `IMTREE_STATE_KEY`（首次读取后立即 `os.Unsetenv`），保证 `engine.json` 与 `node.json` 共用同一密钥且二次初始化不退回明文。
- **双壳接线与生命周期**：
  - 桌面壳（`apps/desktop/app.go`）：暴露 `Node*`、`DefaultNodeCloud`、`PickDirectory` 绑定，`startup` 推送初始 `node:status`，`shutdown` 停节点保留状态，`LogoutCleanup` 调 `Reset()` 停节点并删除 `node.json`。
  - Android 壳（`apps/desktop/cmd/android-shell` + `shell-shim.js` + `ShellProcess.kt` + `MainActivity.kt`）：增加 `--node-state`/`--share-base` 与同令牌校验的 `/__shell/Node*`、`/__shell/DefaultNodeCloud`、`/__shell/PickDirectory`；`onDestroy` 仅转发退出判定同时检查 `EngineStatus` 与 `NodeStatus`，避免误杀运行中的本机资源节点。
- **共享目录挂载兼容**：`buildMountSpecs` 优先匹配 `pkg/nodecore` 独立目录服务 `share:<nodeId>:<name>`，再回退旧节点 `<nodeId>:webdav`；`AccountPane.unmountAll()` 同步解绑 `share:*` 服务。
- **仍保留的边界**：Web 浏览器不能作为资源节点（D6 不变）；LAN Relay 默认关闭且仅 TCP/HTTP；Android 系统级目录选择器（SAF `DocumentsProvider`）仍为待办，当前支持应用共享目录或应用可读绝对路径。

## 产品级升级（Phase 1–3，2026-12-25）
- **统一分享与信息架构收口**：新增 `ShareDialog.svelte` 统一承接 `svc:` 与 `share:` 分享；`ServicesPane.svelte` 收口为「可用服务 / 我分享的 / 本机设备」三页签；`FilesPane.svelte` 承接配额条、分页、48h 警告与「保留到云盘 / 发到会话」及共享目录入口。
- **桌面端常驻与 Android 增强**：Windows 桌面壳新增系统托盘（Win32 `Shell_NotifyIconW`）、关闭最小化到托盘、单实例锁、Toast 通知与开机自启，附 Inno Setup 用户级安装脚本；Android 壳补齐 `imtree-messages` 通知通道、SAF 目录选择（`primary:` POSIX 映射与 API 30+ 引导）、摄像头同源授权及 `imtree://qr` 深链。
- **高频 IM 与离线冷启动**：支持引用回复、群 `@` 提及、本机 IndexedDB 历史搜索（明确标注范围）、未读分隔线、会话草稿、多附件上传（≤8）与可取消续传、移动端 44px 触控与消息操作弹层；`session.svelte.ts` 恢复 `self_profile`/`user_names` 实现有缓存秒开离线模式。
- **群治理、扫码临时登录与推送**：`GroupManage.svelte` 支持角色徽章、设/取消管理员与两步转让群主；`Login.svelte` / `QrScannerDialog.svelte` / `QrApproveDialog.svelte` 打通扫码临时登录；`sw.js` 升至 `imtree-v3` 承接 wake-only Web Push；`AdminPane.svelte` 默认进入「概览」页签并支持在线调整用户独立配额。
