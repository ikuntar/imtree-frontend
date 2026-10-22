# 备份与恢复(BACKUP)

> 目标:任何一次"库没了"都能在 RTO 目标内恢复到已对账、可验证的最近状态。
> 三层各司其职,**任何一层单独存在都不算合格**。

## 一、三层结构

| 层 | 组件 | 产出/动作 | 频率 | 关键约束 |
|----|------|-----------|------|----------|
| L1 本地滚动冷备 | `internal/backup.Do` / `Prune` | `VACUUM INTO` 出一份独立完整库文件 `imtree-<时间戳>.db`,滚动保留 | 定时(建议每小时) | 只读快照,不阻塞 WAL 读;保留 keep 份 |
| L1.5 清单对账 | `internal/backup`(`manifest.go`) | 对冷备算 sha256、`PRAGMA integrity_check`、逐普通表 `count(*)`,写 `imtree-<时间戳>.db.manifest.json` | 与 L1 同频伴随产出 | 对账必须全绿;含 FTS5 影子表跳过规则 |
| L2 离场备份 | `scripts/backup/offsite.sh`(restic) | 把最新冷备 + 其清单推送到离场仓库 | 每日(建议冷备后) | 仓库口令文件 0600;`forget` 日7/周4/月6 `--prune` |
| L3 恢复演练 | `scripts/backup/restore-drill.sh` | `restic restore latest` → 临时目录 → 完整性 + 逐表对账 → 报 RTO | 每季度 | 必须真恢复、真对账,不是"看看文件在不在" |

设计意图:

- L1 解决"快",但机器整盘/整机损毁时资产同在本地 → 靠 L2 挪离场。
- L2 解决"远",但离场仓库里的字节是否还能用、有没有被静默损坏/篡改,靠 L1.5 清单 + L3 演练回答。
- **清单是这三层之间的契约**:同一次冷备的 `.db` 与 `.manifest.json` 必须成对搬运(`offsite.sh` 只校验、不生成清单;生成由 imtreed 备份定时器伴随完成)。

## 二、清单(manifest)格式

`imtree-20270411-103000.db.manifest.json`:

```json
{
  "created_at": "2027-04-11T10:30:00Z",
  "source_db": "/data/imtree/backups/imtree-20270411-103000.db",
  "sha256": "<64 位小写 hex>",
  "size_bytes": 12345678,
  "integrity_ok": true,
  "table_counts": { "users": 3, "messages": 2, "conversations": 1 }
}
```

规则:

- `table_counts` 只含**普通表**:跳过 `sqlite_` 内部表与所有名字含 `_fts` 的 FTS5 影子表(`messages_fts` / `messages_fts_data` / `_idx` / `_docsize` / `_config`)——影子表行数由 FTS 引擎内部维护,不构成业务事实。
- 冷备一律以**只读**方式(`file:...?mode=ro`)打开做对账,绝不给归档文件留下 `-wal/-shm` 副作用。
- `VerifyAgainst` 先比 sha256、再逐表比行数;不一致返回**带明细**的错误(缺表/多表/差多少行)。

## 三、保留策略

| 位置 | 策略 | 说明 |
|------|------|------|
| 本地冷备目录 | 滚动保留最新 N 份(`backup.Prune(N)`) | 源库损坏时近 N 小时可回滚 |
| restic 离场仓库 | `--keep-daily 7 --keep-weekly 4 --keep-monthly 6` | 覆盖"数小时内误删"到"半年后才发现的腐败" |

保留策略在 `scripts/backup/offsite.sh` 内以 `restic forget ... --prune` 表达,改策略只改这一处。

## 四、密钥与口令保管

- restic 仓库口令只存在于**口令文件**(`RESTIC_PASSWORD_FILE`),`chmod 600`、属主为运行备份的用户(如 `imtree`)。
- 口令文件**绝不入库**:`.gitignore` 排除 `*.restic-pass` / `secrets/`;文档、脚本、cron 行里都不出现明文口令。
- 远端仓库凭据(S3 AK/SK、SFTP key)同样走环境文件或实例 IAM 角色,不写进脚本。
- **口令丢失 = 离场备份永久不可解**。口令文件须另存一份到与备份仓库**不同的**介质(如密码管理器/离线介质);仓库内不做任何"可找回"机制。
- 恢复时的一致性要求:口令文件 + `RESTIC_REPOSITORY` 两者缺一不可,演练前先确认两者可用。

## 五、季度恢复演练(验收闸)

执行(在能访问离场仓库的机器上):

