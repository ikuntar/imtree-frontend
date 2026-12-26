# 运维 Runbook(imtreed)

> 面向自建部署者。安装/构建见 README;协议契约见 PROTOCOL.md + docs/API.md。

## 首次部署:创建第一个管理员(bootstrap)

空库没有任何账号,而注册只经邀请码、邀请只由管理员签发 —— 不引导就永远进不去。
首次启动前设置两个环境变量,启动一次即可(建成功后每次启动都会因"已有用户"自动跳过):

```bash
IMTREE_BOOTSTRAP_ADMIN=admin IMTREE_BOOTSTRAP_PASSWORD='至少8位' ./imtreed
```

- 只认环境变量(不写 config.json:口令不该落进可提交的文件);
- 只建一个 `role=admin` 账号,口令用 argon2id 存(不是老版 sha256);
- 库非空时**完全忽略**,不会覆盖/重置任何账号;
- 忘了做也没关系:启动日志会给出明确 warn 提示"没有管理员将无法签发邀请码"。

## 日常

| 项 | 命令/位置 |
|---|---|
| 启停 | `systemctl start/stop/restart imtreed`(单元模板 deploy/imtreed.service) |
| 健康检查 | `curl -k https://127.0.0.1:8443/healthz`(200=活) |
| 运维面(默认关闭) | 启动加 `--ops-listen 127.0.0.1:6060`(或 `IMTREE_OPS_LISTEN`；deploy 单元已配)：`curl -s http://127.0.0.1:6060/healthz|/readyz|/metrics`；`--pprof`/`IMTREE_PPROF=1` 才开 `/debug/pprof/*` 且只允许回环来源 |
| 日志 | journalctl -u imtreed;应用结构化日志走 stdout(slog);Gokapi 风格文件日志无,审计进 DB |
| 审计查询 | `GET /v1/admin/audit`(admin Bearer;chain_ok 每次带全链校验) |
| 备份 | 每日自动 VACUUM INTO 滚动 7 份(DataDir/backups/);manifest 异步生成，启动/每 10 分钟补扫缺失 manifest；离场 restic 脚本 scripts/backup/offsite.sh |
| 恢复演练 | 季度跑 `DRILL_WORKDIR=/有空间的磁盘目录 scripts/backup/restore-drill.sh`(输出 DRILL-OK/FAIL + RTO；别用 /tmp tmpfs) |

## 运维面 / 监控（P0）

`imtreed` 的指标与诊断不放在公开业务入口，而是可选独立监听（建议只绑回环，由 SSH 隧道或本机 Prometheus 抓）：

```bash
imtreed --config /var/lib/imtree/config.json --ops-listen 127.0.0.1:6060
# 需要 CPU/heap/goroutine profile 时再加 --pprof（仅回环来源可访问）
```

