# Windows 挂载共享目录(imtree-cli)

本文只讲 Windows 侧怎么把 imtree 共享目录挂成盘符,以及踩过的坑。
后端形态见 `sharewebdav`(RFC 4918 **Class 1,无锁**),鉴权在云端流平面,
节点本地 WebDAV 零鉴权且只绑回环。

## 形态(为什么这么设计)

| 路径 | 端点 | 谁在跑 | 何时用 |
|---|---|---|---|
| 内置映射(主) | 回环映射口 `http://127.0.0.1:<port>/` | `imtree-cli --map` + Windows 重定向器 `net use` | 默认路径,生产主用 |
| 局域网直连 | `http://<node.lan>:<port>/` | 节点 WebDAV 直听(需显式放开非回环) | 同网段、延迟敏感 |
| 网关七层代理 | `https://<gateway>/proxy/<service_id>/` | 云端 `HTTPProxy` | 只能过 443、无本地链路时;需 Bearer,重定向器**不会**带 |

`WebClient`(WebDAV 重定向器)已被微软标记弃用,所以小客户端以「自己起映射口 +
内置 `net use`」为主,注册表 `.reg` 包只是重定向器可用时的兜底,不再作为唯一方案。

## 使用流程

### 0. 前置:配对

管理员经 `/v1/auth/l1` 签一次性 L1 码,Windows 侧拿到:

- 云端帧地址 `IMTREE_CLOUD_ADDR`(host:port)
- 根 CA PEM(`root_ca.crt`)
- 一次性 L1 码 `IMTREE_L1`
- 稳定设备号 `IMTREE_DEVICE_ID`(留空默认 `clid`)

### 1. 装根 CA(`trust-ca`)

```powershell
imtree-cli trust-ca --ca C:\imtree\root_ca.crt
```

- 打印每张证书的 Subject / 有效期 / **SHA-256 指纹**,先与管理员带外公布值核对
  (TOFU);不一致立刻中止。
- Windows 上自动执行 `certutil -addstore -user Root <pem>`(当前用户根,免 UAC)。
- 非 Windows 或加 `--print` 只打印指引,不改系统。

为什么必须装:imtree 全链路只信自家 CA,客户端严禁 `InsecureSkipVerify`;
根不在 Windows 信任库时,映射一定在 TLS 阶段失败。

### 2. 起映射(`--map`)

```powershell
$env:IMTREE_CLOUD_ADDR="gw.example.com:7443"
$env:IMTREE_CA="C:\imtree\root_ca.crt"
$env:IMTREE_L1="<一次性码>"
$env:IMTREE_CLI_MAP="node:webdav=18080"
imtree-cli
```

窗口里出现 `映射 node:webdav → 127.0.0.1:18080` 即通;`--list` 可先确认服务表
(看 `proto` 与 `direct=lan`)。

### 3. 挂盘(`mount`)

另开一个窗口(映射进程要保持运行):

```powershell
imtree-cli mount --local 127.0.0.1:18080 --drive W:
```

- 端点优先级:`--local` > `--lan` > `--gateway`(回环映射口最真实可达,
  网关 `/proxy/` 只在没有本地通路时当保底)。
- 先试 `net use W: <url> /persistent:no`,失败再试 UNC 形式
  `\\host@SSL@<port>\DavWWWRoot`。
- 成功即打印 `net use W:` 状态与 `net use W: /delete /y` 卸载命令。
- 注意:映射进程是隧道,`mount` 只负责盘符;隧道断了盘符会报「网络位置不可用」,
  映射进程重连后通常自动恢复,不必重新 `net use`。

### 4. 兜底:`.reg` 包(重定向器不可用时)

`mount` 内置映射两次都失败时会自动生成 `%TEMP%\imtree-webdav.reg`,按提示
**以管理员身份**执行:

```powershell
reg import "$env:TEMP\imtree-webdav.reg"
sc start webclient
net use W: \\127.0.0.1@18080\DavWWWRoot /persistent:no
```

`.reg` 做了什么:

| 键 | 值 | 作用 |
|---|---|---|
| `HKLM\SYSTEM\CurrentControlSet\Services\WebClient` | `Start=dword:2` | WebClient 自动启动(出厂为手动,不启动就映射不了) |
| `...\WebClient\Parameters` | `FileSizeLimitInBytes` | 上传上限,默认写 50MB,可 `--limit` 调到 4GiB-1 硬顶 |
| 同上 | `BasicAuthLevel=dword:2` | 允许 http/https 基本认证 |
| 同上 | `AuthForwardServerList` | 只列本端点主机,断线/重定向后凭据可转发(**不写通配**) |

### 5. 调上传上限

```powershell
imtree-cli mount --local 127.0.0.1:18080 --limit 1073741824   # 1GiB
```

