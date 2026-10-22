# imtree schema 复核 2026-10-17 —— 12 表定稿收口

范围:docs/DESIGN.md §7(数据模型 + 判定点)、db/schema.sql、internal/store/ 各查询
(旁证:internal/adapters/store_adapter.go 的 PullMessages、internal/api/stream.go 的
授权判定、internal/auth 的建表与吊销路径)。
方法:逐条把 §7 的判定点映射到「DDL 列/索引 → 消费者 → 实际 SQL」,再看每表列语义与
注释是否与消费代码一致。规则:只增索引/只改注释;**列变更一律只提建议**。

结论:**21 条判定结论,10 条不符(6 条已就地修,4 条留待决策)**。
其中「三段式 LAN 候选无落库列」是最大缺口(功能面),「12 表实为 14 表」是口径缺口。

---

## 一、判定点 → 消费者对表(6 条)

| # | §7 判定点 | DDL 列/索引(schema.sql 行号) | 消费者(实际 SQL) | 结论 |
|---|---|---|---|---|
| D1 | conv 内 seq 事务内递增 → 补拉空洞/未读/回执游标 | `conversations.seq`(95)、`messages` PK`(conv_id,seq)`(141) | store.InsertMessage 57-67(先 UPDATE 再读回)、attach.go 73-83、store_adapter.PullMessages 196-200(`conv_id=? AND seq>? ORDER BY seq LIMIT`,PK 直出)、MaxSeq 227-237 | ✅ 列/索引齐备且有消费点(单写队列串行化=无竞态) |
| D2 | client_msg_id 唯一索引 → 重试去重 | **原 `CREATE UNIQUE INDEX ux_messages_client_msg`(旧 142 行)** | messages.go 41-54 / attach.go 41-53:`conv_id=? AND client_msg_id=? AND created_at>=now-30d` | ❌ 判定语义漂移:§8 幂等窗=30 天,永久 UNIQUE 会误拒「窗口外同 cmid 再插」;运行时靠 store.migrateIdempotencyWindow(store.go 204-215)把索引放宽,DDL 原文没有跟着改。**已修**(见 §三-1) |
| D3 | last_read_seq → 未读数、对方已读 | `conversation_members.last_read_seq`(110)、PK`(conv_id,user_id)`(112) | AdvanceReadSeq 262-272(条件 UPDATE `last_read_seq < ?`,单调不回退)、LastReadSeq 294-306、api handlers 302 | ✅ 齐备且有消费点 |
| D4 | 资源→节点定位 → 挂载发现、传输路由 | `shares.node_id`(257)+`idx_shares_node`(270);`services.node_id`(282)+`idx_services_node`(303);`nodes`(225) | shares.go ShareByService 234-268、ListSharesForUser 200-212(LEFT JOIN nodes 取 online) | ⚠️ 部分:shares 链路完整;**services 表无任何 store 读写**(注册表在 internal/services 内存),`services.node_id` 恒空转(F6) |
| D5 | 同网三段式(候选提示→实测→中继兜底;用节点通告的 LAN 私网地址) | `nodes.lan_addr`(229,已标 `[兼容保留]`) | **无**。LAN 地址已改为按服务粒度通告:`noded/core.go` 41-42 `SVCLan map[service_id]addr`,`LANAddr` 明确「不再进 Node.lan」 | ❌ 判定语义漂移 + **缺列**:直传候选的权威数据只在内存会话(`SVCLan`),`services` 表没有 lan_addr 列,重启/多实例即丢。**最大缺口**(F5) |
| D6 | grants 验签 → 挂载/下载/服务连接放行 | `grants`(324-339):perm CHECK 白名单、`UNIQUE(jti)`、`exp`、`revoked`、`cnf_pubkey`;`idx_grants_principal`(341)、`idx_grants_resource`(342)、`idx_grants_issued_by`(345,本次补) | grants.go CheckGrant 239-245(`resource=? AND perm=? AND revoked=0 AND exp>? AND (principal IN(?,?) OR principal LIKE 'conv:%' AND EXISTS conversation_members)`);唯一接通点 api/stream.go 194(`svc:<id>` + `svc:connect`) | ⚠️ 列/索引齐备、conv 主体判定正确;但 `file:read`/`dav:mount` 无任何 CheckGrant 调用点(下载仍走属主+会话成员),「挂载/下载放行」只接通 1/3(F7);且注释缺 `conv:` 第三形态 → **已修注释** |

