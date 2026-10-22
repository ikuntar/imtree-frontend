# 前端 → 后端:实现期发现的缺陷(第三批,2026-10-22)

基线 `74ebd82`。**第 1 条阻塞编辑功能,建议优先**;其余为一致性与文档问题。
每条都给了最小复现,可直接当验收脚本用(复现脚本在前端仓库 `workspace/verify/`,用后端 `scripts/e2e/journeys.py` 起链)。

## 1. BUG-EDIT-AUTHZ:编辑已落库,客户端却收到 `ERR_SCOPE_DENIED`(P0)

**现象**:作者编辑自己的消息:数据库里正文被改写、`edited_at`/`edit_count` 都已更新,**但客户端收到 `ERR_SCOPE_DENIED`「仅原发送者可编辑该消息」**。

**实测证据**(`workspace/verify/diag_sender.py`,单链路):
```
AUTH_OK.user_id  alice= user:u-alice
send ack  seq=1 status=ok
edit   → ERR_SCOPE_DENIED (rid_ref=3)
DB after edit: [(1, 'u-alice', '改后', edited_at=1792662529834, edit_count=1), ...]
```
编辑效果落库了,应答却是否定——两种可能都对客户端有害:用户看到"编辑失败"但内容其实变了,且重试会二次计数。

**定位提示**:`internal/store/messages.go:EditMessage`
- 前置探测用 `sender_id` 与入参 `senderID` 比对(`curSender.String != senderID`),这一关**显然通过了**(否则不会执行 UPDATE);
- 之后又用 `res.RowsAffected() == 0` 把 `author` 置 false。实测 UPDATE 确实改了行,却仍被判 0 行 → 应改为**以前置探测结论为准**,或用 `SELECT changes()` 前确认无其他语句干扰、或干脆返回 `found && author` 由前置比对唯一决定。

**期望**:编辑成功回 `MSG_ACK(seq=目标 seq, status=ok)`,并向其他在线成员重投 `MSG(kind=edit, seq, body)`;
非作者/系统消息才回 `ERR_SCOPE_DENIED`;目标不存在回 `ERR_MSG_NOT_FOUND`(这两种现状是对的)。

**验收**:`scripts/e2e` 加一例:作者编辑自己消息 → ACK;他人编辑 → 403;编辑后 PULL 拿到新正文且 `edited_at` 存在。
(前端集成测试里已把这条挂成"已知缺陷跳过",修好后会自动变成强断言。)

## 2. BUG-OFFLINE-UPDATE:离线期间的编辑/撤回,补拉永远拿不到(P1)

**现象**:`PULL` 只返回 `since_seq < seq ≤ since+limit` 的区间(PROTOCOL §4.4);而编辑/撤回是**原地更新旧 seq**、不产生新 seq。
于是:离线期间别人撤回了旧消息 → 你重连补拉,服务端回 0 条,**本地永远保留原文**,且没有任何提示。

**实测证据**(`workspace/verify/probe_offline_revoke.py`):
```
alice 首拉: [(1, 'text', '要撤回的')] max_seq=1
bob 撤回 seq=1 → 0x11 ok
alice 重连 PULL(since_seq=1) → 消息数 0
补拉是否带回墓碑: False
结论:无法同步
```
体验后果:撤回不生效(对离线方),编辑不生效;用户会以为自己看到的是最新内容。

**建议(任选其一,前端都能接)**:
- a) `PULL_RESP` 增加增量更新区:`updated: [ {seq, kind, body, head, msg_ts} ]`,返回"`edited_at`/`revoked_at` 晚于客户端游标时间"的行(需要客户端带上 `since_ts`);
- b) 新增 `GET /v1/convs/{id}/changes?since_ts=`(控制面 HTTP,和会话列表同族);
- c) 最低限度:客户端每次重连后对"最近 N 条"做一次全量核对(代价大,不推荐,但后端不改也能做)。

**验收**:上述探针脚本改为:离线期间撤回 → 重连补拉/变更接口能拿到 `seq=1` 的墓碑形态。

## 3. `sender_id` 形态不一致(裸 id vs principal)(P2,文档+一致性)

- 数据库 `messages.sender_id` 与 `conversation_members.user_id` 是**裸 id**(`u-alice`);
- 线上载荷(MSG 投递、PULL_RESP)的 `sender_id` 是 **principal**(`user:u-alice`);
- `/v1/users?ids=` 与会话成员列表要**裸 id**。

现状能跑,但同一族数据两种写法,客户端每次渲染/取名都要归一(前端已做 `bareUserId()`)。**建议在 PROTOCOL §2.3/§4 与 API 里明写这条**,或统一成一种。

## 4. `AUTH_OK.heartbeat_interval` 与实际心跳不一致(P2)

`internal/api/server.go:23` 常量 `heartbeatSeconds = 25` 填进 AUTH_OK,而 `internal/api/heartbeat.go:21` 实际 PING 间隔是 `15s`。
PROTOCOL 已改成"固定 15、以 AUTH_OK 下发值为准"——文档与实现自相矛盾。建议 AUTH_OK 直接下发真实间隔(15),客户端也就不用猜。

## 附:本批验收怎么跑
```bash
# 编辑缺陷(单链路)
python3 workspace/verify/diag_sender.py      # 期望修复后:edit resp 是 0x11,不是 0x03
# 离线更新缺陷
python3 workspace/verify/probe_offline_revoke.py   # 期望修复后:补拉带回墓碑
# 前端整体(含真链 18 项)
python3 scripts/e2e-core.py
```
