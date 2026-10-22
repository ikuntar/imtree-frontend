# 运维 Runbook(imtreed)

> 面向自建部署者。安装/构建见 README;协议契约见 PROTOCOL.md + docs/API.md。

## 日常

| 项 | 命令/位置 |
|---|---|
| 启停 | `systemctl start/stop/restart imtreed`(单元模板 deploy/imtreed.service) |
| 健康检查 | `curl -k https://127.0.0.1:8443/healthz`(200=活) |
| 日志 | journalctl -u imtreed;应用结构化日志走 stdout(slog);Gokapi 风格文件日志无,审计进 DB |
| 审计查询 | `GET /v1/admin/audit`(admin Bearer;chain_ok 每次带全链校验) |
| 备份 | 每日自动 VACUUM INTO 滚动 7 份(DataDir/backup/);离场 restic 脚本 scripts/backup/offsite.sh |
| 恢复演练 | 季度跑 scripts/backup/restore-drill.sh(输出 DRILL-OK/FAIL + RTO) |

## 磁盘水位四档(PARAMS Q14,消息写入永不拒)

| 水位 | 系统行为 | 运维动作 |
|---|---|---|
| 75% | 日志 Warn | 看趋势;清理无主文件 |
| 85% | 日志 Error(预测告警) | 预留扩容窗口;检查大文件/GC 候选 |
| 90% | 云盘写保护(initiate/putChunk 507) | 腾空间或扩盘;WebDAV 写仍放行(可关) |
| 96% | 云盘只读+日志 Critical | 紧急:删冷备旧份、扩盘;告警升级 |

手动查水位:`df -h <DataDir>`;阈值在 config.json disk 节。

## 安全事件响应

- **凭证疑似泄露**:管理面吊销该设备(DELETE /v1/devices/<id>)+ 该用户改密(自动全端下线);审计表查 actor/时间窗。
- **爆破迹象**:登录限速双键(IP+device)自动 429;若被刷,部署层 fail2ban 兜底(journalctl 查 429 频次)。
- **审计链断裂**(chain_ok=false):立即保全 DataDir 与备份;链断=有人改过 DB 或磁盘故障,按事件处理。
- **节点被盗用**:吊销节点证书(imtree-certgen 重签)+ 从 SVC_LIST 摘除;grants 若绑过 cnf 可确认是否被滥用。

## 升级

1. `make build` 出新二进制 → 备份旧二进制 + `scripts/backup/offsite.sh` 先推一份冷备
2. 停服务 → 替换二进制(注意 db/schema.sql 若有变更需一并替换,M-1 教训)→ 起服务
3. 启动日志确认迁移幂等执行(新增列/索引自动补)
4. 跑 `go test ./...`(开发机)或冒烟:`/healthz` + 登录 + 发一条消息

## 常见故障

| 症状 | 原因 | 处置 |
|---|---|---|
| 启动报 `store: 读 DDL db/schema.sql: no such file` | schema_dir 不对 | config.json 显式写绝对路径,db/*.sql 随二进制部署(README 部署布局) |
| 启动报 `no such module: fts5` | 旧 Makefile tag 问题 | 直接 `go build` 即可(fts5 tag 实测非必需);真需要时加 `-tags sqlite_fts5` |
| 端口起不来 | listen_addr 默认仅回环 | 对外需显式配置 0.0.0.0(DESIGN Q7 拍板) |
| 登录一直 429 | 双键限速命中(5 败冷却) | 等冷却;查是否被爆破(journalctl);换网络=换 IP 键 |
| 上传中途 429 | 分片走高频档,误伤说明在压测 | 查 ratelimit 档位;正常 240/min 够用 |
| WebDAV 挂不上 | Windows WebClient 弃用 | 走 imtree-cli mount(内置 net use);fallback .reg 见 docs/WINDOWS-MOUNT.md |
| /proxy/ 502 | 节点离线/服务未注册 | 看节点进程与隧道;SVC_LIST 是否含该服务 |
| restic offsite 失败 | 仓库未 init 或密码文件错 | `restic init` 一次;RESTIC_PASSWORD_FILE 存在且 0600 |

## 监控建议(自建最小集)

- 进程活着 + /healthz 200(cron/uptime-kuma 即可)
- 磁盘水位 <85%(告警)
- 审计链每日抽验 chain_ok
- 备份:冷备目录每日有新文件;restic 仓库每周 `restic check`

## 引擎守护模式(`imtree-cli daemon`,E-7)

给桌面壳/脚本提供"管进程不背 Go 依赖"的接法:引擎常驻,控制走本机 socket 的 JSON 行协议。

```
imtree-cli daemon --cloud <云端帧地址> --ca <根CA.pem> [--state <状态文件>] \
                  [--sock <unix路径|tcp:127.0.0.1:0|Windows 管道名>] \
                  [--l1 <一次性码>] [--parent-pid <宿主 pid>]
```

- 默认 socket:`$XDG_RUNTIME_DIR/imtree-engine.sock`,无该变量则 `$TMPDIR/imtree-engine-<uid>.sock`;建好后 `chmod 0600`。
- 首次需 `--l1`;已有 `--state` 里的 refresh 时可省略(L1 只在首配时要一次)。
- 启动后 stdout 打印一行 `imtree-engine 监听 <addr> (pid N)`;`tcp:127.0.0.1:0` 时端口由内核分配,从这行读。
- 协议(每行一个 JSON 请求/响应):
  `{"cmd":"status"}` → `{"ok":true,"data":{"state","device_id","services","mappings":[{"service_id","local_addr"}]}}`
  `{"cmd":"services"}` → 服务 id 数组
  `{"cmd":"map","service_id":"node:webdav"}` → `{"local_addr":"127.0.0.1:PORT"}`
  `{"cmd":"map","service_id":"node:webdav","port":18080}` → 固定端口(可省,缺省 0=自动;占用则报错且不影响已有映射)
  `{"cmd":"unmap","service_id":"..."}` / `{"cmd":"stop"}`
- 安全边界:控制面**没有应用层令牌** —— 同 uid 进程本来就能读状态文件、杀进程,叠一层令牌是虚假安全感。unix socket 靠 0600 与目录权限;`tcp:` 模式只允许回环绑定(非回环地址直接拒),多用户主机上不要用 TCP。
- Windows:控制面走**命名管道**(`\\.\pipe\imtree-engine-<用户名>`,ACL 只给当前用户 + SYSTEM/Administrators);`tcp:` 模式仍可用但仅建议调试(回环端口无文件权限语义)。
- 已知行为:引擎掉线后映射监听保留,重连恢复同端口(DESIGN §6 直传/中继不变)。
- `--parent-pid <宿主 pid>`(unix/Android):父进程消失后引擎 1s 内自行退出,避免安卓上 App 被回收后留下孤儿引擎占着会话与端口。Windows 暂不支持(装配期直接报错,不静默失效)。
- **安卓回环风险**:映射监听在 `127.0.0.1:<port>`,安卓没有「按 App 隔离回环」——设备上任何 App 都能连该端口访问对应服务。对策:端口随机化(缺省)、不用时 Unmap、映射期间界面明示。
