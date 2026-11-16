# 后端交接:资源 / 授权 / 引用 三层模型(2026-11-15)

> 写给后端 agent。自包含:现状事实、目标、改动清单、API 草案、迁移、验收线。
> 前端侧已按"兼容现状"实现,所以下面每一项都可以独立交付,不会卡住前端口子。

## 0. 一句话

把"共享目录可见性"和"服务授权"从**会话的附属物**改成**独立生命周期的策略行**:
资源归属主、授权是策略、会话里只是引用(pin)。会话解散/删除不再决定资源与授权是否存在,
但**退群必须立刻失去访问**、**解散必须显式撤销并进审计**。

## 1. 现状(已核实的事实,含代码位置)

| 事实 | 位置 |
|---|---|
| `grants` 已支持 `principal` = `user:` / `agent:` / `conv:`,且 `perm` 白名单已含 `dav:mount`、`file:read` | `db/schema.sql` grants 段 |
| `shares.bind_conv` 是**单一会话 id**,`ON DELETE SET NULL`;注释已写明"语义是 ACL 而非开关" | `db/schema.sql` shares 段 |
| `GET /v1/shares` 只按 `bind_conv IS NULL OR 我是该会话成员` 过滤,**不看 grants** | `internal/store/shares.go` `ListSharesForUser` |
| 服务侧已认 share 级授权(`resource='share:<id>'` 或裸 id,`perm in (file:read,dav:mount)`) | `internal/store/service_acl.go` |
| 服务注册可带 `bind_conv`,`/v1/services` 出 `source=conv_share`、`via=<conv_id>` | `internal/api`,API.md §1.10 |
| `conv:` 授权在 `/v1/services` 里 `via` 是 **grant id**,不是会话 id;`GET /v1/grants` 的 `grants` 只按 principal 字面命中,不展开群成员 | API.md §1.12、§1.10 |
| 解散群 `DissolveConv`:打墓碑 + 清空成员关系,消息与文件保留;**不撤销 grants** | `internal/store/conv_gov.go:73` |

由此产生的三个症状:

1. 目录只能"绑一个群":想同时给两个人 + 两个群,做不到;群解散后 `bind_conv` 指向墓碑,无人可见但行还在。
2. 服务授权到群之后,客户端无法回答"这个授权是不是本会话的"(`via` 只有 grant id)。
3. 解散后 `conv:` 授权行仍 `revoked=0`、未过期,只是"没人满足成员条件"——**隐式失效在审计里看不见**,
   事后无法回答"这条访问是什么时候、因为什么没的"。

## 2. 目标模型(三层,前端已按这个口径写设计)

```
资源 resource   服务(svc:<node>:<name>) / 共享目录(share:<node>:<name>) / 文件(file:<id>)
                生命周期:注册、在线、软删。属主所有。与会话无关。
        ↓
授权 policy     一行 = (principal, resource, perm, exp, revoked)
                principal: user:/agent:/conv:  ← 会话只是"受众的一种"
                生命周期:显式签发、显式撤销、到期。解散会话 = 显式撤销,不是"悄悄失效"。
        ↓
引用 pin        会话里的那张卡/那行:(conv_id, resource, pinned_by)
                生命周期:跟随会话(删会话即删引用)——但**只影响展示,不影响权限**。
```

"生命周期不跟随会话"的准确含义:

- 资源、授权:**不因会话删除而消失**,只由属主/到期/显式撤销决定;
- 引用(pin):**随会话删除而消失**,因为它本来就是会话的 UI 元素;
- 权限生效:**仍按成员资格动态判定**(入群生效、退群失效),这条不能松。

## 3. 不变量(改完必须成立,建议直接写进测试)

1. **退群立即失效**:`conv:` 授权只对"当前成员"生效;退群后同一 token 再连必须被拒。
2. **解散必须留痕**:解散时把该会话的 `conv:` 授权显式 `revoked=1`,记录原因与时间,并落审计链;
   不允许"行还在、没人能匹配"这种隐式状态作为终态。
3. **会话 id 不复用/不复生**:解散是墓碑;不允许"重建同 id 会话导致旧授权复活"。
4. **删除会话不动资源**:`shares`/`services`/`grants`(非 conv principal 的)不受影响。
5. **可见性可解释**:任一条 `GET /v1/shares` 结果都能回答"为什么我能看见它"(绑定的会话 / 哪条授权)。

## 4. 改动清单(按可独立交付排序)

### P0-1 `GET /v1/shares` 认授权行(解耦可见性)

`ListSharesForUser` 的 WHERE 增加 grants 分支,保留 `bind_conv` 兼容(旧行继续有效):

```sql
AND (
  s.bind_conv IS NULL OR s.bind_conv = ''                       -- 公共目录(现状保留)
  OR EXISTS (SELECT 1 FROM conversation_members m                -- 旧语义:绑定的会话
             WHERE m.conv_id = s.bind_conv AND m.user_id = ?)
  OR EXISTS (SELECT 1 FROM grants g                              -- 新语义:授权行
             WHERE g.revoked = 0 AND g.exp > :now
               AND g.resource IN ('share:' || s.id, s.id)
               AND g.perm IN ('dav:mount', 'file:read')
               AND (g.principal = 'user:' || :uid
                    OR g.principal = 'agent:' || :uid
                    OR (g.principal LIKE 'conv:%' AND EXISTS (
                          SELECT 1 FROM conversation_members m2
                          WHERE m2.conv_id = substr(g.principal, 6) AND m2.user_id = :uid))))
)
```