```bash
export RESTIC_REPOSITORY="s3:https://.../imtree"      # 或 sftp:/mnt/offsite/imtree
export RESTIC_PASSWORD_FILE=/etc/imtree/restic-pass
bash /opt/imtree/scripts/backup/restore-drill.sh
# 通过 → stdout 一行: DRILL-OK: 恢复演练通过 — 实测 RTO=<秒>s,...
# 失败 → stderr 一行: DRILL-FAIL: 恢复演练失败 — RTO=<秒>s,...: <明细>
# 排查保留现场: DRILL_KEEP=1 bash scripts/backup/restore-drill.sh
```

脚本做什么:`restic restore latest` → 临时目录 → 对恢复出的 `imtree-*.db` 跑 `PRAGMA integrity_check` 并逐普通表 `count(*)`(优先 `sqlite3` CLI,无则退 `python3` 的 `sqlite3` 模块)→ 与该快照携带的 `manifest.table_counts` 逐项比对 → 输出结论与实测 RTO(从 `restic restore` 起到对账结束的墙钟秒数)→ 清理临时目录。

**验收标准(全部满足才算通过):**

1. 脚本退出码为 0,输出含 `DRILL-OK`。
2. 恢复文件的 `PRAGMA integrity_check` == `ok`。
3. 对账**全绿**:manifest 中每个表都能查到、行数完全相等,且无清单外表(逐项比对,不允许"差不多")。
4. 实测 RTO ≤ **RTO 目标**(冷备 ≤ 2 GiB 场景建议 **30 分钟**;超出即在演练记录里写明瓶颈:restic 带宽 / 解包 / 校验)。
5. 演练结果留痕:记录日期、执行人、快照 ID、实测 RTO、结论;失败须建单跟进(常见原因:口令文件失配、仓库凭据过期、清单缺失)。

演练之外,L1.5 清单对账在每次冷备时也跑一遍——季度演练是"最后一公里"的验证,不是唯一验证。

## 六、ECS 上的 cron 调度

前提:ECS 上已装 restic 与 sqlite3,且 `RESTIC_REPOSITORY` / `RESTIC_PASSWORD_FILE` / `BACKUP_DIR` 在环境文件里备好。

```cron
# /etc/cron.d/imtree-backup(属主 root,权限 0644;口令文件 0600 由 imtree 读)
SHELL=/bin/bash
PATH=/usr/local/bin:/usr/bin:/bin

# L1 冷备(+清单)由 imtreed 自身定时器产出;此处只挂 L2 离场,每小时冷备后 10 分钟跑
10 * * * * imtree set -a; . /etc/imtree/offsite.env; /opt/imtree/scripts/backup/offsite.sh >>/var/log/imtree/offsite.log 2>&1
```

```bash
# /etc/imtree/offsite.env(属主 imtree,0600)
export RESTIC_REPOSITORY="s3:https://s3.example.com/imtree"
export RESTIC_PASSWORD_FILE=/etc/imtree/restic-pass
export BACKUP_DIR=/home/dev/data/imtree/backups
export OFFSITE_LOG=/var/log/imtree/offsite-restic.log
```

- **看门狗约定**:`offsite.sh` 成功**不输出**、退 0;失败只输出一行 `OFFSITE-FAIL: <原因>` 到 stderr(restic 缺失退 2)。上层监控只需 grep `OFFSITE-FAIL` 告警,日志噪声为零。
- 季度演练**不要**挂自动 cron,要人工触发并留记录(自动跑会掩盖告警)。
- cron 环境极简:脚本内所有变量都用 `${VAR:-}` 展开,不依赖交互式 shell 的 profile。

## 七、恢复(真出事时)

1. `restic restore latest --target /tmp/restore`(或指定快照 ID)。
2. 用 `internal/backup.LoadManifest` + `VerifyAgainst` 对账(与演练同一套逻辑):不一致就别上生产。
3. 停 imtreed → 把恢复出的 `imtree-<时间戳>.db` 放到 `DataDir` 下改名为 `DB.Filename` → 起 imtreed。
4. FTS5 external-content 若在恢复后提示不一致,跑一次 `INSERT INTO messages_fts(messages_fts) VALUES ('rebuild');` 重建索引(schema_fts5.sql 运维备忘)。
5. 恢复完**立刻**手动做一次冷备 + 清单,把新的对账基线立起来。

## 八、未真实验证项(诚实标注)

- `offsite.sh` / `restore-drill.sh` 的 restic 全链路(backup / forget --prune / restore latest)**未在真实 restic 仓库上跑过**;脚本按 restic CLI 契约编写,首次上线须先在测试仓库 dry-run 一次再接生产 cron。
- Go 侧 `BuildManifest` / `VerifyAgainst` 有单元测试覆盖;脚本内的 Python/sqlite3 对账分支未做端到端验证。

