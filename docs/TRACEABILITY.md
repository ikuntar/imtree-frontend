# 需求追溯矩阵(TRACEABILITY)

> 生成方式:三路并行核对(只读文档 + 静态检索实现与用例)+ 主会话合并;
> 状态:`已覆盖`(有实现+有自动化证据)/`仅实现未测`/`未实现`/`有意不做`(文档明确不做);
> 证据列为**静态检索**结果(测试函数名或 e2e 脚本),真实运行结论见 [VERIFY-REPORT.md](VERIFY-REPORT.md)。
> **本表是 2026-10-29 上午的快照**;当天随后修掉的条目见文末「修订记录」,以修订记录为准。
> **2026-12-24 变更**:消息编辑已移除(发送后不可编辑,仅可撤回;`kind=edit` → `ERR_BAD_FRAME`);表中编辑相关条目(M-03/M-04/M-06/A-08/A-28/D13-1 等)以变更后协议为准。

## 汇总

| 项 | 数量 |
|---|---|
| 追溯行总数 | 250 |
| 已覆盖 | 203 |
| 仅实现未测 | 16 |
| 未实现 | 11 |
| 有意不做 | 17 |

### 主要缺口(按影响排序)

1. **`ERR_SEQ_GAP` 服务端从不发出** —— 已明确为客户端本地策略(ERRORS.md 注明),不是缺陷,但要按此实现。
2. **`/v1/convs` 无变更推送** —— 只能轮询;`rev` 已覆盖改名与成员变动(2026-10-29 补),客户端比对 `rev` 即可，不必全量拉。
3. **群管理员(`my_role=admin`)无授予接口** —— v1 只会出现 owner/member,已文档标注为二期。
4. **DESIGN §9 旅程①/③ 未按字面验收** —— 杀进程重连补拉由 `scripts/verify/ops` 覆盖(17 条 ACK 零丢失);服务挂载旅程只覆盖 WebDAV over 流,缺「挂载点内真实读写」。
5. **Windows 命名管道仅构建通过** —— 未上真机;`--parent-pid` 在 Windows 显式不支持。
6. **可选设计项未做** —— `GET /v1/ca`、静态托管 `web_root`(设计稿标为可选)。
7. **非 v1 必须项** —— 管理端批量动作、审计 actor/target 过滤。

---

## API 端点与错误码

# 追溯矩阵 Part 1 — API 端点 + 错误码

| 需求ID | 来源(文件:小节) | 期望行为(≤20字) | 实现位置(文件:行) | 自动化证据(测试函数名/scripts/e2e 脚本) | 状态 |
|---|---|---|---|---|---|
| API-1.1 | API.md:1.1 | 邀请码核销建号(免登录,限速) | internal/adminapi/account.go:106 redeemInvite | TestRedeemInvite / TestUserNameConflictOnInviteRedeem | 已覆盖 |
| API-1.2 | API.md:1.2 | 设备列表,标注 current | internal/adminapi/account.go:21 listDevices | TestListDevices / TestDeviceListMarksCurrent | 已覆盖 |
| API-1.3 | API.md:1.3 | 吊销单设备,禁止吊当前 | internal/adminapi/account.go:48 revokeDevice | TestRevokeDevice | 已覆盖 |
| API-1.4 | API.md:1.4 | 改密并吊销他端凭证 | internal/adminapi/account.go:78 changePassword | TestChangePassword | 已覆盖 |
| API-1.5 | API.md:1.5 | L1 一次性码,非admin限本人 | internal/adminapi/controlplane.go:554 handleL1Self;endpoints.go:148 | TestControlPlaneL1Self / TestCreateL1 / TestCreateL1_UnknownUserRejected | 已覆盖 |
| API-1.6 | API.md:1.6 | 管理员建号,重名 409 | internal/adminapi/endpoints.go:162 createUser | TestCreateUserAndInvite / TestUserNameConflictIs409 | 已覆盖 |
| API-1.7 | API.md:1.7 | 管理员建会话,conv_id 冲突409 | internal/adminapi/endpoints.go:65 createConv | TestCreateConv / TestCreateConvDuplicate409 / TestCreateConv_UnknownMemberRejected | 已覆盖 |
| API-1.8 | API.md:1.8 | 签发邀请码,返回明文 code | internal/adminapi/invites.go:14 createInvite | TestCreateUserAndInvite | 已覆盖 |
| API-1.9 | API.md:1.9 | 吊销邀请,已吊销幂等 | internal/adminapi/invites.go:37 revokeInvite | TestRevokeInviteIdempotent / TestRevokeInviteErrors | 已覆盖 |
| API-1.10 | API.md:1.10 | 审计查询+整链校验 | internal/adminapi/audit.go:25 listAudit | TestListAudit / TestListAuditAuthAndMethod | 已覆盖 |
| API-1.11 | API.md:1.11 | 可挂载共享目录(ACL过滤) | internal/adminapi/shares.go:33 listShares | TestListSharesEndpoint | 已覆盖 |
| API-1.12a | API.md:1.12 | 签发 grant,仅资源属主 | internal/adminapi/grants.go:95 createGrant | TestGrantsEndpoints | 已覆盖 |
| API-1.12b | API.md:1.12 | 列 grants/issued 两集合 | internal/adminapi/grants.go:196 listGrants | TestGrantsEndpoints | 已覆盖 |
| API-1.12c | API.md:1.12 | 撤销 grant,幂等不泄存在性 | internal/adminapi/grants.go:223 revokeGrant | TestRevokeGrantAudited / TestGrantsEndpoints | 已覆盖 |
| API-1.13 | API.md:1.13 | 会话列表含 rev/my_role/未读水位 | internal/adminapi/controlplane.go:123 listConvs | TestControlPlaneListConvs / TestConvsMyRole / scripts/e2e/batch3.py | 已覆盖 |
| API-1.14 | API.md:1.14 | 建会话;p2p 幂等,grp≤50 | internal/adminapi/controlplane.go:267 createConvSelf | TestControlPlaneP2PIdempotent / TestControlPlaneGroupLimit / e2e/contract_controlplane.py | 已覆盖 |
| API-1.15 | API.md:1.15 | 当前身份+存储配额快照 | internal/adminapi/controlplane.go:423 me | TestControlPlaneMeAndUsers / e2e/contract_controlplane.py | 已覆盖 |
| API-1.16 | API.md:1.16 | 用户查找,q/ids 二选一 | internal/adminapi/controlplane.go:471 listUsers | TestControlPlaneMeAndUsers / e2e/contract_controlplane.py | 已覆盖 |
| API-1.17 | API.md:1.17 | 登出作废当前会话,幂等 | internal/adminapi/controlplane.go:534 logout | TestControlPlaneLogout / e2e/contract_controlplane.py | 已覆盖 |
| API-1.18 | API.md:1.18 | CORS 白名单默认关闭,预检204 | internal/httpx/cors.go:1(cors_test 同包);WS Origin internal/transport/ws.go:49 | TestCORSDisabledNoHeaders / TestCORSPreflightHit / TestCORSStar | 已覆盖 |
| API-1.19 | API.md:1.19 | 改群名,仅群主/群管 | internal/adminapi/controlplane.go:368 renameConv | TestConvNameAndMembersRead | 已覆盖 |
| API-1.20 | API.md:1.20 | 我可用的服务清单+来源标注 | internal/adminapi/services_list.go:102 listServices | TestServicesListOwner / TestServicesListDedupPriority / TestServicesListSortAndAuth | 已覆盖 |
| API-1.21 | API.md:1.21 | refresh 轮换续期,不顶号 | internal/adminapi/token_refresh.go:28 tokenRefresh | TestTokenRefreshOKDoesNotSupersede / TestTokenRefreshReuseRevokesAll / e2e/admin_plane.py | 已覆盖 |
| API-1.22 | API.md:1.22 | 我的文件列表,分页+状态过滤 | internal/files/handlers.go:913 list | TestListFilesOnlyMineExcludesUploading / TestListFilesCursorPagination / TestListFilesStatusFilter | 已覆盖 |
| API-1.22b | API.md:1.22b | 写端点仅属主,非属主404 | internal/files/handlers.go:433 loadOwnedFile | TestHoldReleaseEndpoint(非属主 404) / TestDownloadAuthSessionMember | 已覆盖 |
| API-1.23 | API.md:1.23 | 删文件立即释放配额,幂等 | internal/files/handlers.go:996 deleteFile | TestDeleteOwnerFreesDiskAndQuota / TestDeleteAlreadyDeletedIdempotent / TestDeleteNotOwner403 | 已覆盖 |
| API-1.24 | API.md:1.24 | 原地变更同步(since_rev) | internal/adminapi/controlplane.go:200 convChanges | TestConvChangesSync / TestConvChangesAuthz / e2e/batch3.py | 已覆盖 |
| API-1.25 | API.md:1.25 | 管理端用户列表+admin_count | internal/adminapi/admin_read.go:69 listAdminUsers | TestAdminUsersListFields / TestAdminUsersMetaAdminCount / TestAdminUsersQPrefixEscaped | 已覆盖 |
| API-1.26 | API.md:1.26 | 用户详情(设备/会话数/存储) | internal/adminapi/admin_read.go:148 adminUserDetail | TestAdminUserDetail | 已覆盖 |
| API-1.27 | API.md:1.27 | 邀请列表,expired 读时判定 | internal/adminapi/admin_read.go:205 listAdminInvites | TestAdminInvitesList | 已覆盖 |
| API-1.28 | API.md:1.28 | 管理端会话列表(只读) | internal/adminapi/admin_read.go:270 listAdminConvs | TestAdminConvsList | 已覆盖 |
| API-1.29 | API.md:1.29 | 停用:四处同时生效 | internal/adminapi/admin_life.go:117 disableUser | TestAdminDisableUser_RevokesEverything / _KicksSessions / _SelfForbidden / _LastAdminForbidden | 已覆盖 |
| API-1.30 | API.md:1.30 | 恢复账号,不恢复凭证 | internal/adminapi/admin_life.go:194 enableUser | TestAdminEnableUser_KeepsDevicesRevoked | 已覆盖 |
| API-1.31 | API.md:1.31 | 重置口令,明文只出现一次 | internal/adminapi/admin_life.go:227 resetUserPassword | TestAdminResetPassword_ExplicitAndGenerated | 已覆盖 |
| API-1.32 | API.md:1.32 | 改角色,不能降最后管理员 | internal/adminapi/admin_life.go:289 setUserRole | TestAdminSetUserRole_Guards | 已覆盖 |
| API-1.33 | API.md:1.33 | 踢线但不吊销凭证 | internal/adminapi/admin_life.go:357 kickUser | TestAdminKickUser_NoCredentialChange | 已覆盖 |
| API-1.34 | API.md:1.34 | 群主解散:p2p 拒,幂等 | internal/adminapi/conv_gov_api.go:64 dissolveConv | TestDissolveConvRules / e2e/admin_plane.py | 已覆盖 |
| API-1.35 | API.md:1.35 | 冻结只读 / 解冻,幂等 | internal/adminapi/conv_gov_api.go:22 freeze;:27 unfreeze | TestConvFreezeUnfreeze | 已覆盖 |
| ERR-01 | ERRORS.md:帧面§7 | 未鉴权先发帧 → 401 | internal/api/errors.go:16;auth/errors.go | TestAuthGate / TestUnauthenticated | 已覆盖 |
| ERR-02 | ERRORS.md:帧面§7 | 凭证过期 → 401,须续期 | internal/auth/jwt.go:140 | TestVerifyAccessExpired / TestL1ExpiredNoConsume | 已覆盖 |
| ERR-03 | ERRORS.md:帧面§7 | 吊销/refresh 重放 → 401 | internal/auth/errors.go:15 | TestRefreshReuseRevokesAll / TestRefreshReuseConcurrentRevocation | 已覆盖 |
| ERR-04 | ERRORS.md:帧面§7 | 设备绑定不符 → 403 | internal/auth/redeem.go:108 | TestBindL1DeviceMismatch / TestL1RedeemRejectsForgedProof | 已覆盖 |
| ERR-05 | ERRORS.md:帧面§7 | 角色/scope 不足 → 403 | internal/api/errors.go:20 | TestEditNonAuthorRejected / TestGrpAddNonOwnerRejected / TestRevokeAuthz | 已覆盖 |
| ERR-06 | ERRORS.md:帧面§7 | 同 device_id 顶号 → 409 | internal/auth/errors.go:18 | TestSupersedeSameDevice | 已覆盖 |
| ERR-07 | ERRORS.md:帧面§7 | 重复 AUTH 状态冲突 → 409 | internal/api/server.go:270 | 无(仅含码常量,需人工确认) | 仅实现未测 |
| ERR-08 | ERRORS.md:帧面§7 | proto_version 越窗 → 426 | internal/api/errors.go:22 | TestAuthProtoVersionMismatch | 已覆盖 |
| ERR-09 | ERRORS.md:帧面§7 | 单帧超 16MiB → 413 后断连 | internal/api/errors.go:23 | TestFrameTooLargeErrThenClose | 已覆盖 |
| ERR-10 | ERRORS.md:帧面§7 | 帧头/JSON 非法 → 400 断连 | internal/api/errors.go:24 | TestAuthMissingFieldIsBadFrame / TestPoC_MsgMissingClientMsgID_NoPanic | 已覆盖 |
| ERR-11 | ERRORS.md:帧面§7 | body 超 4000 rune/64KB → 413 | internal/api/handlers.go:44 | 无(需人工确认) | 仅实现未测 |
| ERR-12 | ERRORS.md:帧面§7 | 会话不存在/已解散 → 404 | internal/api/errors.go:26 | TestGrpLeaveMissingConvNotFound / TestConvNotFoundVsNotMember / TestDissolvedConvRejected | 已覆盖 |
| ERR-13 | ERRORS.md:帧面§7 | 存在但非成员 → 403 | internal/api/errors.go:28 | TestNonMemberPullAndMsgDenied / TestConvNotFoundVsNotMember | 已覆盖 |
| ERR-14 | ERRORS.md:帧面§7 | 编辑/撤回目标 seq 不存在 | internal/api/errors.go:29 | TestRevokeMissingTarget | 已覆盖 |
| ERR-15 | ERRORS.md:帧面§7 | 心跳失联 → 408 拆连接 | internal/api/errors.go:48 | TestHeartbeatTimeoutClosesSession | 已覆盖 |
| ERR-16 | ERRORS.md:帧面§7 | 业务参数不满足 → 400 不断连 | internal/api/errors.go:36 | TestGrpAddOver50BusinessRejectKeepsConn / TestMsgAttachmentsOverDefaultRejected | 已覆盖 |
| ERR-17 | ERRORS.md:帧面§7 | 补拉两次仍空洞 → 500 | 仅常量 internal/api/errors.go:30,无发出点 | 无 | 未实现 |
| ERR-18 | ERRORS.md:帧面§7 | 分项限速 → 429 + after_ms | internal/api/errors.go:31;adminapi/errors.go:26;files/errors.go:31 | TestMSGRateLimit / TestLoginRateLimit / TestAdminEndpointRateLimit / TestFilesEndpointRateLimit | 已覆盖 |
| ERR-19 | ERRORS.md:帧面§7 | 发送队列满 → 429 带 queue_pos | internal/api/errors.go:53 | TestStreamQueueFull / TestQueueOverflowEmitsErrFrameAndCloses / TestSendQueueSlowConsumerContract | 已覆盖 |
| ERR-20 | ERRORS.md:帧面§7 | 引用文件不存在/不可见 → 404 | internal/api/errors.go:38 | TestMsgAttachNotOwner / TestStreamOpenAuthorizationRequired | 已覆盖 |
| ERR-21 | ERRORS.md:帧面§7 | 引用未 ready 文件 → 409 | internal/api/errors.go:39 | TestMsgAttachNotReady / TestDownloadStateGuards | 已覆盖 |
| ERR-22 | ERRORS.md:帧面§7 | 旧码:outbox 引用已 GC 文件 | internal/files/errors.go:17(仅常量保留) | 无(2026-10-23 起数据面不发) | 有意不做 |
| ERR-23 | ERRORS.md:帧面§7 | 文件已删/回收 → 410 不读盘 | internal/files/errors.go:41 | TestDeletedFileReads410 / TestDeletedAttachmentMemberGets410 | 已覆盖 |
| ERR-24 | ERRORS.md:帧面§7 | 群冻结拒写 → 403 | internal/api/errors.go:27 | TestFrozenBlocksNewMessage / TestFrozenAllowsEditAndRevoke / TestFrozenBlocksGrpOpsButAllowsLeave | 已覆盖 |
| ERR-25 | ERRORS.md:帧面§7 | 账号停用 → 403 不重试 | internal/auth/errors.go:25;admin_life.go:107 | TestAdminDisableUser_KicksSessions / TestAdminDisableUser_RevokesEverything | 已覆盖 |
| ERR-26 | ERRORS.md:帧面§7 | 旧码:uploading 超 24h 被 GC | internal/files/errors.go:18(仅常量保留) | 无(已并入 ERR_FILE_DELETED) | 有意不做 |
| ERR-27 | ERRORS.md:/files§7 | 单文件超 100MB/4GB → 413 | internal/files/errors.go:27 | TestInitiateRejects / TestChunkOversizeRejected / TestChunkIndexOutOfRange | 已覆盖 |
| ERR-28 | ERRORS.md:/files§7 | 磁盘水位超限 → 507 | internal/files/errors.go:20 | TestInitiateRejects / TestStorageCheckReadsSharedFlag / TestDiskWaterLevels | 已覆盖 |
| ERR-29 | ERRORS.md:/files§7 | 配额超 → 507;群满借用同码 | internal/files/errors.go:21;internal/api/errors.go:41 | TestInitiateRejects / TestGrpAddOverLimitRejected | 已覆盖 |
| ERR-30 | ERRORS.md:服务流§7 | service_id 不存在/摘除 → 404 | internal/api/errors.go:44 | TestStreamUnknownService / TestStreamOpenAuthorizationRequired / TestStreamOpenGrantCnfBindsDevice | 已覆盖 |
| ERR-31 | ERRORS.md:服务流§7 | SVC_REG id 冲突且 spec 不符 | internal/api/stream.go:599 | 无(需人工确认) | 仅实现未测 |
| ERR-32 | ERRORS.md:服务流§7 | 目标节点离线 → 503/CLOSE | internal/api/errors.go:46 | TestStreamNodeOfflineClose | 已覆盖 |
| ERR-33 | ERRORS.md:服务流§7 | 直传失败仅可观测,不发帧 | internal/api/errors.go:57(frame.ErrDirectFailed) | 无(文档明示服务端不主动发) | 有意不做 |
| ERR-34 | ERRORS.md:通用§7 | 未分类异常 → 500 | internal/api/errors.go:32;adminapi/errors.go:27;files/errors.go:22 | 无直测(仅作兜底分支,需人工确认) | 仅实现未测 |
| ERR-35 | ERRORS.md:HTTP面§7 | 设备/邀请不存在 → 404 | internal/adminapi/errors.go:33 | TestRevokeDevice(asserts ErrNotFound) / TestRevokeInviteNotFound | 已覆盖 |
| ERR-36 | ERRORS.md:HTTP面§7 | 唯一键/用户名重复 → 409 | internal/adminapi/errors.go:39 | TestUserNameConflictIs409 / TestCreateConvDuplicate409 | 已覆盖 |
| ERR-37 | ERRORS.md:HTTP面§7 | 方法不符 405 码应复用 BAD_REQUEST | internal/adminapi/errors.go:36(实发 ERR_METHOD_NOT_ALLOWED) | 无 | 未实现 |
| ERR-38 | ERRORS.md:/files§7 | complete 校验不符 → 422+bad_chunks | internal/files/errors.go:19 | TestCompleteHashMismatch | 已覆盖 |