响应每行补两个字段(前端要用,缺省空串即可向后兼容):

```json
{ "…": "…", "via": "grant:<id> | conv:<id> | \"\"", "visible_reason": "public|bind_conv|grant" }
```

### P0-2 解散会话时显式撤销(审计可见)

`DissolveConv` 同事务内:

```sql
UPDATE grants SET revoked = 1, revoked_at = :now, revoked_reason = 'conv_dissolved'
WHERE principal = 'conv:' || :convID AND revoked = 0;
```

- `revoked_reason` 是新列(见 §5 迁移),允许为空以兼容旧行;
- 审计落一条 `grant_revoke_bulk`(`actor`=解散者,`target`=`conv:<id>`,detail 里给受影响条数);
- `shares.bind_conv = :convID` 的行:**置 NULL 而不是删除**(目录与文件是属主的,不属于群)。

### P1-3 `/v1/services` 补会话归属(让客户端能按会话聚合)

二选一,取实现小的:

- A. 每行补 `conv_id`:当命中 `conv:` 授权时填该会话 id(多命中取最近一条),否则空串;
- B. 新只读聚合 `GET /v1/convs/{id}/resources` → `{ services:[…], shares:[…] }`,
  内部 = `conv_share(bind_conv=id)` ∪ `conv:` 授权命中的服务 ∪ 该会话可见目录。

推荐 B(语义清楚、前端一次请求、以后加 pin 也顺),A 可作为 B 的过渡。

### P1-4 目录绑定写接口(网页/手机端能"挂到会话")

```
POST   /v1/shares/{id}/bind   { "conv_id": "c-…" }   → { "id": "…", "bind_conv": "c-…" }
DELETE /v1/shares/{id}/bind                           → { "id": "…", "bind_conv": "" }
```

- 权限:share 的 `owner_id`(= 创建者)或 admin;`conv_id` 必须是请求者的会话且未解散;
- 副作用:审计 `share_bind` / `share_unbind`;幂等(重复绑定同一会话返回 200);
- 这是"用 bind_conv 的旧语义做一个显式动作",等 P0-1 的授权形态铺开后可退化为 `POST /v1/grants`。

### P2-5 会话引用 pin(可选,纯 UI)

```sql
CREATE TABLE conv_pins (
  conv_id   TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  resource  TEXT NOT NULL,              -- svc:<id> / share:<id> / file:<id>
  pinned_by TEXT NOT NULL REFERENCES users(id),
  pinned_at INTEGER NOT NULL,
  PRIMARY KEY (conv_id, resource)
);
```

```
GET    /v1/convs/{id}/pins          → { pins:[{ resource, pinned_by, pinned_at }] }
POST   /v1/convs/{id}/pins          { "resource": "svc:…" } → 204(需对该资源有可见性)
DELETE /v1/convs/{id}/pins/{resource} → 204
```

**只影响展示**:pin 不授予任何权限;删会话级联删 pin;资源消失时 pin 返回 `missing=true` 而不是报错。

### P2-6 `source` / `via` 收敛(可最后做)

`/v1/services` 现在 `source` 四选一 + `via` 语义混用(grant id / conv id / share id)。建议:
保留 `source`,`via` 统一成 `{ "kind": "grant|conv|share", "id": "…" }`,
新增 `audience`(`user|conv|agent`)与 `conv_id`。**这是破坏性变更,给一个兼容期**(旧字段保留一年)。

## 5. 数据模型 / 迁移(只增列,不改语义)

```sql
ALTER TABLE grants ADD COLUMN revoked_reason TEXT;   -- 'conv_dissolved' / 'owner_revoke' / NULL
CREATE INDEX IF NOT EXISTS idx_grants_conv_principal
  ON grants(principal) WHERE principal LIKE 'conv:%' AND revoked = 0;
```

关于 `exp`:ACL 型授权("长期给这个群用")不适合短 TTL。两个选项,建议第二个:

- 用哨兵值 `exp = 4102444800`(2100-01-01)表示"不自动过期";
- 或加 `kind TEXT NOT NULL DEFAULT 'token' CHECK (kind IN ('token','acl'))`,`acl` 行 `exp` 允许 0 表示不过期。
  读路径统一按 `kind='acl' OR exp > now` 判定。

## 6. 兼容与迁移

- 旧 `bind_conv` 行继续有效(P0-1 的 WHERE 保留了旧分支),不需要数据回填;
- 新接口先只写不读也行:前端可以先靠 `bind_conv` 展示,等 P0-1 上线后再用授权行;
- `pin` 表独立,删了也不影响任何鉴权路径;
- 建议顺序:**P0-2(审计/撤销)→ P0-1(可见性)→ P1-3(归属)→ P1-4(绑定写)→ P2**。
  P0-2 独立且风险最低,可以先发。