- `GET /healthz`：进程存活；`GET /readyz`：只读 DB `SELECT 1`（失败 503，不泄露错误细节）。
- `GET /metrics`（Prometheus text）：`imtree_up`、`imtree_ready`、`imtree_uptime_seconds`、`imtree_goroutines`、`imtree_heap_alloc_bytes`、`imtree_rss_bytes`、`imtree_open_fds`、`imtree_db_bytes{kind=db|wal|shm}`、`imtree_disk_used_percent`、`imtree_disk_free_bytes`、`imtree_backup_snapshots`、`imtree_backup_missing_manifests`、`imtree_backup_latest_snapshot_timestamp_seconds`、`imtree_backup_latest_manifest_timestamp_seconds`、`imtree_backup_latest_size_bytes`、`imtree_mail_enabled`、`imtree_mail_login_code_enabled`、`imtree_mail_daily_limit`、`imtree_mail_daily_sent`、`imtree_mail_daily_failed`、`imtree_mail_daily_usage_ratio`、`imtree_mail_daily_soft_ratio`、`imtree_mail_send_total{result=ok|fail}`、`imtree_mail_quota_blocked_total{reason=daily_hard|daily_soft|per_email_daily|per_invite}`、`imtree_mail_mx_check_total{result=ok|rejected|error|skipped}`。
- 可直接部署模板：`deploy/monitoring/{prometheus.yml,alerts.yml,alertmanager.yml.example,README.md}`（11 条规则，`promtool check config/rules`/`amtool check-config` 通过）；本地全链路演练：`PROMETHEUS_BIN=... ALERTMANAGER_BIN=... scripts/ops/monitoring-drill.sh`（杀 imtreed 验证 `ImtreeDown` firing/resolved webhook；2026-12-17 实测 85s firing / 11s resolved）。
- 最小告警规则（已落 `deploy/monitoring/alerts.yml`，示例按监控系统语法改写）：
  - `up{job="imtreed"} == 0 or imtree_up == 0` 持续 1m（注意：进程/端口不可达时 `imtree_up` 指标会消失，必须用 Prometheus 自动 `up`；单用 `imtree_up==0` 不会触发）；`imtree_ready == 0` 持续 1m。
  - `imtree_disk_used_percent >= 85`（15m）预测告警、`>= 90` 写保护、`>= 96` 紧急。
  - `time() - imtree_backup_latest_snapshot_timestamp_seconds > 26 * 3600`（一天一备 + 2h 缓冲）。
  - `imtree_backup_missing_manifests > 0`；`imtree_backup_latest_snapshot_timestamp_seconds - imtree_backup_latest_manifest_timestamp_seconds > 1800`（manifest 落后 >30m；并行优化后 1.5GiB/2C ECS 实测约 86s，大库按实测放宽）。
  - goroutine/FD 按 7 天基线看持续单调增长；RSS 超物理内存 80%。
  - 另保留：`OFFSITE-FAIL` 日志 grep、登录 429 激增 fail2ban、审计 `chain_ok=false`、每周 `restic check`。
  - 邮件配额与发信告警：`imtree_mail_daily_usage_ratio >= imtree_mail_daily_soft_ratio` 持续 5m warning（软阈值随 `mail.daily_soft_ratio_pct` 配置变化，由 `imtree_mail_daily_soft_ratio` 指标暴露，不再硬编码 80%）、`>= 1` 持续 1m critical、`increase(imtree_mail_send_total{result="fail"}[10m]) >= 5` warning。
- pprof 默认关闭；即使 `--pprof` 打开也只在运维面且拒绝非回环 IP。采集前先确认运维面监听地址未被公网暴露。

## 升级与回滚（大库演练口径）

> 2026-12-17 已用 1.5GiB v12 副本完成升级（`open_ms=5359 migrations=14`）→ 恢复升级前冷备 → 旧二进制 `b2767a7` 启动（schema `12|12`）的完整回滚演练；日志见 `workspace/p0-ops-evidence/rollback-drill.log`。生产实例停机切换仍需按窗口执行。

1. **先备**：确认 `DataDir/backups/` 最新快照有 `.manifest.json` 且 `sha256/size/integrity` 对账过（运行 `offsite.sh` 或人工 `VerifyAgainst`）；先推离场一次。没有对账过的冷备不得升级。
2. 停服务 → 备份旧二进制（以及 `db/schema.sql`、`db/schema_fts5.sql`；DDL 随二进制部署）。
3. 在**副本**上先演练（大库推荐）：复制最新冷备为临时 `DataDir/imtree.db`，用新二进制在隔离端口启动，看日志 `存储就绪 open_ms=N migrations=N` 与 `/healthz`，核对 `schema_migrations` 行数/版本、`PRAGMA integrity_check=ok`、`PRAGMA foreign_key_check` 无输出；1.5GB v12→v14 实测副本启动约 5.4s、版本 14、全绿（见 `docs/OPS-DATA-LOOP-2026-12-17.md`）。
4. 正式切换：替换二进制 + DDL，启新服务；看日志 `存储就绪`、`/healthz`、`/readyz`、登录发一条消息。
5. **回滚**：停新服务 → 用升级前那份已对账冷备恢复到 `DataDir/imtree.db`（确认无残留 `-wal/-shm` 或按恢复流程处理）→ 换回旧二进制与对应 DDL → 启动冒烟。迁移只增不删；回滚以冷备为准，不做逆向 SQL。