## 汇总

- **总条数:76**(端点 38 条:1.1–1.35,含 1.12 三个子项、1.22/1.22b/1.23 与 1.34/1.35 合并小节;错误码 38 条)。
- **状态分布:已覆盖 67 / 仅实现未测 4 / 未实现 2 / 有意不做 3**。
  - 仅实现未测 4 条:ERR-07(重复 AUTH)、ERR-11(MSG body 超限)、ERR-31(SVC_CONFLICT)、ERR-34(ERR_INTERNAL 兜底),均无断言用例。
- **Top5 缺口**
  1. **ERR-37 405 码值偏差**:API.md §1 前言与 ERRORS.md §5 明定「方法不符 → 405 + `ERR_BAD_REQUEST`」,实现统一发 `ERR_METHOD_NOT_ALLOWED`(adminapi/errors.go:36,routes.go:118/159/171/200/217 等 8 处)。文档或码必须二选一对齐,且无任何测试锁定期望码。
  2. **ERR-17 `ERR_SEQ_GAP` 未实现**:仅有常量(internal/api/errors.go:30),全仓无发出点;PROTOCOL 要求的「补拉两次仍空洞」检测缺失,seq 空洞目前静默通过。
  3. **ERR-07 `ERR_PROTOCOL_STATE` 无测试**:发出点在 internal/api/server.go:270(连接已鉴权重复 AUTH),但无任何测试断言该码——最容易被回归掉的协议状态机分支。
  4. **ERR-11 `ERR_MSG_TOO_LARGE` 无测试**:internal/api/handlers.go:44 发码,但 body 4000 rune / 64KB 上限无正负用例,文档声称的 413 语义未验证。
  5. **ERR-31 `ERR_SVC_CONFLICT` 无测试**:internal/api/stream.go:599 发码,SVC_REG id 冲突分支无对应用例,冲突判定(spec 不符 vs 幂等重注册)无证据。

### 备注(实现与文档的其它偏差,非缺口但需人工确认)
- API.md §1.1 称核销限速为「固定键 `invite:redeem`,240/分钟」,实现改为「按来源 IP `invite:<host>`,`KindInvite` 10/分钟」(internal/adminapi/routes.go:43-50,注释称黑盒红队 D6 修复)。文档未同步。
- API.md §1.12 DELETE /v1/grants 声明「id 为空/含 `/` → 400」,代码在 grants.go:223 分支处理,无独立用例断言该 400。
- API.md §1.22b 声明 complete/hold/release 三者对非属主一律 404:hold/release 有断言(TestHoldReleaseEndpoint),complete 走同一 `loadOwnedFile`,但无专门用例。

---

## PROTOCOL 帧型与 DESIGN 已决事项

# 追溯矩阵 Part 2:PROTOCOL 帧型 + DESIGN 已决事项

范围:`docs/PROTOCOL.md` §2(帧布局/枚举/字段)、§4(消息语义)、§5(文件/群组帧);
`docs/DESIGN.md` §8(已决事项表)、§9(验收标准)。
状态口径:`已覆盖`=实现+自动化证据;`仅实现未测`=有代码无自动化断言;`未实现`=无代码;`有意不做`=DESIGN 明示非目标。
实现行号以当前 dev 分支为准。

## A. §2.1 帧层不变量

| 需求ID | 来源(文件:章节) | 期望行为 | 实现位置(文件:行) | 自动化证据(测试名/脚本) | 状态 |
|---|---|---|---|---|---|
| P-01 | PROTOCOL §2.1 | 连接首字节 transport ID 协商:客户端发 0x49,服务端回 0x49;不符即拒 | internal/frame/frame.go:19, internal/api/server.go:132-142, internal/transport/tcp.go:93 | TestTransportTCPHandshake / internal/transport/transport_test.go;TestAuthGate(internal/api/api_test.go:454) | 已覆盖 |
| P-02 | PROTOCOL §2.1 | 帧=4B 大端长度前缀(=帧头+载荷,不含前缀)+8B 帧头+载荷 | internal/frame/frame.go:107-122 | TestTV11ByteExact(internal/frame/frame_test.go:15) | 已覆盖 |
| P-03 | PROTOCOL §2.1 | 单帧 ≤16MiB,超限回 ERR_FRAME_TOO_LARGE 并断流 | internal/frame/frame.go:21,159-161 | TestFrameTooLargeErrThenClose(internal/api/frame_limits_test.go:16) | 已覆盖 |
| P-04 | PROTOCOL §2.1 | 帧头 8B:ver=0x01/type/flags=0/rid u32 大端;ver≠1 拒 | internal/frame/frame.go:116-135 | TestBadFrameSemantics(frame_test.go:75);TestTV11ByteExact | 已覆盖 |
| P-05 | PROTOCOL §2.1 | 半包/粘包必须支持;total<8 → ERR_BAD_FRAME 断连 | internal/frame/frame.go:147-174 | TestRoundTripStickySplit(frame_test.go:30);TestBadFrameSemantics | 已覆盖 |
| P-06 | PROTOCOL §2.1 | 应答帧回填请求 rid;服务端主动帧 rid=0;不得用 rid 去重 | internal/api/server.go:189-238, internal/api/handlers.go:604 | TestDeliveredFrameRIDIsZero(internal/api/deliver_rid_test.go:14) | 已覆盖 |
| P-07 | PROTOCOL §2.1 | 载荷二分:JSON=0x01-0x3F ∪ {0x90,0x91} ∪ {0xF0,0xF1};DATA(0x80) 裸字节 | internal/frame/frame.go:57-77,197-200 | TestDecodeJSONAllKnownJSONTypes(frame_test.go:154) | 已覆盖 |
| P-08 | PROTOCOL §2.1 | msg_ts/edited_at 为 u64 epoch 毫秒;ID 类为字符串 | internal/frame/types.go(帧字段 u64);internal/store/messages.go | TestMsgAckMsgTsMillisOnSend / TestMsgAckMsgTsMillisOnEdit(internal/api/audit_fixes_h3_test.go:70,78) | 已覆盖 |