## 7. 验收线(可脚本化,前端会对拍)

1. **退群即失效**:A 把 `svc:x` 授权给群 G,B 在 G 里能连;B 退群后同一设备同一 token 再 `STREAM_OPEN` → 403/`ERR_FORBIDDEN`。
2. **解散留痕**:解散 G 后
   - `GET /v1/grants`(属主视角)`issued` 里该行 `revoked=true`;
   - 审计能查到 `grant_revoke_bulk`,detail 含条数;
   - 原成员再连 → 拒绝。
3. **目录多受众**:同一 `share:<id>` 同时给 user:B 与 conv:G,两条路径都能在 `/v1/shares` 看到,
   且 `visible_reason` 分别正确;撤销其中一条,另一条仍可见。
4. **删除会话不动资源**:删/解散 G 后,`GET /v1/shares` 里由 `user:` 授权可见的目录仍在,
   `GET /v1/services` 里 `user:` 授权的服务仍在。
5. **可见性可解释**:任取一条 `/v1/shares` 行,`visible_reason` 与 DB 里的绑定/授权一致。
6. **回归**:现有 `bind_conv` 场景(节点注册带 bind_conv → 群成员可见)行为不变。

## 8. 风险 / 边界

- **性能**:`/v1/shares` 现在多两个 EXISTS。会话数/授权数都很小(自用 <100),但请给 `grants.principal` 加部分索引(§5),并在压测里确认 P99 不退化。
- **审计爆炸**:解散一个大群可能一次撤销几十条,审计建议一条汇总 + detail 里给 id 列表,不要一条一行。
- **权限提升**:P1-4 的 `bind` 接口必须校验"我是 share 的 owner 或 admin",否则任何人可把别人的目录挂到任意群。
- **不做的部分**:pin 不参与鉴权;`conv:` 授权不因"会话被冻结"而失效(冻结是发言限制,不是访问撤销)——这条请确认与现有语义一致。

## 9. 代码位置速查(后端)

| 用途 | 文件 |
|---|---|
| 目录可见性 | `internal/store/shares.go` → `ListSharesForUser` |
| 解散逻辑 | `internal/store/conv_gov.go:73` → `DissolveConv` |
| 服务列表来源判定 | `internal/store/service_acl.go`、`internal/api`(SVC_LIST 组装) |
| 授权表 / 放行 | `db/schema.sql` grants、`internal/store/grants.go`、网关 `CheckGrant` |
| 审计 | `internal/audit`(现有 `conv_*` 事件旁加 `grant_revoke_bulk`、`share_bind`) |

## 10. 前端配合(已就绪的部分)

- 会话头部「资源」抽屉:按 `conv_share` + `bind_conv` 目录先上,P1-3/P1-4 上线后自动补全;
- 服务页「分享 → 给某个群」已经是 `principal: conv:<id>` 的现成路径,不用改;
- 「我的 → 共享目录」目前只读,等 P1-4 才有"挂到会话"的按钮。

---

## 11. 验收中发现的一个缺口(**已修:后端 361cd38**,2026-11-16 前端复验通过)

**现象**:目录属主解绑后,`GET /v1/shares` 里**看不到自己的目录了**,于是前端「我的 → 共享目录」
里这一行消失,想再挂回去也没有入口(API 还认属主,但 UI 上没有对象可操作)。

**复现**(前端脚本 `workspace/probe-share-owner.ts`,dev 网关):

```
绑定前: ['share:node-dev:docs@bind_conv/conv:c-…']
解绑后属主还能看见自己的目录吗: 不能(缺口)   ← listShares 返回 []
(用 id 直接 POST /bind 仍成功 → 数据没坏,只是列不出来)
```

**原因**:`ListSharesForUser` 的 WHERE 只有 public / bind_conv 成员 / grants 三条,
没有"我是属主"这一条(`shares.owner_id`)。

**建议**:加一条分支,并给 `visible_reason='owner'`(优先级放最前,便于 UI 标"我的"):

```sql
OR s.owner_id = :uid
```

```json
{ "id":"share:node-dev:docs", "visible_reason":"owner", "via":"" }
```

**验收**:属主解绑后仍能在 `/v1/shares` 看到该行(reason=owner),可再次 bind;
非属主看不到;其余可见性判定顺序不变(owner > public > bind_conv > grant)。
前端拿到 `owner` 后会显示"属主的目录"并恢复「挂载」入口。

### 复验(2026-11-16,后端 `361cd38`)

- `go test -tags sqlite_fts5 ./internal/store/` → ok;
- `scripts/e2e/resource_lifecycle.py` → 总计 17 项,通过 17 项;
- 前端探针 `workspace/probe-share-owner.ts`:解绑后 `listShares()` 仍返回
  `share:node-dev:docs@owner`,并能再次 `bind` 回群;
- 界面:「我的 → 共享目录」显示 `我的目录 · 挂在本群「一号机房(夜班)」`,解绑后变 `我的目录 · 未挂载`,可再挂。
