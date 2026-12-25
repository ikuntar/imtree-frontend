# 模块职责导读(internal/ 23 包 + cmd/ 4 入口)

> 给新加入的开发者/联调方的地图。按数据流向分层;细节以各包头注释为准。

## 入口(cmd/)

| 入口 | 职责 |
|---|---|
| cmd/imtreed | 云节点守护进程:HTTP 面(控制/云盘/代理)+ WS/裸 TCP 帧面 + 定时任务(水位/审计轮转/WAL/冷备);`bootstrap` 子命令离线建首管理员;`config.node` 启用同进程内置资源节点 |
| cmd/imtree-node | 局域网资源节点:出站 yamux 隧道接入云端,桥接本地服务(TCP/UDP/WebDAV 共享) |
| cmd/imtree-cli | 小客户端:口令登录(L1)、服务表、本地端口映射、`mount`/`trust-ca`(Windows 挂载/装根证书) |
| cmd/imtree-certgen | 签发工具:自产 CA/服务端叶/节点客户端叶(mTLS 用) |

## 协议层

| 包 | 职责 |
|---|---|
| internal/frame | 帧编解码(8B 头+长度前缀)+ 各载荷 Validate;**一个解析器**,所有平面复用 |
| internal/transport | WS/裸 TCP 监听接入:连接限速、并发上限、RemoteAddr 带出;帧字节流适配 |
| internal/tunnel | yamux 隧道服务端(Q2 选型:显式配置 KeepAlive/窗口/超时) |

## 会话与数据面

| 包 | 职责 |
|---|---|
| internal/api | 会话循环与帧分发(鉴权闸/MSG/PULL/NOTE/GRP/STREAM/DATA/CLOSE/SVC_*);发送队列+心跳+并发闸;HTTP 七层代理(/proxy/)、shares ACL、grants 判定消费 |
| internal/store | SQLite 数据层(单写队列 WAL):12 表 CRUD、幂等窗、GC 判据、grants/shares/nodes |
| internal/files | 云盘:分片上传/断点续传/sha256/配额/GC/水位/缩略图(256/1024 JPEG) |
| internal/sharewebdav | 共享目录 WebDAV(Class 1 无锁;原子写+symlink 拦截;默认仅回环) |
| internal/noded | 资源节点核心:节点证书 AUTH(node_cert)、服务注册、TCP 桥/UDP 伪连接转发、本地服务桥、退避重连;可选 LAN 转发入口(TLS1.3 + ticket + 经隧道回云端核验,2026-12-24) |
| internal/embeddednode | 内置资源节点装配(imtreed 同进程):拉起 NodeCore + 内置 WebDAV;同机回环 mTLS 自注册,资源属主真实账号,不直写注册表 |
| internal/services | 服务注册表(内存):service_id→节点/属主/在线(授权判定的资源属主来源) |
| internal/adapters | 胶水层:api 的 Store/Auth 接口 → store/auth 实现(身份前缀归一) |

## 凭证与安全

| 包 | 职责 |
|---|---|
| internal/auth | 账号/口令(argon2id)/邀请/L1 核销/L2 JWT(EdDSA)/设备绑定(DPoP 式)/agent token/吊销族 |
| internal/pki | 自产 CA 与叶证书签发、令牌密钥环(双钥重叠轮换) |
| internal/httpx | HTTP 横切中间件:CORS(白名单/预检/暴露头),Flusher/Hijacker 透传保流式与 WS 升级 |
| pkg/nodecore | 可嵌入资源节点公开封装(2026-12-24):纯原生类型 Config/Service/Share/LanRelay;内存凭据(PEM)、Run/Start/Stop、状态/错误回调、多共享目录各自回环 WebDAV(服务 ID `share:<node_id>:<name>`);不泄漏 internal 类型,App 经 replace 直接 import |
| pkg/imtreeclient | 引擎公共包(前端桌面壳/Android/Linux 复用):L1 登录、直传短路探测(失败回落 ERR_DIRECT_FAILED)、LAN 节点转发(STREAM_OPEN lan_relay=true→TLS/ticket 握手→失败回落云端 relay,2026-12-24)、WebDAV 挂载/.reg、trust-ca;状态持久化 StateStore、稳定 device_id、运行期映射 Map/Unmap/Status、结构化事件 OnEvent、daemon 守护模式(unix socket / Windows 命名管道);2026-10-21 由 internal/clid 迁出 |
| internal/audit | 审计哈希链(tamper-evident):Append/Query/Verify/Rotate(180 天热+归档) |

## 横切与运维

| 包 | 职责 |
|---|---|
| internal/ratelimit | 分项令牌桶(KindConn 登录建连/KindHTTP 操作/KindUpload 低频) |
| internal/bwlimit | 三层带宽令牌桶(L1 单流/L2 单用户/L3 节点总额,接 DATA 路径) |
| internal/config | 配置树+默认值(每个魔数注 PARAMS 锚点;未知字段拒) |
| internal/backup | VACUUM INTO 冷备+manifest 对账+restic 离场/恢复演练脚本(在 scripts/backup) |
| internal/adminapi | 管理/自助 REST(/v1/*):建号/邀请/L1 签发/设备/改密/grants/审计查询 |
| internal/wgprofile | WireGuard 轮廓生成(opt-in 进阶形态) |
| internal/conformance | 协议一致性测试向量(TV-01~12 映射见其 README) |
| internal/regress | 选型挂钩回归(Q2:停滞/丢包/断线恢复) |

## 测试基建

- `scripts/e2e/journeys.py` — 真链五旅程(J1 消息/J2 云盘/J3 服务穿云/J4 直传/J5 多流),自动构建自清理
- 各包 *_test.go;并发用例全 `-race` 过;frame 层带 FuzzFrameValidate

## 常见修改落点速查

| 想改什么 | 去哪 |
|---|---|
| 加帧型/改载荷 | frame/types.go(Validate)+ api/server.go 分发 + PROTOCOL.md 同步 |
| 加 HTTP 端点 | adminapi/(路由在 routes.go)+ docs/API.md 同步 |
| 改授权规则 | api/stream.go canConnect + store/grants.go |
| 改限速档位 | ratelimit/(档位)+ api/crosscut.go(键)+ PARAMS.md |
| 改 GC/配额/水位 | files/(gc.go/handlers.go)+ config |
| 改隧道行为 | tunnel/ + noded/(桥) |