补充口径:§7 写「grants 验签」,本表实际存的是**授权行**;签名/首用绑定证明的验签在 auth
层(issued_tokens + cnf proof)。DDL 注释已改成「验签落地=未撤销∧未过期∧设备相符」,避免
后来者把 grants 当凭证本体。

---

## 二、12 表逐表核对(12 条)

| # | 表(schema.sql 行) | 列语义/注释核对 | 结论 |
|---|---|---|---|
| T1 | users(54-62) | id/name/pass_hash + role(admin/member)+quota_bytes(Q14);name 无 UNIQUE(文档未裁决,不擅加) | ✅ 与 §7 一致 |
| T2 | devices(71-87) | 注释原写「吊销=置 NULL」,实际 auth 置**空串**(session.go 162/account.go 108);`revoked` 列无人写 → 两个吊销位并存 | ❌ 漂移:注释已改为「置空串,NULL/'' 均=无活跃凭证」;`revoked` 列留待二期二选一(F9) |
| T3 | conversations(92-99) | type CHECK(p2p/grp)、seq>=0、created_by | ✅ 齐备 |
| T4 | conversation_members(105-114) | PK(conv_id,user_id)+role+last_read_seq+joined_at;`idx_members_user`(114) | ✅ 齐备;`idx_members_user` 目前**无消费点**(「我的会话列表」端点未实现),属预置索引,不算缺口 |
| T5 | messages(128-154) | kind CHECK 7 值、body/attachments/head 可 NULL、edited_at/edit_count(Q12 原地编辑)、墓碑=kind='revoke' 保留 seq | ✅ 列语义齐备(墓碑靠应用层禁 DELETE,FTS 触发器摘索引);索引问题见 D2(已修) |
| T6 | files(174-203) | 状态机 uploading→ready→linked/deleted、initiated_at/completed_at/linked_at/hold_until/hold_reason/ref_count/deleted_at/thumb_status/thumbs_info 与 Q13 判据逐条对应;GC/配额/墓碑 5 条索引齐备 | ✅ 齐备;`idx_files_tombstone`(203)暂无消费点(物理清理侧未接),预置 |
| T7 | file_chunks(210-218) | PK(file_id,idx)、hash=片 sha256、received_at NULL=未收到;`idx_chunks_missing` 支撑 complete 前查缺口 | ✅ 齐备(消费在 internal/files,不在 store 包内) |
| T8 | nodes(225-246) | addr/lan_addr/type(cloud|lan)/tunnel_status(up|down)/pubkey/cert_*;「全库至多一条 cloud」原仅应用层保证 | ❌ 两处:lan_addr 语义(见 D5,注释已改);树根唯一属**结构不变量**却无 DDL 兜底 → **已补** partial unique index(F4) |
| T9 | shares(255-271) | 双实体 node_id/file_id + 互斥 CHECK + mode/实体一致性 CHECK;`idx_shares_bindconv`、`idx_shares_node` | ⚠️ 语义自洽,但 `(node_id,name)` 无唯一约束(靠 `ShareID` 确定性 id 兜底,代码注释已声明「不新增 DDL」)→ 建议(F10,未动) |
| T10 | services(279-303) | id 稳定/name 可弃/proto CHECK(含 ws)/required_scope 白名单/access 缺省 auth/direct_hint/rps/conns/desc/removed_at | ⚠️ 定义完整但**落库面未接通**:无 store 读写路径,且缺 per-service LAN 列(F6/F5) |
| T11 | grants(324-345) | principal 三形态、resource 四命名空间、perm 白名单、jti UNIQUE、revoked/revoked_at、cnf_pubkey、issued_by | ⚠️ 三形态注释缺失 → **已修**;`issued_by` 无索引(「我签发的」全表扫)→ **已补** |
| T12 | audit_log(381-401) | seq 全库单调 UNIQUE、prev_hash/entry_hash(SHA-256 链)、is_security_event+硬 CHECK(deleted=0 OR is_security_event=0)、deleted 软删位;idx_audit_ts/actor_ts/action 三条 | ✅ 哈希链列与 Q9 逐条对应;链路校验走 `ORDER BY seq`(UNIQUE 索引直出) |