`--limit` 只影响生成的 `.reg`;已经导入过的,重跑一次 `reg import` 再
`net stop webclient && net start webclient` 生效。

## 已知坑(Q1 结论)

1. **50MB 上传限**:WebClient 的 `FileSizeLimitInBytes` 出厂 52428800,
   超过即 `0x800700DF`。必须放大(硬顶 dword 0xFFFFFFFF,约 4GiB-1,再大无解),
   或改用内置映射/别用 WebClient 传大文件。
2. **非 443 端口必须 UNC 形式**:`net use W: https://host:8443/dav` 在部分版本
   直接失败,只认 `\\host@SSL@8443\DavWWWRoot\dav`;http 无 `@SSL`,写
   `\\host@8080\DavWWWRoot`。`mount` 两条都试,手动排障时先用 UNC。
3. **自签证书必须装根**:根 CA 未进「当前用户/受信任的根」时,WebClient 报
   `0x800C0005`/`0x80072EFD` 一类网络错,看着像网络问题其实是 TLS。先 `trust-ca`。
4. **断线后凭据不转发**:WebClient 的凭据按主机缓存,隧道重连/端口变化后可能不再
   带认证 → 401/一直弹框。`AuthForwardServerList` 加目标主机(本工具已写),
   仍不行就 `net use W: /delete` 后重挂。
5. **WebClient 弃用**:微软已把 WebDAV 重定向器列为弃用组件,新系统可能不带/默认
   关闭。长期方案是小客户端内置挂载(本期 `net use` + 映射口),不要依赖 `.reg`。
6. **DAV Class 1 无锁**:`LOCK/UNLOCK` 一律 403。Office「打开→编辑→保存」可能
   报冲突或要求另存,建议先复制到本地编辑再回写;不要用依赖锁的同步工具。
7. **网关 `/proxy/` 不能直接喂重定向器**:该入口要 `Authorization: Bearer`,
   WebClient 不会带;只在服务端另配了基本认证时可用,否则走 `--local`/`--lan`。
8. **盘符被占**:`net use` 报 85/`0x800704C3` 时先 `net use W: /delete`,或换
   `--drive X:`。`mount` 拒绝 `A:`/`B:`/`C:`。

## 排障速查

| 现象 | 先查 |
|---|---|
| `mount` 报「缺 WebDAV 来源」 | 是否漏了 `--local/--lan/--gateway` |
| 盘符出现但打不开 | 映射进程是否还在跑;`net use W:` 状态 |
| 报 `0x800700DF` | 上传超 `FileSizeLimitInBytes`,调 `--limit` 重导 `.reg` |
| 报 401/反复弹凭据 | `AuthForwardServerList` 是否含该主机;`trust-ca` 是否做过 |
| `net use` 报 67/53 | 端口/UNC 形式不对,换 `\\host@SSL@<port>\DavWWWRoot` |
| 写入报冲突 | Class 1 无锁,改「本地编辑再回写」 |

## 卸载

```powershell
net use W: /delete /y
```

要彻底回退 `.reg` 改动:`reg import` 前先 `reg export` 备份;或把
`FileSizeLimitInBytes` 改回 `dword:03200000`、`Start` 改回 `dword:00000003`、
删掉 `AuthForwardServerList`。

---

## 7. 多目录只挂一个盘符(聚合根,2026-11-16)

壳里新增 `internal/mount`:在 127.0.0.1 起一个聚合 WebDAV 根,把**每个共享目录**挂成根下的一个文件夹:

```
W:\docs\    → 127.0.0.1:<port1>
W:\media\   → 127.0.0.1:<port2>
```

- 每个上游是引擎**按需映射**出来的本地端口(见 §8),不预先占端口;
- PROPFIND 响应里的绝对 `href` 会补上挂载前缀(否则客户端会去请求 `/xxx` 而不是 `/docs/xxx`);
- 只挂一个盘符:目录再多也只是 W: 下的文件夹,不消耗 A–Z;
- 未知前缀直接 404,不会串到别的目录。

界面入口:「我的 → 共享目录 → 全部挂到 W: / 断开 W:」。当前只挂有 `<node>:webdav` 服务的目录,
缺该服务的会提示出来。`net use` 依赖 WebClient(见 §4 的注册表),本机尚未做真机挂载验收。

### 7.1 挂盘符是"选项",且绝不触发 UAC

- 默认:**尝试一次** `net use`;前置只**查询** `sc query webclient`,不启动服务、不写注册表、不弹 UAC。
- WebClient 未运行 / `net use` 失败 → 自动退到**应用内浏览**(壳里的 `GET /__list` 代理 PROPFIND,
  界面直接列目录、点文件下载),不挂盘符。
- 「我的 → 共享目录」有开关"自动尝试挂盘符(失败不弹 UAC)",选择记在 localStorage。
- 想用盘符的人自己按 §4 跑一次管理员配置即可;产品不替他提权。