## 运维面与数据闭环实施记录

- 2026-12-17：新增 `internal/ops` 运维面（healthz/readyz/metrics/pprof）、备份快照原子发布（隐藏临时名+rename，启动清理残留 partial）、manifest 原子写+启动/每 10 分钟补扫、offsite 锁+sha 校验、restore-drill sha/size 对账+默认 `/var/tmp`；真实 1.5GB v12→v14 升级、缺 manifest 自愈、offsite（31s）与 restore drill（RTO=266s）全过，详见 `docs/OPS-DATA-LOOP-2026-12-17.md`。
- 2026-12-17 追加：SFTP 跨主机 restic + 模拟 16 日保留策略（保留 12/prune 4，恢复 RTO=86s）；Prometheus/Alertmanager 本地全链路（firing 85s/resolved 11s，修复 ImtreeDown 用 `up` 指标）；1.5GiB 副本旧二进制回滚通过；manifest 并行优化（5.476GiB 合成库 cold 10.68→7.90s，ECS 1.5GiB 283→86.2s）。残余仅剩生产远端仓库/通知渠道/生产停机窗口/`>10GiB` 复测。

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

1. `make build` 出新二进制 → 先确认最近冷备 manifest 已生成/对账通过，并跑一次 `scripts/backup/offsite.sh` 推离场（详见上节升级/回滚口径）。
2. 停服务 → 备份旧二进制 + 替换二进制（注意 `db/schema.sql`、`db/schema_fts5.sql` 若有变更需一并替换，M-1 教训）→ 起服务。
3. 启动日志确认 `存储就绪 open_ms=… migrations=…`（迁移幂等执行，新增列/索引自动补）。
4. 跑 `go test ./...`(开发机)或冒烟:`/healthz` + `/readyz` + 登录 + 发一条消息；大库升级先在副本上演练并记录 `open_ms`/版本/完整性。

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
| restic offsite 失败 | 仓库未 init 或密码文件错 | `restic init` 一次;`RESTIC_PASSWORD_FILE` 存在且 0600 |
| restore drill 报 no space left | `/tmp` 是 tmpfs 或磁盘空间不足 | 设 `DRILL_WORKDIR=/有足够空间的磁盘目录` 重跑；1.5GB 冷备需至少同等空闲 |
| 最新冷备缺 manifest | 进程上次异常退出/正在补扫 | 重启/等待最多 10 分钟补扫；日志看 `manifest 开始/完成 elapsed_ms`；`GET /metrics` 的 `imtree_backup_missing_manifests` 应回 0 |
| 运维面 401/404 | 默认未开或地址不对 | 启动参数 `--ops-listen 127.0.0.1:6060`；pprof 需要 `--pprof` 且仅回环 |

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
- **安卓回环/局域网风险**:映射默认监听 `127.0.0.1:<port>`,安卓没有「按 App 隔离回环」——设备上任何 App 都能连该端口访问对应服务。对策:端口随机化(缺省)、不用时 Unmap、映射期间界面明示。
- **Android 局域网 opt-in**:引擎页「允许局域网访问映射端口」默认关;打开后新映射监听 `0.0.0.0:<port>`,同网段任何设备可访问,服务自身鉴权负责访问控制。只在确实要给其他设备用时打开,用完关闭并重映射。

## HTTPS 口使用外部证书(IP 证书 + 热加载)

浏览器要「零操作」访问(不装自产根 CA),就得用公共信任的证书。没有域名时用
Let's Encrypt 的**IP 地址证书**(2026-01 起正式支持,shortlived 档约 6 天有效,
只能 http-01/tls-alpn-01 验证,Certbot ≥5.4 用 `--ip-address`)。

### 配置(只影响浏览器访问的 HTTPS 口)

```jsonc
{ "tls": { "cert_file": "/etc/letsencrypt/live/203.0.113.10/fullchain.pem",
           "key_file":  "/etc/letsencrypt/live/203.0.113.10/privkey.pem" } }
```

