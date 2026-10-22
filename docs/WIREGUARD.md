# WireGuard 轮廓(opt-in 补充)

> 结论先行:**WireGuard 不是 imtree 的默认通道**。默认形态仍是统一应用协议
> (clid 客户端 + L1/L2 鉴权 + mTLS)。WG 只服务一类需求:设备需要以**整机/手机原生
> 形态**直接互通与出网(例如手机在无客户端时的调试入口、节点宿主的运维面),
> 这时才启用 WG 作为补充轮廓。

## 1. 定位与边界

- **opt-in**:默认关闭。启用即意味着中心多暴露一个 UDP 端口与一张私钥材料表。
- **不替代鉴权**:WG 只提供 IP 层的加密隧道与地址可达性;imtree 的 L1/L2 鉴权、
  mTLS 服务端/客户端证书、设备吊销语义**照旧生效**。WG 内网里访问节点服务,
  仍要过统一协议的鉴权,WG 不是免登录后门。
- **只管轮廓**:`internal/wgprofile` 与 `cmd/imtree-wg` 只生成配置文本与状态文件,
  不调用 `wg`/`wg-quick`,不碰 `/etc/wireguard`,不改内核与路由。

## 2. 拓扑(中心星型)

```
              ┌──────────── 云端 ECS(hub) ────────────┐
              │  公网端点 <公网IP>:51820 (UDP)        │
              │  内网地址 10.77.0.1/24                │
              └───┬────────┬────────┬─────────────────┘
                  │        │        │        (每 peer 独立一对密钥 + PSK)
           10.77.0.2/32  10.77.0.3/32  10.77.0.4/32 ...
              手机          笔记本        节点宿主
```

- hub 占子网第一个可用地址 `.1`;peer 从 `.2` 起**连续**分配一个 `/32`。
- 星型:**peer 之间不直连**,hub 是唯一对端(服务端每个 peer 的 `AllowedIPs`
  写成其 `/32`,天然互不见)。
- 默认子网 `10.77.0.0/24`,默认端口 `51820`(仅对本场景,可 `init` 时改)。
- 地址分配与状态由 `hub.json` 单点记账;重名直接报错,子网耗尽报错(如 `/30`)。

## 3. 使用流程

```bash
# 0) 准备:在 ECS 上装 wireguard-tools(apt install wireguard-tools),放行 UDP 51820

# 1) 初始化中心(生成 hub 密钥对,写出 hub.json,0600)
imtree-wg init -endpoint <公网IP>:51820 -state hub.json

# 2) 逐台设备加 peer(自动分配 .2/.3/...,输出该设备的客户端配置)
imtree-wg add -state hub.json -name phone-a  -out phone-a.conf
imtree-wg add -state hub.json -name laptop-b -out laptop-b.conf

# 3) 导出服务端配置,拷到 ECS 起隧道
imtree-wg server-conf -state hub.json -out wg0.conf
#    ECS 上:  install -m600 wg0.conf /etc/wireguard/wg0.conf && wg-quick up wg0
#    校验:    wg show            # 应看到各 peer 的 latest handshake

# 4) 设备侧:手机用 WireGuard App 扫 conf 二维码/导入文件;Linux/macOS 放 /etc/wireguard/ 后 wg-quick up
```

- 每次 `add` 后**必须重新导出服务端配置并在 ECS 上重载**(`wg syncconf wg0 <(wg-quick strip wg0)`
  或 `wg-quick down/up`),否则新 peer 的公钥在服务端不被放行。
- 客户端配置里的 `Endpoint` 必须是 ECS 的公网可达地址;`AllowedIPs` 只写
  本子网 —— **不做全隧道**,设备原有出网路由不变。
- `DNS` 默认留空(配置里以注释给出),需要内网名解析时按组织内 DNS 填写。

## 4. 安全注意

- **私钥与 PSK**:`hub.json`、`*.conf`、`wg0.conf` 全部含私钥/预共享密钥,
  一律 `0600`,`imtree-wg` 输出时会提示「含私钥,勿入库勿外传」。**不要提交进 Git,
  不要贴到聊天/工单**,导入设备后删除明文副本。
- **PSK**:每个 peer 独立 PSK(后量子加固层),不是可复用口令;peer 移除即视为材料作废。
- **端口**:UDP 51820 需在**阿里云安全组**(入方向)放行,本机 `iptables`/`ufw`
  同样要放行;不建议暴露到非预期网段,可用安全组源 IP 白名单收窄。
- **AllowedIPs 最小化**:peer 侧只放通子网(必要时再收敛到 hub 的 `/32`+具体服务),
  不要写 `0.0.0.0/0`,避免整机流量被劫持到隧道。
- **撤销**:目前等价于「从状态移除该 peer + 重新导出服务端配置 + ECS 重载」;
  WG 无 CRL 语义,故设备丢失要**立即**做这一步并换 PSK。
- **单一信任边界**:能用统一协议的场景就别开 WG —— 多一套私钥材料就多一处泄露面。

## 5. 与 imtree 统一协议的关系

| 维度 | 统一应用协议(默认) | WireGuard 轮廓(opt-in 补充) |
| --- | --- | --- |
| 粒度 | 应用/会话级(clid + 帧协议) | 整机 IP 层(手机/笔记本原生) |
| 鉴权 | L1/L2 鉴权 + mTLS 证书 | 仅有隧道密钥,业务面**仍要过统一协议鉴权** |
| 吊销 | 会话/证书吊销,可即时 | 手工移除 peer + 重载,无 CRL |
| 用途 | 文件、会话、远程能力的正常通路 | 设备运维面 / 无客户端形态的互通 |
| 依赖 | 单端口 + 自有协议 | 需公网 UDP 端口、内核支持、额外私钥材料 |

WG 内网可达的节点服务(如节点管理面)只是**网络可达**,不等于授权:
连接建立后仍按统一协议的鉴权与限速策略执行(见 `internal/auth`、`internal/api`、
`internal/bwlimit`)。换言之:**WG 解决「能不能连上」,统一协议解决「准不准用」。**