非产品表:`schema_version`(406-410)为迁移簿,头部约定 9 已申报。
跨表:`l1_codes` / `issued_tokens` 由 internal/auth/auth.go Init(80-113)在运行期
CREATE TABLE IF NOT EXISTS 建出,L1 码与 L2 会话 jti 簿记落这两张 → **实为 14 张业务表**
(F8,口径缺口,建议补 DESIGN §7)。

---

## 三、改了什么(6 处,schema.sql 只增不改列)

1. **messages 幂等索引**(原 140-142 → 现 145-153):`CREATE UNIQUE INDEX
   ux_messages_client_msg` 改为 `CREATE INDEX ix_messages_client_msg`,注释写明「30 天
   窗判定 / 单写事务先查再插 / 唯一约束会误拒窗口外重插 / 不得回退 UNIQUE」。
   命名与 store.migrateIdempotencyWindow 的目标索引一致 → 新库不再需要那次迁移,
   存量库迁移保持幂等空操作(见 §五-1)。
2. **grants 表头(306-323)+ principal 列注释(326)**:补 `conv:<id>` 第三形态及其语义
   (成员资格判定时求值=入群生效/退群失效/行不随成员变动改写),并把「验签」澄清为
   「授权行判定,签名验签在 auth 层」。
3. **grants 新增 `idx_grants_issued_by ON grants(issued_by, exp)`**(345):
   支撑 `ListGrantsIssuedBy`(grants.go 195-204),原先全表扫 + 排序。
4. **nodes 新增 `ux_nodes_single_cloud ON nodes(type) WHERE type='cloud'`**(246):
   把「树根至多一条」从应用层保证升为 DDL 结构不变量(partial unique,两库等价)。
5. **nodes.lan_addr 注释**(229)+ **申报区 A3 交叉引用**:标 `[兼容保留]`,指出三段式
   候选已按服务粒度通告、本列不作为候选来源。
6. **devices.token_hash 注释**(74-75):吊销=置空串(实测路径),NULL/'' 均=无活跃凭证。
   申报区新增 **A10-A13**(14 表口径 / devices.revoked 双轨 / 三段式缺 LAN 列 /
   services 无消费点)。

审计链、files 状态机、shares 双实体、file_chunks、users、conversations、
conversation_members、invites、audit 索引:**无改动**(已对齐)。

---

## 四、性能向索引盘点(慢查询面)