## B. §2.2 帧类型枚举(逐型)

| 需求ID | 来源(文件:章节) | 期望行为 | 实现位置(文件:行) | 自动化证据(测试名/脚本) | 状态 |
|---|---|---|---|---|---|
| F-01 | PROTOCOL §2.2 (0x01) | AUTH:登录/委托凭证/节点证书一次鉴权;已鉴权重发 → ERR_PROTOCOL_STATE | internal/api/server.go:268-330 | TestAuthGate(api_test.go:454);TestAuthMissingFieldIsBadFrame(audit_fixes_h3_test.go:92) | 已覆盖 |
| F-02 | PROTOCOL §2.2 (0x02) | AUTH_OK 下发 session_id/user_id/expires_at/max_frame_bytes/heartbeat_interval | internal/frame/types.go:87-99 | TestFrameValidateRequiredFields(internal/frame/validate_test.go:21);TestAuthGate | 已覆盖 |
| F-03 | PROTOCOL §2.2 (0x03) | ERR 统一载荷 code/message/rid_ref/retryable/after_ms | internal/api/server.go(errFromCode);internal/frame | 各错误路径用例(如 TestMsgMissingClientMsgID_ValidateIsBadFrame) | 已覆盖 |
| F-04 | PROTOCOL §2.2 (0x10) | MSG 双向:发送携带 conv_id/client_msg_id,投递带 seq/sender_id | internal/api/handlers.go:25-143 | TestMsgIdempotent(api_test.go:470);TestNonMemberPullAndMsgDenied(api_authz_test.go:47) | 已覆盖 |
| F-05 | PROTOCOL §2.2 (0x11) | MSG_ACK 回 client_msg_id/seq/conv_id/status(ok\|duplicate)/msg_ts | internal/api/handlers.go(msgAck 构造) | TestMsgIdempotent;TestMsgAckMsgTsMillisOnSend | 已覆盖 |
| F-06 | PROTOCOL §2.2 (0x12) | PULL:conv_id/since_seq/limit(默认 200,上限 500) | internal/api/handlers.go:278-347 | TestTV02_补拉恰好(internal/conformance/conformance_test.go:223) | 已覆盖 |
| F-07 | PROTOCOL §2.2 (0x13) | PULL_RESP:messages 升序 + max_seq/has_more/last_read_seq/members | internal/frame/types.go(PullRespPayload);internal/api/handlers.go:278 | TestPullRespCarriesLastReadSeq(msg_edit_readmark_test.go:107);TestPullRespCarriesMembers(grp_test.go:273) | 已覆盖 |
| F-08 | PROTOCOL §2.2 (0x20) | NOTE:read 本期;kp 群变更转发;typing 二期;未知 type 忽略并 ACK | internal/api/handlers.go:348-397 | TestNoteReadAdvancesReadSeq(msg_edit_readmark_test.go:85);TestNoteUnknownTypeIgnoredWithAck(note_unknown_test.go:12) | 已覆盖 |
| F-09 | PROTOCOL §2.2 (0x21) | GRP_ADD:仅 owner,members 非空且总数 ≤50,成功回 ACK + NOTE(kp) | internal/api/handlers.go:411-454 | TestGrpAddSuccess/TestGrpAddNonOwnerRejected/TestGrpAddOverLimitRejected(grp_test.go:165,193,208) | 已覆盖 |
| F-10 | PROTOCOL §2.2 (0x22) | GRP_KICK:仅 owner;踢后立即失效 | internal/api/handlers.go:455-485 | TestGrpKickEffective(grp_test.go:227) | 已覆盖 |
| F-11 | PROTOCOL §2.2 (0x23) | GRP_LEAVE:任何成员;p2p 拒;群主不得直接退群 | internal/api/handlers.go:488-525 | TestGrpLeaveEffective/TestGrpOnP2PRejected(grp_test.go:242,257) | 已覆盖 |
| F-12 | PROTOCOL §2.2 (0x30) | STREAM_OPEN:stream_id+service_id,鉴权后 ACK,字节走 DATA | internal/api/stream.go:637-728 | TestStreamEcho(stream_test.go:43);TestStreamOpenAuthorizationRequired(api_authz_test.go:125) | 已覆盖 |
| F-13 | PROTOCOL §2.2 (0x31) | CLOSE:按 stream_id 定位;他人流拒 | internal/api/stream.go:729-794 | TestPoC_CloseOtherUsersStream_Rejected(poc_audit_test.go:106) | 已覆盖 |
| F-14 | PROTOCOL §2.2 (0x32) | ACK 通用确认:rid_ref+ok+detail;失败转 ERR | internal/api/handlers.go(ackFrame);internal/api/stream.go | TestGrpAddSuccess 等(grep ackFrame) | 已覆盖 |
| F-15 | PROTOCOL §2.2 (0x80) | DATA 二进制哑管道:只按流标签转发,禁止解析/改写载荷 | internal/api/stream.go:795-;internal/frame/frame.go:197 | TestDumbPipe_字节原样(conformance_test.go:463);TestStreamEcho | 已覆盖 |
| F-16 | PROTOCOL §2.2 (0x90) | SVC_REG:node 服务注册,冲突回 ERR_SVC_CONFLICT | internal/api/stream.go:574-617 | TestPersistNodeRegistrationWritesServices(services_reg_test.go:100) | 已覆盖 |
| F-17 | PROTOCOL §2.2 (0x91) | SVC_LIST:svc_schema=1 信封,兼容窗(未知字段/服务容忍) | internal/api/stream.go:618-636;internal/frame/types.go(SvcEntry) | TestSvcListEnvelope(stream_test.go:100);TestTV10_兼容窗(conformance_test.go:399) | 已覆盖 |
| F-18 | PROTOCOL §2.2 (0xF0/0xF1) | PING/PONG:nonce 回填;服务端 15s 周期;3 周期无 PONG 断连 | internal/api/handlers.go:398-410;internal/api/connlimits.go | TestPingPongNonceEcho(pingpong_test.go:13);TestHeartbeatTimeoutClosesSession(connlimits_test.go:140) | 已覆盖 |
| F-19 | PROTOCOL §2.2 | 未列 type 值:忽略且不回、计数、不断连 | internal/api/server.go:236-238(countUnknown) | TestUnknownFrameIgnored(api_test.go:544) | 已覆盖 |

## C. §4 消息语义

| 需求ID | 来源(文件:章节) | 期望行为 | 实现位置(文件:行) | 自动化证据(测试名/脚本) | 状态 |
|---|---|---|---|---|---|
| M-01 | PROTOCOL §4.1 | 同一 conv 内 seq 由服务端单调分配,唯一无洞,客户端不可指定 | internal/store/messages.go(INSERT 事务内取 max+1) | TestTV04_并发seq唯一(conformance_test.go:292);TestTV03_空洞不跳(:257) | 已覆盖 |
| M-02 | PROTOCOL §4.2 | client_msg_id 幂等:同 conv 重复发送返回原 seq,status=duplicate;窗口 30 天 | internal/store/messages.go:18,39;internal/config/load.go:62 | TestTV01_幂等(conformance_test.go:192);TestMsgIdempotent(api_test.go:470) | 已覆盖 |
| M-03 | PROTOCOL §4.2/§2.3 | MSG 客户端发送必须省略 seq;kind=edit 例外(seq=编辑目标,client_msg_id 可省) | internal/frame/types.go:155-177 | TestFrameValidateRequiredFields(validate_test.go:21,表内 msgReqOK:239-247) | 已覆盖 |
| M-04 | PROTOCOL §4.3 | 编辑=原地 update,不产生新 seq,仅原作者;墓碑再编辑 → ERR_SCOPE_DENIED | internal/api/handlers.go:144-195;internal/store/messages.go:245-250 | TestEditInPlace / TestEditNonAuthorRejected(msg_edit_readmark_test.go:28,68) | 已覆盖 |
| M-05 | PROTOCOL §4.3 | 撤回=原地墓碑;作者 120s 窗口 / 管理员不限 / 他人 403;已撤回幂等成功 | internal/api/handlers.go:208-277;internal/api/server.go:60-75 | TestRevokeAuthz / TestRevokeMissingTarget(revoke_authz_test.go:40,88) | 已覆盖 |
| M-06 | PROTOCOL §4.3 | 编辑帧不得携带 head.attachments → ERR_BAD_REQUEST | internal/api/handlers.go:144-195 | TestFrozenAllowsEditAndRevoke(conv_gov_test.go:46)(间接);未见专项用例 | 仅实现未测 |
| M-07 | PROTOCOL §4.4 | 补拉:since_seq 之后严格连续,遇空洞停在洞前;has_more 分批 | internal/api/handlers.go:278-347 | TestTV02_补拉恰好(conformance_test.go:223);TestTV03_空洞不跳 | 已覆盖 |
| M-08 | PROTOCOL §4.5 | 投递帧 rid=0、sender_id=principal,同一帧发多连接须复制帧头 | internal/api/handlers.go:604-624;internal/api/deliver_rid_test.go | TestDeliveredFrameRIDIsZero(deliver_rid_test.go:14);TestTwoClientsSameRID(stream_multi_test.go:100) | 已覆盖 |
| M-09 | PROTOCOL §2.3 | 线协议 sender_id=principal(user:<id>),HTTP/DB 侧裸 id(已知契约) | internal/api/handlers.go(deliver);internal/adminapi/controlplane.go | 未检索到显式双形态断言 | 仅实现未测 |

## D. §5 文件/云盘/共享目录

| 需求ID | 来源(文件:章节) | 期望行为 | 实现位置(文件:行) | 自动化证据(测试名/脚本) | 状态 |
|---|---|---|---|---|---|
| D-01 | PROTOCOL §5.1 | initiate:name/size/sha256/chunk_size(默认 8MiB)→ file_id + 已存在分片 | internal/files/handlers.go:271-364;internal/config/load.go:43 | TestInitiateRejects(files_test.go:161);TestDefaultChunkSizeFallback(chunk_size_persist_test.go:78) | 已覆盖 |
| D-02 | PROTOCOL §5.1 | 分片 PUT 8MiB/片,同 idx 重传覆盖(续传),idx 越界/超量拒 | internal/files/handlers.go:468-560 | TestChunkOverwriteResume(files_test.go:192);TestPutChunkIndexBoundsAndQuotaBypass(chunk_bounds_test.go:17) | 已覆盖 |
| D-03 | PROTOCOL §5.1 | complete 校验整体 sha256,不符 422 ERR_HASH_MISMATCH + bad_chunks | internal/files/handlers.go:561-699 | TestCompleteHashMismatch(files_test.go:215) | 已覆盖 |
| D-04 | PROTOCOL §5.1 | uploading→ready→linked;linking 与消息 INSERT 同事务;非 ready 引用拒 | internal/store/attach.go;internal/api/handlers.go(attachments 校验) | TestMsgAttachReadyLinked / TestMsgAttachNotReady / TestMsgAttachNotOwner(grp_test.go:296,315,345) | 已覆盖 |
| D-05 | PROTOCOL §5.1 | 单文件 100MB 默认、硬顶 4GB;每用户 2G;总量 12G | internal/config/load.go:40-43;internal/config/config.go:88-91 | TestDefault_ParamValues(config_test.go:36-74);TestInitiateRejects(配额/水位) | 已覆盖 |
| D-06 | PROTOCOL §5.2 | hold 30 天,到期回 ready;hold 中免疫 GC | internal/files/handlers.go:700-766;internal/files/gc.go | TestTV09HoldGCImmune(files_test.go:244);TestHoldReleaseEndpoint(hold_test.go:17) | 已覆盖 |
| D-07 | PROTOCOL §5.2 | GC 判据:ready∧引用0∧completed 超 48h,或 uploading 超 24h | internal/files/gc.go:20-23 | TestGCReapsExpiredUploading(files_test.go:431);TestGCCompleteRaceKeepsMain(:387) | 已覆盖 |
| D-08 | PROTOCOL §5.2 | 已回收文件 → ERR_FILE_RECYCLED,禁止自动重试 | internal/files/errors.go:17;internal/files/handlers.go | TestDownloadStateGuards(files_test.go:281);TestDeletedFileReads410(list_delete_test.go:291) | 已覆盖 |
| D-09 | PROTOCOL §5.3 | 共享目录 DAV Class 1 + Range + ETag,不实现锁(last-writer-wins) | internal/sharewebdav/server.go | TestOPTIONSAdvertisesDAVClass1 / TestLockMethodsForbidden(davclass_test.go:16,31) | 已覆盖 |
| D-10 | PROTOCOL §5.4 | 下载鉴权=grant+会话成员判定;跨局域网流式不落盘 | internal/files/download_auth_test.go;internal/api/stream.go | TestDownloadAuthSessionMember / TestDownloadAuthMemberRemovedFromConv(download_auth_test.go:45,103) | 已覆盖 |