或环境变量 `IMTREE_TLS_CERT_FILE` / `IMTREE_TLS_KEY_FILE`。**两个都配或都不配**,
只配一个启动即报错(不静默回落自签)。

- 配了:HTTPS 口用外部证书(浏览器信任);**未配置/加载失败时不自签回退** ——
  构造期加载失败直接拒绝启动(fail fast,免得线上莫名变成"证书无效")。
- 帧口 8444 与节点口 8445 **始终**用自产 CA 叶证书(原生端 pin 根 CA;节点口还有
  mTLS),外部证书不会作用到它们。
- **热加载**:每次 TLS 握手比对证书/私钥的 `size+mtime`,变了才重载;已有连接不受
  影响,新连接用新证书。6 天证书建议每 2–3 天续期一次(certbot 走 rename,mtime 必变)。
- 兜底:重载失败(文件半写/权限不足)继续用上一份可用证书并记日志,不会把服务打挂。

### ECS 上的申请步骤(IP 证书)

```bash
# 安全组放行 80(或 443,取决于验证方式);imtreed 的 listen_addr 默认只回环,
# 浏览器直连时需显式对外监听,并让 certbot 用 standalone 短暂占用 80
certbot certonly --standalone --preferred-challenges http \
  --ip-address 203.0.113.10 -d 203.0.113.10 --agree-tos -m <邮箱>
# 续期(certbot.timer 默认已装;IP 证书短周期,建议 12h 检查一次)
certbot renew --quiet && systemctl reload-or-restart 不需要(本服务热加载)
```

注意:私钥在 `live/` 下多为 root-only,imtreed 的运行用户要可读(否则启动 fail fast)。

### 若在前面挂反代终止 TLS(frp/nginx)

**必须**处理来源 IP:登录失败限速按 IP 计,后端故意不信 `X-Forwarded-For`;
放在反代后会所有人都是 127.0.0.1,一人连错 5 次会锁住全体。两种做法:
①反代透传真实来源 + 后端加"只信任指定反代地址"的白名单后再取该头(需改代码);
②不用反代,imtreed 直接对外监听 HTTPS(推荐,省掉这一整类问题)。

## 邮件系统在线配置与诊断

- 管理员通过 `GET/PUT/DELETE /v1/admin/mail` 在线查看/热更新/重置 SMTP 与防刷配额（无需重启）；用 `POST /v1/admin/mail/test` 同步发测试邮件，按返回阶段定位 `connect`/`tls`/`auth`/`rcpt_to` 等问题。
- 配置优先级：DB 动态配置 > 环境变量 > `config.json` > 默认值。
- 迁移服务器或恢复冷备时需一并迁移 `<DataDir>/pki/settings.key`（权限 0600）；丢失时进程仍可正常启动（邮件发送暂停、`password_decrypt_error=true`），只需管理员重新保存 SMTP 密码即可恢复。

## 运维自检与 Docker 一键部署

- 只读自检：`imtreed doctor [--config <path>] [--json]`（数据库以 `mode=ro&_busy_timeout=5000` 打开）检查配置、SQLite 与迁移版本、磁盘剩余空间、TLS/web_dir、Origin 策略、邮件配置、推送 VAPID 密钥及冷备新鲜度。退出码：0 = 无 FAIL（WARN 不阻塞），1 = 存在 FAIL。
- 启动即失败项：`web_dir` 不存在/不是目录、`allowed_origins` 任一项非法、`push.subject` 非法。
- Docker + Caddy 部署包位于 `deploy/docker/`（`Dockerfile`、`docker-compose.yml`、`Caddyfile`、`README.md`）；compose 固定内部网 `172.30.0.0/24` 且 `trusted_proxies` 默认只信任该网段；帧口/节点口默认发布公网，可用 `IMTREE_FRAME_PUBLISH` / `IMTREE_NODE_PUBLISH` 绑定回环收窄。
- 备份/迁移时除 `imtree.db`、`blobs/` 与 `pki/settings.key` 外，请务必同时备份 `<DataDir>/pki/vapid.key` 与 `<DataDir>/pki/token_keys.json`（0600 权限），避免已有浏览器 Web Push 订阅与节点证书失效。
