# 待多方验证清单(设计细节)

状态标记:待验证 / 验证中 / 已验证(结论附后)

- Q1 WebDAV 挂载生态现实。[已验证] 结论:**协议维持 WebDAV over HTTPS,但挂载体验不依赖 Windows WebClient**。Windows 内置 WebClient 已被微软弃用(2023-11,默认不启动),坑:50MB 默认上传限(DWORD,4GB 硬顶)、自签证书直接失败(必须装信任根)、非 443 端口须 UNC `\\host@SSL@port\DavWWWRoot`、PROPFIND 属性 1MB 限(约 2 万文件枚举失败)、断线需 AuthForwardServerList。Linux:rclone mount 需 --vfs-cache-mode writes/full(write-behind 吞写失败),davfs2 全量本地副本。安卓无 root 不能真挂载,最好=SAF DocumentsProvider(DAVx⁵ WebDAV Mount / webdav-provider),效果是"出现在系统文件选择器"。锁是 best-effort(RFC 4918),Office/davfs2 锁坑成灾 → **不宣告 DAV Class 2 锁**。依据:MS deprecated-features/WebDAV Redirector 文档、rclone/davfs2 官方文档、RFC 4918。反面:未做真机 A/B(基于文档+社区样本,存在版本/组策略差异);存量 Win10/11 开服务+注册表后 WebClient 仍可用;SFTP 生态更窄、自研目录 API 要自写全平台客户端。
- Q2 隧道/多路复用选型。[已验证] 结论:**首期 hashicorp/yamux v0.1.2 over TLS1.3;二期 quic-go(opportunistic+TCP 回退);HTTP/2 不做隧道 mux;frp 只作参照不引入**。yamux 稳定(1561 包引用)但坑=TCP 队头阻塞 + GO-2025-3408(对端写停滞 10-30s → Stream.Read 永久挂起)→ 强制显式配置:KeepAliveInterval 15-30s、每流读 deadline、MaxStreamWindowSize 分级(交互 256KB-1MB/批量≤4MB);bulk 与交互分两条物理 TCP 缓解 HoL。quic-go:v0.63 活跃但要求 Go≥1.26(现工具链 Go 1.22.2 只能锁 v0.48.x 老线);3-15% 网络封 UDP、探测 300ms 失败回退;connection migration+0-RTT 适合移动网络;UDP 服务转发将来走 RFC 9221 datagram。HTTP/2:Go 无公开原始流 API(RFC 8441 未开放),只配网页控制面。依据:pkg.go.dev 版本史/GO-2025-3408、frp 源码 yamux 复用实证、quic-go release notes、4G 丢包测量文献。反面:4G 高丢包下 HoL 或使 <500ms SLA 周期失守(缓解:消息面本就不走隧道);frp-rs 基准称独立 TCP 快 46%(牺牲单隧道目标);若服务转发全收敛 WireGuard 形态,此选型权重下降。
- Q3 委托凭证格式。[已验证] 结论:**两段式**——L1 一次性核销码(高熵,Crockford base32、去易混字符、≈130bit/26 字符分组显示;服务端只存 code_hash,不存明文;15min 默认/2h 上限;status: pending|bound|consumed|revoked;记录 bound_kid/redeem_ip/redeem_ua)+ L2 核销后换发的绑定长会话凭证。
  格式选 JWT(库层钉死 alg=EdDSA/Ed25519)或 PASETO v4.public 皆可;macaroon 不适合(验签需 HMAC 根密钥,与公钥签发体系矛盾,且无自助降权需求);Biscuit 留作未来(需要委托链时)。
  首用绑设备先例:DPoP(RFC 9449 的 cnf.jkt)、Azure Token Protection、mTLS(RFC 8705);机制=凭证内嵌设备公钥指纹(cnf)+使用时附签名 proof。TOFU(首用才绑)弱于签发时绑定,存在先到先得抢注竞争窗口 → 配套一次性核销、短 TTL、绑定对用户可见可撤销。
  可撤销:jti 黑名单(有界,只需保留到凭证自然过期)+ 短时效自愈,组合而非二选一(RFC 9700 OAuth BCP);黑名单多实例不同步的负债在 TTL≤2h 下自愈。
  钓鱼/肩窥:QRLJacking(OWASP)、device-code 钓鱼为反例;缓解=number matching(网页核对数字)、口令纯文本 ≤32 字符防整屏肩窥、绑定设备用户可见可撤销。
  依据:RFC 9449/9700/8628、OWASP Qrljacking、IETF 121 one-time tokens via macaroons、Azure token protection 文档、ACM AsiaCCS'19 misbinding attacks。反面:TOFU 竞争窗口无法根除(除非签发时绑定,但那要网页先拿到设备公钥,牺牲"贴码即用")。
- Q4-Q16 全部 [已验证](2026-10-12,5 路一般解调研),拍板值见 docs/PARAMS.md。要点:
  Q4 流式不落盘,落盘仅 3 显式触发全走云盘分片 | Q5 同网判定=候选提示+实测探测+中继永久兜底 | Q6 UDP=4-tuple 伪连接表+30s 回收+RFC 9298 源校验+mosh 式回程迁移 | Q7 手机默认原生 APK(FGS),WireGuard 降 opt-in | Q8 SQLite WAL 留用(单写串行+PRAGMA),PG 迁移 5 触发点 | Q9 审计哈希链 tamper-evident,热 180 天+归档 1 年,1GB 预算 | Q10 invites 表+单事务核销+限流三件套 | Q11 agent=L2 principal+SVC_LIST 信封 JSON | Q12 消息 schema(kind/attachments/墓碑撤回/64KB/服务端缩略图两档)| Q13 files 状态机+同事务挂接+48h 宽限+30 天 hold | Q14 磁盘预算+水位四档(消息永不拒)+离场备份+季度演练 | Q15 三层令牌桶(1MB/s·2MB/s·80% 出口)+并发上限 | Q16 两档同步+FTS5 增量索引+覆盖率披露

产出要求:每题给「结论 + 依据(来源/实测) + 反面意见」;结论回填 DESIGN.md 已决事项表,任务入 TASKS.md。