## E. DESIGN §8 已决事项表

| 需求ID | 来源(文件:章节) | 期望行为 | 实现位置(文件:行) | 自动化证据(测试名/脚本) | 状态 |
|---|---|---|---|---|---|
| A-01 | DESIGN §8 账号来源 | 邀请制:注册只经邀请码(码+用户名+口令),无纯核销;管理员直建号仅管理手段 | internal/auth/invite*.go;internal/adminapi/adminapi.go | TestCreateUserAndInvite(adminapi_test.go:269);TestRedeemInvite(:394);TestRedeemInviteConcurrent(auth_test.go:329) | 已覆盖 |
| A-02 | DESIGN §8 服务互信与分享 | 属主可转发到群/会话(成员即有权,退群失效)或单独授权 2h;默认属主独享 | internal/store/services_reg.go(share_conv);internal/api/stream.go(鉴权) | TestCanConnectConvShare / TestCanConnectConvShareAfterLeave(svc_bind_conv_test.go:52,76);TestStreamOpenShareACL(shares_acl_test.go:54) | 已覆盖 |
| A-03 | DESIGN §8 设备访问控制 | 仅账号层:设备列表/单设备吊销/改密全端下线;设备白名单不做 | internal/auth/device.go;internal/adminapi/adminapi.go | TestDeviceListAndRevoke(account_test.go:15);TestRevokeDevice(adminapi_test.go:335);TestSupersedeSameDevice(api_test.go:557) | 已覆盖 |
| A-04 | DESIGN §8 群上限 | 群成员 ≤50(含 owner) | internal/store/group.go:14-16;internal/frame/types.go:266-267 | TestGrpAddOverLimitRejected(grp_test.go:208);TestGrpPayloadValidate(frame/grp_test.go:9) | 已覆盖 |
| A-05 | DESIGN §8 历史消息 | 永久保留,管理员可删 | 未见管理员删消息实现(仅撤回/墓碑) | 无 | 未实现 |
| A-06 | DESIGN §8 消息排序 | 只认 seq,时间戳以服务器为准 | internal/store/messages.go | TestTV04_并发seq唯一;TestTV03_空洞不跳 | 已覆盖 |
| A-07 | DESIGN §8 幂等窗口 | client_msg_id 保留 30 天 | internal/store/messages.go:18;internal/config/load.go:62 | TestTV01_幂等(conformance_test.go:192) | 已覆盖 |
| A-08 | DESIGN §8 编辑/撤回 | 编辑=原地 update(仅作者);撤回=墓碑(作者 120s/管理员不限/他人 403) | internal/api/handlers.go:144-277 | TestEditInPlace;TestRevokeAuthz(revoke_authz_test.go:40) | 已覆盖 |
| A-09 | DESIGN §8 typing/在线状态 | 二期顺手做(内存 presence) | 未实现(仅 device last_seen 心跳) | 无 | 未实现 |
| A-10 | DESIGN §8 跨局域网取文件 | 流式转发不落盘 | internal/api/stream.go;internal/api/httpproxy.go | journeys.py journey_service(WebDAV over stream);无「不落盘」断言 | 仅实现未测 |
| A-11 | DESIGN §8 挂载缓存 | 默认无缓存(纯穿透) | internal/sharewebdav/server.go(直接读写宿主,无缓存层) | TestReadWriteFlow(server_test.go:60)(穿透语义,无缓存专项断言) | 仅实现未测 |
| A-12 | DESIGN §8 消息跨节点 | 不做;消息只存云节点 | 无节点间消息同步代码(设计即如此) | 无(负向约束) | 有意不做 |
| A-13 | DESIGN §8 UDP 服务 | 支持转发;不支持组播/广播 | internal/noded/udp_bridge.go;internal/noded/udp_pconn.go | UDP echo 端到端 / 空闲回收 / 队列边界(udp_test.go) | 已覆盖 |
| A-14 | DESIGN §8 云盘单文件上限 | 默认 100MB、管理员可调、硬顶 4GB | internal/config/load.go:40-41,204-206;internal/config/config.go:88 | TestDefault_ParamValues(config_test.go:36);「单文件上限超硬顶」校验用例(:140) | 已覆盖 |
| A-15 | DESIGN §8 加密(TLS/CA 部分) | TLS 1.3;imtree 自产 CA 签发;自有客户端 pin 指纹;第三方装根 CA | internal/pki/pki.go;internal/config/config.go(TLS 字段);internal/transport | TestMTLS_MutualHandshake(pki/mtls_test.go:113);TestValidateTLSBothOrNeither(config/tls_test.go:11) | 已覆盖 |
| A-16 | DESIGN §8 加密(非目标部分) | 不做 E2EE;静态加密不做 | 无相关代码(明示非目标) | 无 | 有意不做 |
| A-17 | DESIGN §8 根 CA 私钥 | 与服务同机(0600),叶 397 天自动换发,根 10 年轮换;不做 HSM/离线根 | internal/pki/pki.go:25,158-174;internal/config/load.go:75-78 | TestLoadOrInit_RootChainAndFingerprint(pki_test.go:30);config 默认值与 >397 拒绝(config_test.go:82-87,147) | 已覆盖 |
| A-18 | DESIGN §8 管理端能力 | v1=只读三表+停用/恢复/改角色/重置口令/踢线;不做删号/解散群/代发/impersonation/全站搜索 | internal/adminapi/(admin_read.go,admin_life.go,controlplane.go) | TestAdminRead*;TestAdminEnableUser_KeepsDevicesRevoked(admin_life_test.go:236);adminapi 全套 | 已覆盖 |
| A-19 | DESIGN §8 监听绑定(Q7) | 默认 127.0.0.1:8443 仅回环;对外须显式 listen_addr | internal/config/load.go:19;internal/config/config.go:41 | TestDefault_ParamValues(config_test.go);config 非法 listen 用例(:217) | 已覆盖 |
| A-20 | DESIGN §8 浏览器信任路径 | 装根 CA 为主路径;pinning/自建加密兜底;「忽略证书警告」仅应急 | 客户端/部署职责,本仓仅提供 CA 与文档(README/SECURITY-REVIEW) | 无(不在后端范围) | 有意不做 |
| A-21 | DESIGN §8 并发写共享目录 | last-writer-wins,不锁 | internal/sharewebdav/server.go(临时文件+原子替换) | TestAtomicPutCommitsAndLeavesNoTemp / TestAtomicWritePreservesExistingMode(atomic_test.go:20,190) | 已覆盖 |
| A-22 | DESIGN §8 具体参数 | Q4-Q16 拍板值落 docs/PARAMS.md 并由 config 默认值承载 | docs/PARAMS.md;internal/config/load.go | TestDefault_ParamValues(config_test.go:36-91) | 已覆盖 |
| A-23 | DESIGN §8 委托凭证 | L1 一次性核销(Crockford base32,15min~2h)+ L2 绑定长会话;JWT EdDSA/PASETO;DPoP 首用绑设备;jti 黑名单 | internal/auth/(l1.go,session.go,proof.go);internal/pki/tokenkeys.go | TestL1RedeemDoubleSpend / TestL1ExpiredNoConsume / TestBindL1DeviceMismatch / TestRefreshReuseRevokesAll(auth_test.go:174,300,223,253) | 已覆盖 |
| A-24 | DESIGN §8 前端契约(HTTP) | GET /v1/convs,/v1/me,/v1/users;POST /v1/convs;p2p 幂等;未读= max_seq−last_read_seq | internal/adminapi/controlplane.go:121- | TestControlPlane*;scripts/e2e/contract_controlplane.py | 已覆盖 |
| A-25 | DESIGN §8 L1 签发权 | 任意登录用户可签本人;admin 可指定他人;引擎须独立 device_id/L2 不与聊天共用 refresh | internal/adminapi/controlplane.go(L1 self);internal/auth | TestControlPlaneL1Self(controlplane_test.go:311);TestCreateL1_UnknownUserRejected(adminapi_test.go:243) | 已覆盖 |
| A-26 | DESIGN §8 Web 七层代理 | Web 前端不承载 /proxy/*;/proxy 保持 Bearer 供脚本与原生客户端 | internal/api/httpproxy.go | TestHTTPProxyAuthAndNotFound(httpproxy_test.go:341);TestHTTPProxyRejectsUDP(:393) | 已覆盖 |
| A-27 | DESIGN §8 引擎库化 | internal/clid → pkg/imtreeclient;module 路径不改 | pkg/imtreeclient/(state.go,daemon.go,events.go) | pkg/imtreeclient 全套测试(clid_test/daemon_test/state_test) | 已覆盖 |
| A-28 | DESIGN §8 编辑/撤回权限(G-14) | 撤回=作者或管理员,作者窗口 120s;编辑仅作者 | internal/api/server.go:60-75;internal/api/handlers.go:208-277 | TestRevokeAuthz / TestRevokeMissingTarget(revoke_authz_test.go:40,88) | 已覆盖 |
| A-29 | DESIGN §8 服务绑群 | SvcEntry.bind_conv 可选;会话成员可连;退群失效;绑定不存在时注册成功并丢弃 | internal/frame/types.go(SvcEntry.BindConv);internal/api/stream.go;internal/store/services_reg.go | TestSvcEntryBindConvRoundTrip / Omitted(frame/svc_bind_conv_test.go:13,51);TestStreamOpenConvGrantDynamicMembership(conv_grant_test.go:15) | 已覆盖 |
| A-30 | DESIGN §8 用户名唯一 | users.name UNIQUE;重名 409 ERR_CONFLICT;存量重名拒启动 | db/schema.sql;internal/store/users.go;internal/config | TestUserNameConflictOnInviteRedeem(users_unique_admin_test.go:45);TestCreateUserAndInvite | 已覆盖 |
| A-31 | DESIGN §8 隧道复用 | yamux v0.1.2 over TLS1.3;KeepAlive 15-30s;bulk/交互分两条 TCP;QUIC 二期 | internal/tunnel/config.go:31-48;internal/tunnel/server.go | TestConfigDefaults / 多流隔离 / 关闭语义(tunnel_test.go:58,124,272) | 已覆盖 |
| A-32 | DESIGN §8 共享目录挂载 | WebDAV Class 1+Range+ETag(不宣告锁);Windows 内置挂载为主;安卓 SAF | internal/sharewebdav/;pkg/imtreeclient/mount.go | TestOPTIONSAdvertisesDAVClass1(davclass_test.go:16);TestBuildEndpointPrecedence(mount_test.go:146);daemon_smoke.py map/unmap | 已覆盖 |
| A-33 | DESIGN §8 HTTP/2 | 仅网页控制面/云盘数据面,不做隧道 mux | 无 HTTP/2 隧道 mux 代码(设计约束) | 无(负向约束) | 有意不做 |

## F. DESIGN §9 验收标准

| 需求ID | 来源(文件:章节) | 期望行为 | 实现位置(文件:行) | 自动化证据(测试名/脚本) | 状态 |
|---|---|---|---|---|---|
| V-01 | DESIGN §9-1 | 协议一致性测试全过(PROTOCOL §8 TV-01..12) | internal/conformance/;各包对应测试 | conformance_test.go(TV-01/02/03/04/08/10)+ README 映射表 | 已覆盖 |
| V-02 | DESIGN §9-2① | 双人聊天 + 杀进程重连补拉 | internal/api;scripts/e2e/journeys.py:204 | journeys.py journey_message(收发+PULL 补拉,未真杀进程) | 仅实现未测 |
| V-03 | DESIGN §9-2② | 云盘发文件(断点续传) | internal/files/handlers.go | journeys.py journey_files;TestChunkOverwriteResume(分片级续传) | 已覆盖 |
| V-04 | DESIGN §9-2③ | 共享目录挂载 + 跨局域网取文件 | internal/sharewebdav/;pkg/imtreeclient/mount.go | journeys.py journey_service(WebDAV over 流);daemon_smoke.py(map/unmap);无端到端「挂载后取文件」 | 仅实现未测 |
| V-05 | DESIGN §9-3 | 安全底线:限速生效、口令过期/设备绑定生效、审计可查 | internal/ratelimit;internal/auth;internal/audit | TestMSGRateLimit(ratelimit_test.go:14);TestL1ExpiredNoConsume;TestBindL1DeviceMismatch;audit 查询用例 | 已覆盖 |
| V-06 | DESIGN §9-4 | 控制面契约:会话/用户目录/L1 自助/登出/邀请注册/CORS | internal/adminapi/;internal/httpx/cors.go | scripts/e2e/contract_controlplane.py | 已覆盖 |
| V-07 | DESIGN §9-5 | 引擎验收:重启免新 L1 + 守护模式 | pkg/imtreeclient/daemon.go | scripts/e2e/restart_engine.py;scripts/e2e/daemon_smoke.py | 已覆盖 |

## 汇总

- **总条数 86**:§2.1 帧层 8 / §2.2 帧型 19 / §4 消息语义 9 / §5 文件 10 / DESIGN §8 已决事项 33 / DESIGN §9 验收 7。
- **状态分布**:已覆盖 74;仅实现未测 6(M-06、M-09、A-10、A-11、V-02、V-04);未实现 2(A-05 管理员删历史消息、A-09 typing/presence);有意不做 4(A-12 消息跨节点、A-16 E2EE/静态加密、A-20 浏览器信任路径、A-33 HTTP/2 隧道 mux)。
- 帧型:§2.2 列出的 19 个 type 值(0x01~0xF1)全部有实现且均有对应自动化用例;未知帧容忍、载荷二分(JSON/二进制)都有守卫测试。

### Top3 缺口

1. **A-05 管理员删除历史消息未实现**(DESIGN §8 明写「永久保留,管理员可删」)。代码只有作者/管理员撤回(原地墓碑),没有管理员删消息的 HTTP/帧入口,也无审计动作;属产品承诺与实现对不齐,建议补 `DELETE /v1/admin/messages/{conv}/{seq}` + 审计 + 用例。
2. **§9-2 两条端到端旅程未按字面验收**。V-02 要求「杀进程重连补拉」,`journey_message` 只是新连接 PULL,未真杀进程;V-04 要求「共享目录挂载 + 跨局域网取文件」,`journey_service` 只验证 WebDAV over 流,`daemon_smoke.py` 只验证 map/unmap 命令,缺「挂载点内真实读写文件」闭环。这是 §9 验收标准 #2 的直接缺口。
3. **两条新协议约束无回归测试**。M-06「编辑帧禁带 head.attachments」(handlers.go:153-160 已实现并回 ERR_BAD_REQUEST)、M-09「线协议 sender_id=principal / HTTP 与 DB 裸 id」均无专项断言,后续重构容易静默回退;另 M-09 是前后端已知契约,建议加一条 PULL_RESP 形态断言钉死。

---

## 管理端能力与后端缺口(G/E 系列)

# 追溯矩阵 Part 3:管理端能力矩阵 + 前端契约缺口(ADMIN-DESIGN / BACKEND-GAPS)

范围:`docs/ADMIN-DESIGN.md`(A1-A4/B1-B5/C1-C2 + 「不做」清单 + §3 统一约定 + §5/§6 边界)、
`docs/BACKEND-GAPS.md`(G-1..G-20、E-1..E-8、决定 11/12/13)。核基于 2026-10-29 的 dev 分支工作树。

状态口径:
- `已覆盖` = 有实现 + 至少一条自动化证据(单测或 `scripts/e2e/` 真连脚本);
- `仅实现未测` = 代码在,但没有钉住该行为的测试;
- `未实现` = 文档要求、代码里没有;
- `有意不做` = 文档明说「不做」(设计取舍,不是缺口)。

> 注:ADMIN-DESIGN §3 的 `meta.total`、A4 的 `updated_ts` 语义、C1 的「HTTP 改名同判」三处与实现有偏差,
> 已单列成行,不与主体能力混在一条里(否则「已覆盖」会掩盖细节缺口)。

## 一、ADMIN-DESIGN 能力矩阵(§2)

| 需求ID | 来源(文件:小节) | 期望行为 | 实现位置(文件:行) | 自动化证据 | 状态 |
|---|---|---|---|---|---|
| A1 | ADMIN-DESIGN.md §2 A1 / §3 A1 | `GET /v1/admin/users`:`q` 名字**前缀**、`role=admin\|member`、`status=active\|disabled` 过滤;keyset 游标(默认 50/上限 200);字段 id/name/role/disabled/created_at/last_seen/device_count | internal/adminapi/admin_read.go:69-117;internal/store/admin_users.go:55-123 | admin_read_test.go `TestAdminUsersListFields`/`TestAdminUsersQPrefixEscaped`/`TestAdminReadBadParams`;store:admin_users_test.go `TestListAdminUsersFiltersAndMeta`/`TestListAdminUsersCursor`;e2e admin_plane.py:48-65,83-86 | 已覆盖 |
| A1-cursor | ADMIN-DESIGN.md §3 统一约定(分页一律 keyset) | 翻页用 `limit+cursor`,不用 offset;游标不存在时从头发(重放安全) | admin_read.go:25-38;store admin_users.go:76-88,115-118 | store:admin_users_test.go `TestListAdminUsersCursor` | 已覆盖 |
| A1-escape | ADMIN-DESIGN.md §3 统一约定(LIKE 转义 `% _ \`) | 传 `%` 不得返回全站 | store admin_users.go:61-64(`escapeLike(q)+"%"`,ESCAPE '\\') | admin_read_test.go `TestAdminUsersQPrefixEscaped`;e2e admin_plane.py:63-65(`?q=%`) | 已覆盖 |
| A1-meta | ADMIN-DESIGN.md §3 A1 响应示例 `meta:{admin_count,total}` | `meta.admin_count`=未停用管理员数;`meta.total`=总条数 | admin_read.go:56-66(仅 `AdminCount`;`total` 未实现) | `TestAdminUsersMetaAdminCount` 只断言 admin_count;e2e 只查 admin_count | 未实现 |
| A2 | ADMIN-DESIGN.md §2 A2 / §3 A2 | `GET /v1/admin/users/{id}`:disabled_at/created_at/devices[ua,last_seen,revoked]/conv_count/storage{used,quota};不存在 → 404 `ERR_NOT_FOUND` | admin_read.go:148-185;store admin_users.go:136-188 | admin_read_test.go `TestAdminUserDetail`;e2e admin_plane.py:67-71 | 已覆盖 |
| A3 | ADMIN-DESIGN.md §2 A3 / §3 A3 | `GET /v1/admin/invites`:`status=pending\|redeemed\|expired\|revoked` 过滤;`expired` 为**读时判定**不靠回写;note/issuer/redeemed_by/redeemed_at 齐全 | admin_read.go:205-246;store admin_users.go:203-259(过期限定 `status='pending' AND expires_at<now` + 读时改写) | admin_read_test.go `TestAdminInvitesList`;store `TestListAdminInvitesStatusDerivation`;e2e admin_plane.py:73-77 | 已覆盖 |
| A4 | ADMIN-DESIGN.md §2 A4 / §3 A4 | `GET /v1/admin/convs`:`type=p2p\|grp` 过滤;conv_id/type/name/owner/member_count/max_seq/updated_ts;只读,不解散不改名 | admin_read.go:270-309;store admin_users.go:276-324(owner 取 members.role='owner') | admin_read_test.go `TestAdminConvsList`;store `TestListAdminConvs`;e2e admin_plane.py:79-80,180-183 | 已覆盖 |
| A4-updated | ADMIN-DESIGN.md §3 A4(示例 `updated_ts`) | `updated_ts` 应表达会话活跃度(最后消息时刻,与 §3 A1 的「时间出口一律毫秒」同口径) | store admin_users.go:296 取 `c.created_at`,handler 仅 ×1000 | 无(store 注释自认「本端点只读不做活跃度排序」) | 仅实现未测 |
| B1 | ADMIN-DESIGN.md §2 B1 / §3 B1 | `POST /admin/users/{id}/disable` 四处同时生效:disabled=1+disabled_at、全部 issued_tokens revoked、全部 devices revoked+token_hash 清空、踢在线连接(原因 `ERR_ACCOUNT_DISABLED`);响应回 revoked_devices/revoked_tokens | admin_life.go:117-189;store admin_users.go:327-356,397-420;踢线 admin_life.go:107-112→api/registry.go:421 | admin_life_test.go `TestAdminDisableUser_RevokesEverything`/`_KicksSessions`(踢线为桩测);e2e admin_plane.py:89-99 | 已覆盖 |
| B1-idem | ADMIN-DESIGN.md §3 B1(幂等:重复停用回同一结果,吊销计数 0) | 已停用再停用 → 200 `disabled=true`,revoked_* = 0,不重复吊销/不重复审计 | admin_life.go:147-155 | admin_life_test.go `TestAdminDisableUser_Idempotent`;e2e admin_plane.py:101-102 | 已覆盖 |
| B2 | ADMIN-DESIGN.md §2 B2 / §3 B2 | `POST /enable` 只复位 disabled,**不恢复任何凭证**(设备仍 revoked,必须重新登录);已启用再启用幂等 200 | admin_life.go:194-222;store admin_users.go:327-356 | admin_life_test.go `TestAdminEnableUser_KeepsDevicesRevoked`;e2e admin_plane.py:104-108 | 已覆盖 |
| B3 | ADMIN-DESIGN.md §2 B3 / §3 B3 | `POST /password`:可显式给口令或 `null` 由服务端生成;只存 argon2id 哈希,明文仅在响应出现一次;吊销全部 refresh;审计 `user_password_reset` 不含明文;不引入 must_change_password | admin_life.go:227-284;internal/auth/admin.go:66-97;internal/auth/argon2.go:42-56 | admin_life_test.go `TestAdminResetPassword_ExplicitAndGenerated`;e2e admin_plane.py:125-131 | 已覆盖 |
| B4 | ADMIN-DESIGN.md §2 B4 / §3 B4 | `POST /role` 护栏:不能改自己、不能降级最后一个未停用 admin、目标已停用则拒;同角色幂等 200;审计 `user_role_change` | admin_life.go:289-351;store admin_users.go:126-133,359-380 | admin_life_test.go `TestAdminSetUserRole_Guards`;e2e admin_plane.py:111-122 | 已覆盖 |
| B5 | ADMIN-DESIGN.md §2 B5 / §3 B5 | `POST /kick` 只踢线不动凭证(重连仍可用),回 `kicked`;审计 `user_kick` | admin_life.go:357-390 | admin_life_test.go `TestAdminKickUser_NoCredentialChange`(钉住 active 凭证/设备 revoked 计数不变);e2e admin_plane.py:134-137 | 已覆盖 |
| C1 | ADMIN-DESIGN.md §2 C1 / §3「冻结」 | 管理员冻结:只读——拒新消息、拒加人、拒踢人、回 `ERR_CONV_FROZEN`;放行 PULL/已读/退群/编辑/撤回;状态经 `GET /v1/convs` 与管理端列表对客户端可见;幂等 `changed=false`;审计 `conv_freeze` | adminapi/conv_gov_api.go:22-57;store/conv_gov.go:39-71;帧面闸 internal/api/handlers.go:68-80(发送)、542-550(加人/踢人,pull/leave 放行);列表字段 adminapi/controlplane.go:118,171;admin_read.go:259 | adminapi/conv_gov_test.go `TestConvFreezeUnfreeze`;store `TestSetConvFrozenIdempotent`;api/conv_gov_test.go:21-89(冻结拒发/编辑放行/加人拒/退群放行);e2e admin_plane.py:151-170 | 已覆盖 |
| C1-rename | ADMIN-DESIGN.md §3「冻结」第 1 条(拒改名,**HTTP 改名同判**) | 冻结期间群改名也应拒 `ERR_CONV_FROZEN` | adminapi/controlplane.go:368-419(`renameConv` 只判成员角色/类型,不查 `conversations.frozen`) | 无(api/conv_gov_test.go 只覆盖帧面发送与成组操作) | 未实现 |
| C2 | ADMIN-DESIGN.md §2 C2 / §3「冻结」 | 解冻:逆操作,`frozen=0`;重复解冻幂等 `changed=false`;审计 `conv_unfreeze` | conv_gov_api.go:27-57;store/conv_gov.go:39-71 | conv_gov_test.go `TestConvFreezeUnfreeze`(含重复 changed=false、404);e2e admin_plane.py:163-169 | 已覆盖 |
| DISSOLVE | ADMIN-DESIGN.md §3「解散(群主,不可逆)」 | `POST /v1/convs/{id}/dissolve` 仅群内 owner;p2p 400;打墓碑 dissolved_at/by + 清空成员关系;消息文件保留;重复解散 `already=true`;审计 `conv_dissolve` | conv_gov_api.go:64-95;store/conv_gov.go:78-119 | adminapi/conv_gov_test.go `TestDissolveConvRules`;store `TestDissolveConvOwnerOnlyAndRemovesMembership`/`TestDissolveKeepsMessagesForAudit`;e2e admin_plane.py:173-185 | 已覆盖 |
| AUDIT-CHAIN | ADMIN-DESIGN.md §1 原则2 / §4 / §3「复用现有」 | 每个写动作落审计;审计是哈希链,`GET /v1/admin/audit` 可查且 `chain_ok` 反映整链自洽;动作常量 user_disable/enable/password_reset/role_change/kick/conv_freeze/unfreeze/dissolve;审计体不含明文口令或 token | internal/audit/audit.go:45-52;adminapi/audit.go:25-82(VerifyChain 独立于查询窗口);调用点 admin_life.go:184,220,280,349,388、conv_gov_api.go:53,92 | adminapi/audit_endpoint_test.go `TestListAudit`/`TestListAuditAuthAndMethod`;e2e admin_plane.py:140-144(含 chain_ok) | 已覆盖 |
| AUDIT-FILTER | ADMIN-DESIGN.md §3「复用现有」/§7 批 D(可选) | 审计支持 `?actor=&target=` 过滤(文档标「非 v1 必须」) | adminapi/audit.go:3-10 只实现 since_ts/limit/action | 无 | 未实现 |
| ERR-CODES | ADMIN-DESIGN.md §5 错误码表 | `ERR_ACCOUNT_DISABLED` 403(停用后登录/续期/旧 access)、`ERR_NOT_FOUND` 404(admin 面查不存在的用户/邀请/会话)、`ERR_SCOPE_DENIED` 403(非 admin 或防自锁护栏,带具体 message);不给「最后一个管理员」造专码 | adminapi/errors.go;routes.go:249-274(401/403);护栏 message admin_life.go:158,168,327,341 | adminapi_test.go `TestUnauthenticated`/`TestNonAdminRejected`;admin_life_test.go `_SelfForbidden`/`_LastAdminForbidden`/`_NotFound`;e2e admin_plane.py:84-86,111-114 | 已覆盖 |
| SAFE-NOBATCH | ADMIN-DESIGN.md §6「管理面无批量动作」 | v1 不做批量停用/批量签码 | routes.go:149-242 全部路由逐条单资源,无 batch/复数动作端点 | 无(以路由表缺省为证,无测试) | 仅实现未测 |
| SAFE-RESCUE | ADMIN-DESIGN.md §6「管理员自己忘记口令=运维问题,走本地 SQL/CLI 救援」 | 不设计「管理员互救」接口,救济走本地运维 | routes.go:149-242 无互救/找回端点 | 无(以路由表缺省为证,无测试) | 仅实现未测 |

## 二、ADMIN-DESIGN 明确不做(§2「v1 明确不做」)

| 需求ID | 来源(文件:小节) | 期望行为 | 实现位置(文件:行) | 自动化证据 | 状态 |
|---|---|---|---|---|---|
| NO-DELETE-USER | ADMIN-DESIGN.md §2 不做「删除账号」/§8 | 不提供删号(消息/审计/附件引用 user id),用停用代替 | routes.go:161-191 admin/users/{id} 仅 GET 详情与 disable/enable/password/role/kick,无 DELETE | 无(有意留白) | 有意不做 |
| NO-ADMIN-DISSOLVE | ADMIN-DESIGN.md §2 不做「解散群(管理员)」 | 管理员不解散他人群,解散是群主权利;管理员用冻结止血 | routes.go:219-236 admin/convs/{id} 仅 freeze/unfreeze;dissolve 只在用户面 convs/(controlplane 路由 routes.go:104-107)且判 owner | e2e admin_plane.py:173-176(非群主解散 403) | 有意不做 |
| NO-IMPERSONATE-SEND | ADMIN-DESIGN.md §2 不做「代发消息/代上传」 | 管理面无代发、无代传文件 | routes.go:149-242 无消息/上传写入端点;HTTP 面只有 files 数据面走本人身份 | 无(有意留白) | 有意不做 |
| NO-IMPERSONATE-LOGIN | ADMIN-DESIGN.md §2 不做「代登录(impersonation)」 | 无「以他人身份登录」通道;运维需求由停用+重置口令覆盖 | routes.go 无 impersonate/act-as 端点;auth 只发本人主体 token(requireUser routes.go:279-292 取 `claims.Sub`) | 无(有意留白) | 有意不做 |
| NO-GLOBAL-SEARCH | ADMIN-DESIGN.md §2 不做「全站消息搜索」 | 不做全站消息搜索(最大泄露面) | routes.go 无 search 端点;A1 的 `q` 仅 name 前缀 | admin_read_test.go `TestAdminUsersQPrefixEscaped`(前缀语义) | 有意不做 |
| NO-SUPER-ADMIN | ADMIN-DESIGN.md §2 不做「群/文件/服务的超级管理」 | 不做群/文件/服务的超级管理员(属主模型够用) | routes.go 无 admin/files、admin/shares 端点;services 只有本人清单(services_list.go) | adminapi/services_list_test.go `TestServicesListOtherUserEmpty` | 有意不做 |

## 三、BACKEND-GAPS G-1..G-20(协议与 HTTP 契约缺口)

| 需求ID | 来源(文件:小节) | 期望行为 | 实现位置(文件:行) | 自动化证据 | 状态 |
|---|---|---|---|---|---|
| G-1 | BACKEND-GAPS.md §G-1 / 决定 1 | `GET /v1/convs`:任意登录用户,只列我是成员的会话;conv_id/type/members/max_seq/last_read_seq/updated_ts/name;`limit` 默认 100 夹 1~500 + offset;`updated_ts` DESC 稳定排序;被拉新群不设事件(重连/打开重拉) | internal/adminapi/controlplane.go:121-175;store 侧 ListConvs | controlplane_test.go `TestControlPlaneListConvs`;e2e contract_controlplane.py:99-103 | 已覆盖 |
| G-2 | BACKEND-GAPS.md §G-2 / 决定 1 | `GET /v1/me`{user_id,name,role,device_id};`GET /v1/users`(任意登录用户),`q` 或 `ids` 二选一(同给/都不给 → 400),只回 id/name,`q` 子串限 50 条、`ids` ≤100 且缺失静默 | controlplane.go:430-531(me 含 storage)、478-531(listUsers) | controlplane_test.go `TestControlPlaneMeAndUsers`;e2e contract_controlplane.py:71-85(含互斥 400) | 已覆盖 |
| G-3 | BACKEND-GAPS.md §G-3 / 决定 1 | `POST /v1/convs`:p2p 恰好 1 人且非己、同两人幂等复用 `created:false`(单事务查后建);grp members ≥1 且含自己 ≤50;成员不存在/含己 → 400;审计 `conv_create` | controlplane.go:267-364 | controlplane_test.go `TestControlPlaneP2PIdempotent`/`TestControlPlaneGroupLimit`;e2e contract_controlplane.py:89-108 | 已覆盖 |
| G-4 | BACKEND-GAPS.md §G-4 / 决定 8 | `conversations.name` 新增列;`GET /v1/convs` 返回 name(空串=未命名,p2p 恒空);`POST /v1/convs/{id}/name` 群 owner/admin 可改,普通成员 403、非成员 404、p2p 400,名长 1~64;审计 `conv_rename` | controlplane.go:366-419;db/schema.sql conversations.name;store SetConvName | conv_extras_test.go `TestConvNameAndMembersRead`;e2e contract_controlplane.py:111-116 | 已覆盖 |
| G-5 | BACKEND-GAPS.md §G-5 / 决定 9 | `GET /v1/services` 返回我有权使用的服务,四来源优先级 owner>grant>conv_share>share_acl,附 node_online/direct_hint;无来源不输出(不泄露) | internal/adminapi/services_list.go:1-160 | services_list_test.go 8 个用例(`TestServicesListOwner`/`_Grant`/`_ConvShare`/`_ShareACL`/`_DedupePriority`/`_SortAndAuth` 等);e2e contract_controlplane.py:120 | 已覆盖 |
| G-6 | BACKEND-GAPS.md §G-6 / 决定 8 | `GET /v1/convs` 列表项附 `members_read:{user_id:last_read_seq}`,与 members 同集合 | controlplane.go:112,148-171 | conv_extras_test.go `TestConvNameAndMembersRead`;e2e contract_controlplane.py:103 | 已覆盖 |
| G-7 | BACKEND-GAPS.md §G-7 | 配置 `http.allowed_origins`;OPTIONS 预检免鉴权;允许头 Authorization/Content-Type/If-Match/Range,暴露头 Retry-After/ETag/Content-Range/Content-Length;WS CheckOrigin 按同一白名单(空配置=拒带 Origin 的浏览器升级) | internal/httpx/cors.go:43-104;internal/transport/ws.go:54-89;internal/config/config.go:49 | httpx/cors_test.go 9 个用例;transport/ws_origin_test.go `TestWSUpgraderCheckOriginWired`;e2e scripts/e2e/smoke-cors-ws.sh;红队 scripts/verify/redteam_black/run.py:713(F1) | 已覆盖 |
| G-8 | BACKEND-GAPS.md §G-8 / 决定 8 | `GET /v1/devices` 每项增 `current:true\|false`,由本次请求凭证的 device_id 判定 | internal/adminapi/account.go:35-38 | conv_extras_test.go `TestDeviceListMarksCurrent`;e2e contract_controlplane.py:126-128(恰一台 current) | 已覆盖 |
| G-9 | BACKEND-GAPS.md §G-9 / 决定 3 | 选 ③:Web 不承载七层代理,`/proxy/*` 保持 Bearer 头供脚本/原生客户端;明示「纯网页用户没有转发能力」 | docs/API.md `/proxy` 边界节 + ADMIN/DESIGN §8;代码侧无改动(有意) | 无(决策条目) | 有意不做 |
| G-10 | BACKEND-GAPS.md §G-10 | PROTOCOL §2.3 字段表补 edit 例外(要求带目标 seq、client_msg_id 可省) | docs/PROTOCOL.md §2.3 勘误 | 文档条目;代码侧 internal/frame/types.go `Validate` 为既有行为 | 已覆盖 |
| G-11 | BACKEND-GAPS.md §G-11 / 决定 13 #8 | 心跳示意值统一 15;`AUTH_OK.heartbeat_interval` 下发真实生效值 | docs/PROTOCOL.md:109,158(`固定 15`);代码侧下发真实间隔 | e2e contract_controlplane.py:176(`==15`) | 已覆盖 |
| G-12 | BACKEND-GAPS.md §G-12 | 交付 docs/OPEN-QUESTIONS.md | docs/OPEN-QUESTIONS.md(文件在仓) | 无(交付物条目) | 已覆盖 |
| G-13 | BACKEND-GAPS.md §G-13 / 决定 1 | 写明未读 = `max_seq − last_read_seq` 客户端本地算,不另设接口;墓碑不计入 max_seq | docs/API.md:433;docs/PROTOCOL.md:225 | 文档条目 | 已覆盖 |
| G-14 | BACKEND-GAPS.md §G-14 / 决定 5 / 决定 11 #1 | 撤回:作者本人窗口内(缺省 120s,`tokens.retract_window`)、管理员不限时可撤他人,其余 403 `ERR_SCOPE_DENIED`;目标不存在 404 `ERR_MSG_NOT_FOUND`;编辑仅作者 | internal/api/handlers.go:208-260;窗口 internal/api/server.go:55-75;配置 internal/config/load.go:63;store 只读 `MessageMeta`/`UserRole`(adapters/store_adapter.go:121) | api/revoke_authz_test.go `TestRevokeAuthz`/`TestRevokeMissingTarget`;e2e batch3.py:69-86(他人编辑 403、撤回墓碑) | 已覆盖 |
| G-15 | BACKEND-GAPS.md §G-15 / 决定 4 | 转发引擎从 `internal/clid` 提升为可外部导入的 `pkg/imtreeclient`;`cmd/imtree-cli` 只依赖该包;`internal/*` 可照常 import | pkg/imtreeclient/*(22 文件);cmd/imtree-cli/main.go 引用 `imtreeclient` | pkg/imtreeclient/clid_test.go/runtime_test.go/daemon_test.go;e2e scripts/e2e/restart_engine.py | 已覆盖 |
| G-16 | BACKEND-GAPS.md §G-16 / 决定 7 | `POST /v1/invites/redeem` 的 username/password 必填,缺任一 400;删除「只核销不建号」模式 | internal/adminapi/account.go:102-134;internal/auth/invite.go 前置拦截 | adminapi_test.go `TestRedeemInvite`;e2e contract_controlplane.py:160-172(纯核销 400、二次核销 400) | 已覆盖 |
| G-17 | BACKEND-GAPS.md §G-17 / 决定 6 | `users.name` UNIQUE(`ux_users_name`);重名 409 `ERR_CONFLICT`;存量重名拒绝启动并点名 | db/schema.sql:56,68;internal/store/store.go:369;adminapi/errors.go:39 | store/users_unique_test.go `TestUsersNameUniqueNewSchema`/`TestMigrateUsersNameUniqueRefusesDuplicatesThenSucceeds`;adminapi/users_unique_admin_test.go 两例;ops/run.py:767 | 已覆盖 |
| G-18 | BACKEND-GAPS.md §G-18 / 决定 1 | `POST /v1/logout` 作废当前会话 refresh 链与 access jti;重复登出幂等 200 | controlplane.go:533-549 | controlplane_test.go `TestControlPlaneLogout`;e2e contract_controlplane.py:147-153(登出后旧 access 401) | 已覆盖 |
| G-19 | BACKEND-GAPS.md §G-19 | 文档集中列「字段→单位」表(秒/毫秒/RFC3339 混用处一次说清) | docs/API.md:101「0.7 字段时间单位表」 | 文档条目;实现侧毫秒出口由 adminReadMillis(admin_read.go:42)与 e2e 断言钉住 | 已覆盖 |
| G-20 | BACKEND-GAPS.md §G-20 / 决定 2 | `POST /v1/auth/l1` 对任意登录用户放开:非 admin 省略 user_id=自己、显式给他人 403 `ERR_SCOPE_DENIED`;admin 可指定他人;TTL 夹 [15min,2h]、限速、审计 actor=签发者 | controlplane.go:551-614(`handleL1Self`);路由 routes.go:126-128 | controlplane_test.go `TestControlPlaneL1Self`;e2e contract_controlplane.py:134-142 | 已覆盖 |

## 四、BACKEND-GAPS E-1..E-8(转发引擎复用)

| 需求ID | 来源(文件:小节) | 期望行为 | 实现位置(文件:行) | 自动化证据 | 状态 |
|---|---|---|---|---|---|
| E-1 | BACKEND-GAPS.md §E-1 / 决定 4 | 可复用部分迁到 `pkg/imtreeclient`,`cmd/imtree-cli` 只依赖该包;包内可照常 import `internal/frame\|auth\|pki`;module 路径暂维持 `imtree`(第二步改名留后) | pkg/imtreeclient/clid.go,session.go,ops.go,runtime.go,state.go,events.go,daemon*.go,mount.go,trust.go(22 文件);go.mod:1 `module imtree`;cmd/imtree-cli/main.go 改用该包 | 包内 8 个 `_test.go`;e2e scripts/e2e/restart_engine.py 编译并跑通 imtree-cli | 已覆盖 |
| E-1-module | BACKEND-GAPS.md 决定 12 #4 | 可解析 module 路径(Gitea)+ tag + GOPRIVATE,让外部 `go get` | 未做:module 仍为 `imtree`,依赖 `go.work`+`replace`;决策明示「暂不做」 | 无 | 有意不做 |
| E-2 | BACKEND-GAPS.md §E-2 | 引擎不自己落盘,收 `StateStore{Load,Save}`,State 含 device_id/私钥/refresh;硬性要求 refresh **先 Save 成功再使用** | pkg/imtreeclient/state.go:22-60(State/StateStore/FileStore);持久化出口 state.go:184-196;调用点 ops.go:175-183(Save 失败即终止会话) | state_test.go `TestFileStoreRoundTrip`/`TestEnsureKeysRestoresRefresh`/`TestRefreshPersistFailureAbortsAuth`;events_test.go `TestEventPersistFailureIsError`;e2e restart_engine.py:75-86(二跑免 L1、refresh 已轮换落盘) | 已覆盖 |
| E-3 | BACKEND-GAPS.md §E-3 | `Map(svcID,localAddr)` 端口 0=自动、`Unmap`、`Status`;映射增删不重启会话 | pkg/imtreeclient/runtime.go:189-258(Map/Unmap/Status)、259-330(监听与 closeAllMappings)、351-360 | runtime_test.go `TestRuntimeMapAndStatus`/`_Unmap`/`_MapDataFlow`/`_MappingSurvivesReconnect`/`_MapUnknownService` | 已覆盖 |
| E-3-api | BACKEND-GAPS.md §E-3(签名清单) | 导出 `New(Config)`、`Login(ctx,l1)`、`Start(ctx)`、`Stop()`、`Services() []Service` | 未按该签名导出:构造靠 `Client` 结构体字面量(clid.go:41-67),生命周期只有阻塞式 `Run(ctx)`(clid.go:121),服务表经 `Status().Services`(runtime.go:29-34);后端在状态快照中称「`Run(ctx)` 即 Start/Stop」 | runtime_test.go/clid_test.go 只测 Run+Map 组合 | 未实现 |
| E-4 | BACKEND-GAPS.md §E-4 / 决定 9 | 结构化事件 `Event{Kind,State,ServiceID,LocalAddr,ServiceIDs,Reason,TS}` + `Client.OnEvent`;`OnEvent==nil` 退回人读打印;回调同步执行、recover 包裹;事件点 state/services/mapping/direct/error | pkg/imtreeclient/events.go:1-96;挂点 clid.go:63-67、runtime.go:374-392 | events_test.go `TestEventStateSequence`/`_ServicesPayload`/`_CallbackPanicIgnored`/`_NilCallbackKeepsStdout`/`_MappingRealPort`/`_PersistFailureIsError` | 已覆盖 |
| E-5 | BACKEND-GAPS.md §E-5 / 决定 4 | 首次生成 `eng-<hex16>` 并存入 StateStore,不再默认 `"clid"`;文档写明「同 device_id 重复 AUTH=顶号」 | pkg/imtreeclient/session.go:202-240(deviceID/newDeviceID,三级回退:显式→Store→生成);clid.go:55 | state_test.go `TestDeviceIDFallback`(形状正则 `^eng-[0-9a-f]{16}$`);e2e restart_engine.py:75,83(跨进程稳定) | 已覆盖 |
| E-6 | BACKEND-GAPS.md §E-6 | gomobile 友好导出面(基本类型/[]byte/error/接口回调,列表走 JSON),先做 gomobile bind spike | 不做:改路线为守护模式(Android 前台服务跑 imtree-cli + E-7 控制面);`GOOS=android GOARCH=arm64` 交叉编译进 release 矩阵 | 无 gomobile 测试;发布矩阵见 scripts/release.sh:15 | 有意不做 |
| E-7 | BACKEND-GAPS.md §E-7 / 决定 10 | `imtree-cli daemon` 常驻,本机控制面 JSON 行协议(status/services/map/unmap/stop);unix socket 缺省 `$XDG_RUNTIME_DIR/imtree-engine.sock` 0600;`tcp:` 只许回环 | pkg/imtreeclient/daemon.go:1-130+、daemon_unix.go、daemon_windows.go、pipe_windows.go;CLI 入口 cmd/imtree-cli | daemon_test.go 7 例(`TestDaemonStatus`/`_MapUnmap`/`_UnknownCmd`/`_Stop`/`_BadInput`/`_TCPMode`/`_MapFixedPort`);e2e daemon_smoke.py 12 项真连 | 已覆盖 |
| E-8 | BACKEND-GAPS.md §E-8 | 增加 `CAPEM []byte` 与 `RootSPKIPin` 并存,CAPEM 优先于文件路径;非法 PEM 不回退 | pkg/imtreeclient/clid.go:43-50;session.go:42-56(`loadCAPEM` 字节优先) | state_test.go `TestCAPEMBytesPreferred`(含「无 CAPEM 且文件缺失必须报错」「非法 PEM 不回落」) | 已覆盖 |

## 五、BACKEND-GAPS 决定 11 / 12 / 13(后端裁决落地)

> 决定 12 #4(module 路径改名)与上表 `E-1-module` 是同一件事,不重复计行;决定 12 #8 类同 G-11、
> 决定 11 #1 与 G-14 的差别在于「授权逻辑归属 api 层、store 不掺策略」这条架构约束,故单独记。

| 需求ID | 来源(文件:小节) | 期望行为 | 实现位置(文件:行) | 自动化证据 | 状态 |
|---|---|---|---|---|---|
| D11-1 | BACKEND-GAPS.md 决定 11 #1 | 撤回授权判定在 api 层;store 只提供 `MessageMeta`/`UserRole` 只读查询、不掺策略;目标不存在 → 404 `ERR_MSG_NOT_FOUND` | internal/api/handlers.go:208-260;internal/api/doc.go:83;internal/adapters/store_adapter.go:121 | api/revoke_authz_test.go `TestRevokeAuthz`/`TestRevokeMissingTarget` | 已覆盖 |
| D11-2 | BACKEND-GAPS.md 决定 11 #2 | 服务绑群全链路:节点 `node_service_binds`/`IMTREE_SVC_BINDS` → SVC_REG → `services.bind_conv` 落库(绑定会话不存在写 NULL、注册照常成功)→ `canConnect` 增「绑定会话成员」放行(SVC_LIST/STREAM_OPEN//proxy 同口径,成员现查、退群立即失效) | internal/noded/core_auth.go:55-104;internal/config/load.go:159;internal/store/services_reg.go;internal/api/stream.go:163-190;adminapi/services_list.go:139-160 | noded/svc_bind_conv_test.go;config/node_service_binds_test.go(含省略字段);store/services_reg_bind_test.go 3 例;api/svc_bind_conv_test.go;services_list_test.go `TestServicesListConvShare` | 已覆盖 |
| D11-3 | BACKEND-GAPS.md 决定 11 #3 | Windows 控制面改命名管道 `\\.\pipe\imtree-engine-<用户名>`,ACL 只给当前用户 + SYSTEM/Administrators,拿不到 SID 则 fail-closed;`tcp:` 回环仅调试 | pkg/imtreeclient/pipe_windows.go、daemon_windows.go | 无:daemon_test 在 Windows 平台跳过,未上真机(文档自认) | 仅实现未测 |
| D12-1 | BACKEND-GAPS.md 决定 12 #1 | `deliver()` 复制帧头并把 RID 置 0;发送方仍收到带原 rid 的 `MSG_ACK` | internal/api/handlers.go:610-640 | api/deliver_rid_test.go `TestDeliveredFrameRIDIsZero` | 已覆盖 |
| D12-2 | BACKEND-GAPS.md 决定 12 #2 | `Map(serviceID, port)`:0=自动、1-65535 固定;同服务换端口明确报错「先 Unmap 再 Map」;端口被占报监听错误且不留半个映射;daemon `map` 支持可选 `port` | pkg/imtreeclient/runtime.go:186-205;daemon map 分支 | runtime_test.go `TestRuntimeMapFixedPort`/`_MapPortBusy`/`_MapInvalidPort`;e2e daemon_smoke.py:116-126 | 已覆盖 |
| D12-3 | BACKEND-GAPS.md 决定 12 #3 | `users.name` 注释改「唯一(ux_users_name),重名 409、存量重名拒绝启动」 | db/schema.sql:56 | ops/run.py:767(迁移后索引断言,含 ux_users_name) | 已覆盖 |
| D12-5a | BACKEND-GAPS.md 决定 12 #5a | `--parent-pid`:unix/Android 每 1s 探测,父进程消失即优雅退出;Windows 显式不支持,装配期报错(不静默失效) | pkg/imtreeclient/daemon.go:121-130;daemon_proc_unix.go;daemon_proc_windows.go | daemon_parent_test.go `TestDaemonExitsWhenParentDies`/`TestParentAliveBasics` | 已覆盖 |
| D12-5b | BACKEND-GAPS.md 决定 12 #5b | release 矩阵增 `android/arm64`(16 件),SHA256SUMS 一同产出 | scripts/release.sh:15 `CLI_EXTRA_TARGETS="android/arm64"` | 无自动化断言(构建脚本条目) | 仅实现未测 |
| D12-6 | BACKEND-GAPS.md 决定 12 #6 | 安卓回环可见性落档:映射绑 `127.0.0.1`,安卓无按 App 隔离回环,同机任何 App 可连;对策=随机端口/用完 Unmap/界面提示 | docs/DESIGN.md「监听绑定」、docs/RUNBOOK.md | 文档条目 | 已覆盖 |
| D13-1 | BACKEND-GAPS.md 决定 13 #1 | BUG-EDIT-AUTHZ:作者比对通过后置 `author=true`,不得「落库却回 ERR_SCOPE_DENIED 且不重投」;store 层三条正反例 | internal/store(EditMessage) | store/edit_authz_test.go `TestEditMessageAuthorSucceeds`/`_NonAuthorRejectedAndUnchanged`/`_MissingTarget` | 已覆盖 |
| D13-2 | BACKEND-GAPS.md 决定 13 #2 | `conversations.rev` + `messages.rev/updated_at`;编辑/撤回同事务 bump;`GET /v1/convs/{id}/changes?since_rev&limit` 返回 rev>N(含墓碑);列表项带 rev;撤回时间落 `updated_at` | internal/store/changes.go;adminapi/controlplane.go:177-265(convChanges) | store/changes_test.go 8 例;adminapi/conv_changes_test.go `TestConvChangesSync`/`TestConvChangesAuthz`;e2e batch3.py:83-90 | 已覆盖 |
| D13-3 | BACKEND-GAPS.md 决定 13 #3 | `GET /v1/me` 增 `storage{used_bytes,quota_bytes,max_file_bytes,hard_cap_bytes}`,口径同 initiate 预检(含 uploading、不含已删) | internal/adminapi/controlplane.go:430-478 | e2e contract_controlplane.py:184-194(含 uploading 计入 used_bytes) | 已覆盖 |
| D13-4 | BACKEND-GAPS.md 决定 13 #4 | `GET /files`(仅本人、uploading 不入列、keyset 游标)与 `DELETE /files/{id}`(被消息引用也照删,行留墓碑,读已删 → 410 `ERR_FILE_DELETED`) | internal/files/handlers.go:213(ServeHTTP 路由)、:996(deleteFile) | files/list_delete_test.go(IDOR/墓碑/重复删/410);e2e batch3.py:112-124 | 已覆盖 |
| D13-5 | BACKEND-GAPS.md 决定 13 #5 | `GET /v1/convs` 列表项增 `my_role`(owner\|admin\|member) | internal/adminapi/controlplane.go:117,171 | adminapi/conv_changes_test.go `TestConvsMyRole`;e2e batch3.py:41-45 | 已覆盖 |
| D13-6 | BACKEND-GAPS.md 决定 13 #6 | 按 ADMIN-DESIGN 交付管理端能力(只读三表+详情、停用/恢复/改角色/重置口令/踢线,停用四处生效) | 见本文件第一/二节各行 | e2e admin_plane.py 全脚本(29 项) | 已覆盖 |
| D13-7 | BACKEND-GAPS.md 决定 13 #7 | `AUTH.client_caps.device_name`(兼容 `ua`)→ `devices.ua`;未给则空,不回退 HTTP User-Agent | internal/adapters/auth_adapter.go:207-220;引擎上报 pkg/imtreeclient/ops.go:132、clid.go:161-165 | e2e batch3.py:126-136(`Web · Chrome · Windows`) | 已覆盖 |
| D13-8 | BACKEND-GAPS.md 决定 13 #8 | `AUTH_OK.heartbeat_interval` 下发真实生效间隔(默认 15),不再硬编码 25 | internal/api/server.go:346-356;文档口径 PROTOCOL.md:109 | e2e contract_controlplane.py:176 | 已覆盖 |
| D13-8-comment | BACKEND-GAPS.md 决定 13 #8 / G-11(文档一致性) | 代码注释与文档不得再写「示意 25」 | internal/frame/types.go:81 注释仍为 `PING 间隔秒(示意 25)`(行为已是真实值) | 无 | 未实现 |
| D13-9 | BACKEND-GAPS.md 决定 13 #9 | 线协议 `sender_id` 恒为 principal(`user:<id>`),库内/HTTP 为裸 id;写入 PROTOCOL §2.3 作为已知契约 | docs/PROTOCOL.md §2.3;internal/api/server.go:320(actor=user:<uid>);crosscut.go:75-90(NormalizeActor) | api/ratelimit_test.go `TestLoginAuditActorSchema`;api/shares_acl_test.go(actor=user:alice) | 已覆盖 |
| D13-10 | BACKEND-GAPS.md 决定 13 #10 (a)(b)(c) | 新包 `internal/tlsx`:`Reloader` 按 size+mtime 指纹热加载、失败保留旧证书、原子替换;`tls.cert_file`/`key_file` 成对校验;只作用于浏览器 HTTPS 口 | internal/tlsx/cert.go:70-124 | tlsx/cert_test.go `TestNewReloader_FailFast`/`TestReloader_HotReload`/`TestReloader_ConcurrentHandshakeAndSwap` | 已覆盖 |
| D13-10-fg | BACKEND-GAPS.md 决定 13 #10 (f)(g) | (f) 静态托管 `web_root` 同源入口;(g) `GET /v1/ca` 返回根证书 PEM + `/healthz` 附 `ca_spki_sha256` | 未做(文档明确标注) | 无 | 未实现 |
| D13-11 | BACKEND-GAPS.md 决定 13 #11 | `POST /v1/token/refresh`:refresh 换新对,**只轮换凭证不登记设备**(不触发同 device_id 顶号踢掉在线 WS);旧 refresh 重放按 TV-07 吊销全部 | internal/adminapi/token_refresh.go;路由 routes.go:55-60(免登录入口) | token_refresh_test.go 5 例(`TestTokenRefreshOKDoesNotSupersede`/`TestTokenRefreshReuseRevokesAll` 等);e2e contract_controlplane.py:200-205 | 已覆盖 |

## 汇总

- **总条数**:81 行(ADMIN-DESIGN 能力矩阵与约定 23 + 「明确不做」6 + G-1..G-20 共 20 + E-1..E-8 共 10 + 决定 11/12/13 共 22)
- **已覆盖**:61(75%)
- **仅实现未测**:5 —— `A4-updated`(`updated_ts` 用 created_at)、`SAFE-NOBATCH`/`SAFE-RESCUE`(以路由表缺省为证,无测试)、`D11-3`(Windows 命名管道未上真机)、`D12-5b`(release 矩阵无 CI 断言)
- **未实现**:6 —— `A1-meta`(`meta.total`)、`C1-rename`(冻结期间 HTTP 改名未拦)、`E-3-api`(`New/Login/Start/Stop/Services` 签名)、`AUDIT-FILTER`(批 D 可选)、`D13-8-comment`(注释仍写 25)、`D13-10-fg`(静态托管 / `GET /v1/ca`)
- **有意不做**:9 —— `G-9`(Web 不承载七层代理)、`E-1-module`(module 改名)、`E-6`(gomobile)+ ADMIN-DESIGN「不做」清单 6 条(删号、管理员解散群、代发/代传、代登录、全站搜索、群/文件/服务超级管理)

各节分布:

| 节 | 行数 | 已覆盖 | 仅实现未测 | 未实现 | 有意不做 |
|---|---|---|---|---|---|
| 一、ADMIN-DESIGN 能力矩阵 A1-C2 + 约定/审计/边界 | 23 | 17 | 3 | 3 | 0 |
| 二、ADMIN-DESIGN 明确不做 | 6 | 0 | 0 | 0 | 6 |
| 三、BACKEND-GAPS G-1..G-20 | 20 | 19 | 0 | 0 | 1 |
| 四、BACKEND-GAPS E-1..E-8 | 10 | 7 | 0 | 1 | 2 |
| 五、决定 11/12/13 | 22 | 18 | 2 | 2 | 0 |
| **合计** | **81** | **61** | **5** | **6** | **9** |

### Top3 缺口(按风险排序)

1. **`C1-rename`:冻结期间仍能通过 HTTP 改群名**。`internal/adminapi/controlplane.go:368-419` 的 `renameConv` 只判「群成员角色 + 会话类型」,不查 `conversations.frozen`;帧面发送(`handlers.go:68-80`)与加人踢人(`:542-550`)都已上闸,唯独这条 HTTP 写路径漏判。ADMIN-DESIGN §3 明写「拒改名(HTTP 改名同判)」,属**契约与实现直接冲突**,冻结这一治理动作被绕开。
2. **`E-3-api`:引擎生命周期未按承诺的签名导出**。文档(§E-3 + 决定 4)承诺 `New/Login/Start/Stop/Services()`,实际只有 `Client` 结构体字面量 + 阻塞 `Run(ctx)` + `Status().Services`。桌面壳/Android 宿主照文档写码会编译不过;后端状态快照用「`Run` 即 Start/Stop」自查豁免,但**契约文档没同步**,前端仍按旧签名排期。要么补包装方法,要么改 §E-3。
3. **`A1-meta`:`meta.total` 缺失**。ADMIN-DESIGN §3 A1 的响应示例是 `{admin_count,total}`,实现只有 `admin_count`;管理页无法显示总人数/总页数。同批轻缺口:`A4-updated`(created_at 冒充活跃度,文档未定义语义故记「仅实现未测」)与 `AUDIT-FILTER`(文档自标批 D 可选)。

### 复核方式

- 每条「已覆盖」都指向具体 `_test.go` 用例名或 `scripts/e2e/*.py` 的 check 行号,可直接 `go test ./internal/adminapi -run <名字>` 或跑脚本复核;
- 文档类条目(G-10/11/12/13/19、D12-6)以文件与行号为准,不挂测试;
- 「有意不做」均以「路由表/包内无对应端点」为实证,不是猜测。

---


## 修订记录(2026-10-29,主会话核销)

| 行 ID | 原状态 | 现状态 | 说明 |
|---|---|---|---|
| ERR-37(405 码) | 未实现 | **已覆盖** | 代码统一 `ERR_METHOD_NOT_ALLOWED`,API/ERRORS 文档已同步;`TestTokenRefresh*`/e2e 覆盖 |
| ERR-17(`ERR_SEQ_GAP`) | 未实现 | **有意不做** | 明确定为客户端本地策略(服务端无"两次补拉"概念),ERRORS.md 已注明 |
| A-05(管理员删历史) | 未实现 | **有意不做** | 管理员"删除"= 撤回(墓碑,行与 seq 保留);DESIGN §8 已改为该口径(物理删会毁补拉/审计) |
| A-09(typing/presence) | 未实现 | **有意不做** | 文档标二期,非 v1 |
| A1-meta(`meta.total`) | 未实现 | **已覆盖** | `CountAdminUsers` + `meta.total` 已实现 |
| C1-rename(冻结改名) | 未实现 | **已覆盖** | `renameConv` 已加冻结闸,回 `ERR_CONV_FROZEN`;`conv_gov_test` 覆盖 |
| D13-8-comment(示意 25) | 未实现 | **已覆盖** | 注释已改为"实际值由服务端按配置下发,默认 15" |
| AUDIT-FILTER(审计过滤) | 未实现 | **有意不做** | 文档标"非 v1 必须"(批 D 可选) |
| E-3-api(引擎签名) | 未实现 | **有意不做** | 定档为 `Client` + `Run(ctx)` 形态,BACKEND-GAPS 决定 2 已同步 |

**修订后统计**:250 行中 `已覆盖` 增加 5 行(→208),`有意不做` 增加 4 行(→21),`未实现` 减少 9 行(→2:仅剩 (`GET /v1/ca`、静态托管) 与 Windows 真机验证)。

| B-01 | PROTOCOL §2.3 | 心跳 PING/PONG 双向强制:节点与引擎都必须应答,否则 3×interval 被判失联 | internal/noded/core_bridge.go(TypePing→PONG)、pkg/imtreeclient/runtime.go(同) | TestNodeAnswersPingWithPong / TestClientAnswersPingWithPong |
| B-02 | PROTOCOL §2.3 / PARAMS | 会话拆除的服务清理按**提供方句柄**而非 nodeID 全删;离线位只在无存活提供方时置 down | internal/services/registry.go(UnregisterProvider/HasAlive)、internal/api/stream.go、internal/api/shares.go | TestUnregisterProviderKeepsNewSessionEntries |
| B-03 | TASKS schema 评审 | services/shares.bind_conv 外键 CASCADE→SET NULL(删会话不删服务行) | db/schema.sql、internal/store/bindconv_migrate.go | TestMigrateBindConvSetNull |
| B-04 | RUNBOOK 节点部署 | imtree-node 支持 JSON 配置文件(flag > env > 文件) | cmd/imtree-node/main.go | 手工:`-config` 起节点并连上云端 |

| R-01 | 三层模型 P0-1 | 目录可见性认 grants(user:/conv:),回填 visible_reason/via;public 仅限从未挂载 | internal/store/shares.go | TestSharesVisibleViaGrant / TestSharesVisibleViaConvGrantAndLeave / e2e resource_lifecycle |
| R-02 | 三层模型 P0-2 | 解散同事务撤销 conv: 授权(留原因)+ 解绑目录 + 审计汇总 | internal/store/conv_gov.go、internal/adminapi/conv_gov_api.go | TestDissolveRevokesConvGrantsAndUnbinds |
| R-03 | 三层模型 P1-3 | GET /v1/convs/{id}/resources(bind ∪ conv: 授权) | internal/store/conv_resources.go、internal/adminapi/shares_bind.go | e2e resource_lifecycle |
| R-04 | 三层模型 P1-4 | POST/DELETE /v1/shares/{id}/bind(属主/admin、成员、未解散、幂等、审计) | internal/store/conv_resources.go、internal/adminapi/shares_bind.go | e2e resource_lifecycle |
| R-05 | 三层模型 §5 | grants.kind(token|acl)+ revoked_reason;acl 行 exp=0 不过期 | internal/store/grants.go、internal/store/grants_migrate.go | TestCheckGrantACLNeverExpires |
