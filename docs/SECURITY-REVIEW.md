# 安全复测(imtree v1 内核)

结构:反例先行 → 通道枚举 → 实测证据 → 诚实边界 → 用户须知。
复测日期 2026-10-13,对象=当前 dev HEAD(19 包测试绿 + 三旅程 + conformance)。

## 一、反例先行:先说能攻破什么

以下弱点**真实存在**,按「上线前必须修」与「设计取舍」分级:

### 上线前必须修(红线)——已全部修复(2026-10-13,dd6917a/f04696d)
> ①管理面/files 换 Bearer L2 token 鉴权(伪造头路径删除,fail-closed);
> ②argon2id 口令哈希(旧 sha256 串兼容+登录即升级);
> ③节点隧道 mTLS(RequireAndVerifyClientCert,imtree-certgen 签 ClientOnly 叶,
> 口令降第二因子)。三旅程带加固全 PASS。原文如下留档:
1. **管理面鉴权是占位**:/v1/* 只读 `X-Imtree-User` 头并查角色,等于信任反向
   代理能洗干净该头。反例:直连 8443 伪造头即可建号/发口令/建会话。
   → 必须换成 L2 access_token 校验(复用 auth.VerifyAccess),部署时前置
   防火墙只允内网访问 /v1/ 仅是缓解不是修复。
2. **口令存储 KDF 是占位**:users.pass_hash = sha256(口令) hex(快散列,
   GPU 暴破廉价)。反例:拖库即批量还原弱口令。→ 换 argon2id(adapters
   placeholderVerify 与 adminapi createUser 两处同换,注入点已留)。
3. **节点鉴权是 password 过渡**(node_cert 未落):agent 账号口令即隧道
   全权。反例:泄露 nodepw 即可冒节点注册服务、截获定向流。→ node_cert
   (noded buildAuthFrame 单点替换)+ 节点口令一次性化。

### 设计取舍(有意为之,须知情)
4. L1 码 Proof 只绑公钥指纹(kid),**Sig 签名未验证**:口令本身是持票
   一次性凭证,kid 绑定只防"换设备重放"(TV-12),不防"码被偷听即用"。
   传输层 TLS 已防偷听;DPoP 式签名校验属二期加固。
5. 审计哈希链无链头离线签名:能检篡改(Q9 tamper-evident)不能防拥有
   库写权限者整链重写。防重写=周期把链头哈希写外部介质,属运维项。
6. 单活跃流过渡态:DATA 无 stream_id,并发多流会串扰——正确性由流闸
   串行化保证(yamux 数据流升级后解除),非安全洞但是容量限制。

## 二、通道枚举(攻击面清单)

| 通道 | 入口 | 现状 |
|------|------|------|
| 帧协议 | TCP :8444 / WS /ws / 节点隧道 :8445 | TLS1.3(自产 CA,pin 根 SPKI)+AUTH 前置闸+四档限速+审计 |
| HTTP 数据面 | /files/* | 会话鉴权占位(同红线 1 形态但校验 file 属主)+配额+水位+GC |
| 管理 REST | /v1/* | **红线 1** |
| 本地映射 | imtree-cli 127.0.0.1:port | 仅回环,流量经云端会话鉴权(见三) |
| 节点本地 WebDAV | 节点 127.0.0.1 随机口 | 仅回环,边界在流平面 ACL |
| 隧道 | yamux over TLS(节点出站) | 显式 KeepAlive/超时,断线退避重连 |

## 三、实测证据

1. **口令绑定/过期**(自动化,`internal/auth auth_test.go`):
   - L1 过期拒且不消耗(TestL1ExpiredNoConsume);
   - L1 首用绑 kid,换 kid → ERR_DEVICE_MISMATCH(TestBindL1DeviceMismatch,TV-12);
   - refresh 重用 → 全会话吊销(TestRefreshReuseRevokesAll,TV-07)。
2. **哑管道不变量**(自动化,`internal/conformance` TestDumbPipe_字节原样):
   DATA 载荷植入伪帧头(`00 00 00 15 01 F0…`)、注入 JSON(`{"code":"ERR"}`)、
   NUL/0xFF/UTF-8 边界字节,经网关转发后**逐字节原样**、无断连、无回错。
   附带:TV-10 证明网关对 SVC 条目只透传不解释语义。
3. **本地映射默认回环**(实测取证,2026-10-13 活栈):
   `ss -ltn` → `LISTEN 127.0.0.1:28099`(imtree-cli 映射口仅绑 0.0.0.0 之外
   的回环地址);代码面:clid serveMappings 硬编码 `127.0.0.1:` 前缀,无配置
   可改绑外网口。节点 WebDAV 同形态(默认 127.0.0.1:0)。
4. **传输面**:TLS1.3 强制(MinVersion 钉死)、客户端 RootCAs 校验且
   InsecureSkipVerify 恒 false(noded/clid 源码注释申报)、叶证书随进程
   换发而 pin 根 SPKI 设计兼容(pki_test 链校验)。
5. **限速/审计**:登录/消息/上传/连接四档限速 + Q15 三层字节限速接线;
   审计哈希链真落库核验(prev_hash 链接正确,篡改三态在 audit 包测出)。

## 四、诚实边界(防不住什么)

- 防不住:云端主机被 root 攻破(全部明文语义在服务端:消息/文件/口令验证);
  这是「自建即信任」的既定取舍(DESIGN:E2EE 不做)。
- 防不住:流量分析(元数据:谁/何时/多大,协议不藏)。
- 防不住:恶意成员(合法 ACL 内的读取/转发)。
- **直传短路=LAN 信任取舍**(opt-in,IMTREE_SVC_LAN_MAP 按服务显式开启):
  走直传时字节不经云、不享云端 ACL/审计/限速,同网段主机可达该服务端口
  即可访问——仅在可信局域网对特定服务开启;不列明的服务恒走 relay(云
  端转发永久可用,探测失败自动回落)。
- 防不住:持有库文件写权限者改写完整审计链(见取舍 5)。
- 半防:被盗管理凭证(红线 1 修复前=全破;修复后=限速+审计可溯源)。

## 五、用户须知(部署/使用该理解什么)

1. **上线三件事(红线)**:管理面换 token 鉴权 → 口令换 argon2id → 节点换
   node_cert;不做则只在可信内网用。
2. 根 CA 私钥(pki/root_ca.key)= 全系统信任根,权限 600、离线备份;
   泄露=可签发任意叶证书。
3. 客户端配置里 pin 的是根 SPKI 指纹(DESIGN 加密裁决),换根 CA 需全体
   客户端更新配置;叶证书/叶钥可自由换发。
4. 本地映射口是你的代理面:仅回环 + 会话鉴权,共享给他人用=转授你的会话
   权限。
5. 审计日志在 sqlite 里跟着库走,异地备份走 VACUUM INTO 快照(已内置
   24h 滚动 7 份)。