| 查询面 | 现状 | 处置 |
|---|---|---|
| conversation_members 按 user 反查(我的会话列表) | `idx_members_user(user_id)`(114)已存在;**端点未实现=无消费点** | 不缺,不补 |
| grants 按 resource 查(资源侧回收/属主管理面) | `idx_grants_resource(resource,perm)`(342) | 不缺 |
| grants 按 issued_by 查(GET /v1/grants) | 无索引 → 全表扫 | **已补** idx_grants_issued_by(345) |
| grants 按 principal 查 | `idx_grants_principal(principal,perm,exp)`(341);ListGrantsByPrincipal 不带 perm → 只吃到 principal 前缀 | 够用,不另建(避免与 341 重复写放大) |
| audit_log 按 ts / action 查 | `idx_audit_ts`(399)、`idx_audit_action(action,ts)`(401);QueryEntries 还带 `deleted=0 AND ts>=?` | 满足;可选 `(deleted,ts)` 复合索引列为建议(未建,热表写入放大优先) |
| 消息补拉 range | PK`(conv_id,seq)`(141)前缀直出 | 不缺 |
| files GC/tombstone/配额 | 5 条索引齐备(199-203) | 不缺 |
| services 发现 | 3 条 partial index(300-303) | 不缺(表本身未接通) |
| 预置无消费的索引 | `idx_messages_sender`(154)、`idx_files_tombstone`(203)、`idx_members_user`(114) | 保留(近期端点落地即用),记此备查 |

---

## 五、遗留建议(4 条待决策 + 2 条低优先)

1. **幂等索引迁移是否回写 schema.sql 原文** —— **本次已回写,建议保留双轨**:
   - schema.sql 现在是 `ix_`(非唯一),与 Q12/§8 的 30 天窗一致,新库一次建对;
   - `store.migrateIdempotencyWindow` **不要删**:存量库走 initSchema 的
     `user_version>0` 早退,旧 `ux_` 索引仍在新库 schema 之外存在,该迁移是唯一修复路径;
     现在它对新库是两次幂等空操作,DROP 不存在的 `ux_` 无副作用。
   - 建议后续把该迁移改名为「存量库索引修复」并在 store.go 注释里去掉「DDL 是永久
     UNIQUE」的旧描述(该句已与 schema.sql 不符;本次未动 Go 文件,仅报备)。
2. **F5 三段式缺列(最大缺口,需拍板)**:给 `services` 增 `lan_addr TEXT`(per-service
   LAN 直传地址,SVC_REG 的 `SVCLan` 落库),`nodes.lan_addr` 标废弃/二期删除。
   属列变更,本次只写进申报区 A12,未动手。**在此之前重启后直传候选为空 = 恒 relay,
   功能降级但不破坏正确性。**
3. **F8 12 表 vs 14 表(需补文档)**:`l1_codes` / `issued_tokens` 是 PARAMS 凭证节与
   Q11「黑名单共用」的落位面,应进 DESIGN §7 并把标题改成 14 表;或明示「启动期建表」
   为既定形态。按仓规「文档即产品定义」,这是文档缺口,不是实现偏离。
4. **F7 grants 消费面只接通 1/3**:`file:read`/`dav:mount` 目前无 CheckGrant 调用点
   (下载=属主+会话成员,挂载=bind_conv 成员)。要么补消费点,要么在 §7 收窄判定点措辞
   (「grants→服务连接放行;下载/挂载走成员资格」),二选一,不要两头都写。
5. (低) **F9** devices 吊销双轨:建议保留 `token_hash` 单真相,`revoked` 改为设备禁用位
   或二期删除;`idx_devices_token` 则可用于刷新令牌反查,保留。
6. (低) **F10** `shares` 缺 `(node_id,name)` 唯一:确定性 id 已兜底,若后续出现显式 id
   写入需补 `CREATE UNIQUE INDEX ... WHERE node_id IS NOT NULL`;当前加唯一索引有存量
   脏数据风险,不加。

---

## 六、数一下

- 判定点 6 条:齐备 2(D1/D3)、部分 2(D4/D6)、不符 2(D2 已修 / D5 未决)
- 表 12 条:齐备 9、有漂移/缺口 3(T2 已修注释、T8 已修+兜底、T10 未决)
- 跨表/索引面 3 条:14 表口径(F8 未决)、索引盘点(补 1 个)、迁移回写(**已回写**)
- **合计 21 条结论 / 10 条不符 / 就地修 6 条(索引 2 + 注释 3 + 唯一性兜底 1)/
  遗留待决策 4 条 + 低优先 2 条**
