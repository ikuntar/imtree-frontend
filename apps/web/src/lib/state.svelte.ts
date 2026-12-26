/**
 * state.svelte.ts:界面状态门面(组件只跟这里打交道)。
 *
 * 领域状态与方法已按业务拆到 stores/:admin(管理台)、files(云盘/附件)、
 * services(服务控制面)、chat(会话/消息)。本文件保留:模式装配(boot/login/
 * register)、连接状态与事件、登出清理顺序,以及**向后兼容门面**——
 * 所有 `app.xxx` 字段/方法与拆分前完全一致。
 *
 * 两种模式:
 *  - demo(默认,`?server=` 缺省):内置数据,用来设计与验收布局;发送是本地模拟。
 *  - real(`?server=https://host:port`):接 `@imtree/core` 的 ChatService,数据来自本地 IndexedDB 与真链。
 */

import { ChatService, IdbKv, WebSocketTransport } from "@imtree/core/browser";
import type { AdminMailPut, AdminUserRow, ServiceEvent } from "@imtree/core/browser";

import { demoConvs } from "./demo.ts";
import type { UiMessage } from "./demo.ts";
import { blobUrls } from "./blobs.ts";
import { endpoints, deviceId, deviceName, kvDbName, simpleHash, shellApp } from "./stores/errors.ts";
import { toUiConv, toUiMessage } from "./stores/mappers.ts";
import { AdminStore } from "./stores/admin.svelte.ts";
import { FilesStore } from "./stores/files.svelte.ts";
import { ServicesStore } from "./stores/services.svelte.ts";
import { ChatStore } from "./stores/chat.svelte.ts";
import { SessionStore } from "./stores/session.svelte.ts";

// 兼容既有 import(Login.svelte 等直接从 state 取环境工具)
export { deviceName, kvDbName, shellApp } from "./stores/errors.ts";
export type { ShellApi } from "./stores/errors.ts";

export type Screen = "chats" | "files" | "services" | "me" | "admin";
export type Connection = "online" | "connecting" | "offline" | "relogin";

export class AppState {
  /** 管理台领域 store(字段与方法都委托到这里,门面在类尾部)。 */
  readonly admin = new AdminStore(this);
  /** 会话生命周期 store(boot/login/连接状态/登出)。 */
  readonly session = new SessionStore(this);
  /** 云盘/附件领域 store。 */
  readonly files = new FilesStore(this);
  /** 服务控制面领域 store。 */
  readonly servicesStore = new ServicesStore(this);
  /** 聊天领域 store。 */
  readonly chat = new ChatStore(this);

  // ---- 会话生命周期门面 ----
  get demo() { return this.session.demo; }
  set demo(v) { this.session.demo = v; }
  get screen() { return this.session.screen; }
  set screen(v) { this.session.screen = v; }
  get connection() { return this.session.connection; }
  set connection(v) { this.session.connection = v; }
  get offlineAt() { return this.session.offlineAt; }
  set offlineAt(v) { this.session.offlineAt = v; }
  get meName() { return this.session.meName; }
  set meName(v) { this.session.meName = v; }
  get meEmail() { return this.session.meEmail; }
  set meEmail(v) { this.session.meEmail = v; }
  get storage() { return this.session.storage; }
  set storage(v) { this.session.storage = v; }
  get error() { return this.session.error; }
  set error(v) { this.session.error = v; }
  get svc() { return this.session.svc; }
  set svc(v) { this.session.svc = v; }
  get devLog() { return this.session.devLog; }
  set devLog(v) { this.session.devLog = v; }
  get dialog() { return this.session.dialog; }
  set dialog(v) { this.session.dialog = v; }
  get qrApproveId() { return this.session.qrApproveId; }
  set qrApproveId(v) { this.session.qrApproveId = v; }
  openConvById(convId: string) : void { return this.session.openConvById(convId); }
  handleQrLink(raw: string) : void { return this.session.handleQrLink(raw); }
  get notice() { return this.session.notice; }
  set notice(v) { this.session.notice = v; }
  get shellMode() { return this.session.shellMode; }
  set shellMode(v) { this.session.shellMode = v; }
  get role() { return this.session.role; }
  set role(v) { this.session.role = v; }
  get leaderBlocked() { return this.session.leaderBlocked; }
  set leaderBlocked(v) { this.session.leaderBlocked = v; }
  get offlineTick() { return this.session.offlineTick; }
  set offlineTick(v) { this.session.offlineTick = v; }
  get isAdmin() { return this.session.isAdmin; }
  get meId() { return this.session.meId; }
  get connectionShown() { return this.session.connectionShown; }
  get needLogin() { return this.session.needLogin; }
  boot(forceLeader = false) : Promise<void> { return this.session.boot(forceLeader); }
  enterDemo() : void { return this.session.enterDemo(); }
  leaveDemo() : void { return this.session.leaveDemo(); }
  claimLeadership(force = false) : Promise<boolean> { return this.session.claimLeadership(force); }
  forceTakeOver() : Promise<void> { return this.session.forceTakeOver(); }
  register(
    server: string,
    inviteCode: string,
    username: string,
    password: string,
    logicalServer?: string,
    email?: string,
    emailCode?: string,
  ) : Promise<void> { return this.session.register(server, inviteCode, username, password, logicalServer, email, emailCode); }
  login(server: string, username: string, password: string, logicalServer?: string) : Promise<void> { return this.session.login(server, username, password, logicalServer); }
  loginWithEmailCode(server: string, email: string, code: string, logicalServer?: string) : Promise<void> { return this.session.loginWithEmailCode(server, email, code, logicalServer); }
  completeQrLogin(
    server: string,
    res: { user_id: string; device_id: string; access_token: string; refresh_token: string; expires_at: string },
    logicalServer?: string,
  ) : Promise<void> { return this.session.completeQrLogin(server, res, logicalServer); }
  fetchAuthCapabilities(server: string) : Promise<{ email_code_enabled: boolean; email_login_enabled?: boolean }> { return this.session.fetchAuthCapabilities(server); }
  sendLoginEmailCode(server: string, email: string) : Promise<{ status: string; cooldown_secs: number }> { return this.session.sendLoginEmailCode(server, email); }
  sendRegisterEmailCode(server: string, email: string, inviteCode: string) : Promise<{ status: string; cooldown_secs: number }> { return this.session.sendRegisterEmailCode(server, email, inviteCode); }
  sendResetPasswordEmailCode(server: string, email: string) : Promise<{ status: string; cooldown_secs: number }> { return this.session.sendResetPasswordEmailCode(server, email); }
  resetPasswordByEmailCode(server: string, email: string, code: string, newPassword: string) : Promise<{ status: string }> { return this.session.resetPasswordByEmailCode(server, email, code, newPassword); }
  refreshStorage() : Promise<void> { return this.session.refreshStorage(); }
  logout() : Promise<void> { return this.session.logout(); }

  // ---- 聊天门面 ----
  get convs() { return this.chat.convs; }
  set convs(v) { this.chat.convs = v; }
  get activeId() { return this.chat.activeId; }
  set activeId(v) { this.chat.activeId = v; }
  get searchResults() { return this.chat.searchResults; }
  set searchResults(v) { this.chat.searchResults = v; }
  get searching() { return this.chat.searching; }
  set searching(v) { this.chat.searching = v; }
  get active() { return this.chat.active; }
  get groups() { return this.servicesStore.groups; }
  get unreadTotal() { return this.chat.unreadTotal; }
  get pending() { return this.chat.pending; }
  get pendingCount() { return this.chat.pendingCount; }
  get unreadDividerSeq() { return this.chat.unreadDividerSeq; }
  select(id: string) : void { return this.chat.select(id); }
  send(body: string, head?: Record<string, unknown>) : Promise<void> { return this.chat.send(body, head); }
  searchLocalMessages(query: string) { return this.chat.searchLocalMessages(query); }
  setMemberRole(userId: string, role: "admin" | "member") : Promise<void> { return this.chat.setMemberRole(userId, role); }
  transferOwnership(toUserId: string) : Promise<void> { return this.chat.transferOwnership(toUserId); }
  reloadActive() : Promise<void> { return this.chat.reloadActive(); }
  search(q: string) : Promise<void> { return this.chat.search(q); }
  startP2P(otherUserId: string) : Promise<void> { return this.chat.startP2P(otherUserId); }
  createGroup(name: string, members: string[]) : Promise<void> { return this.chat.createGroup(name, members); }
  renameGroup(name: string) : Promise<void> { return this.chat.renameGroup(name); }
  addMembers(members: string[]) : Promise<void> { return this.chat.addMembers(members); }
  kickMember(userId: string) : Promise<void> { return this.chat.kickMember(userId); }
  dissolveGroup() : Promise<void> { return this.chat.dissolveGroup(); }
  leaveGroup() : Promise<void> { return this.chat.leaveGroup(); }
  revokeMessage(m: UiMessage) : Promise<void> { return this.chat.revokeMessage(m); }
  retryFailed(m: UiMessage) : Promise<void> { return this.chat.retryFailed(m); }
  displayName(senderId: string) : string { return this.chat.displayName(senderId); }

  // ---- 服务控制面门面 ----
  get servicesTab() { return this.servicesStore.servicesTab; }
  set servicesTab(v) { this.servicesStore.servicesTab = v; }
  get activeMappings() { return this.servicesStore.activeMappings; }
  get engineBusyId() { return this.servicesStore.engineBusyId; }
  get shareTarget() { return this.servicesStore.shareTarget; }
  openShareDialog(target: Parameters<ServicesStore["openShareDialog"]>[0]) : void { return this.servicesStore.openShareDialog(target); }
  closeShareDialog() : void { return this.servicesStore.closeShareDialog(); }
  shareDirectoryToTarget(shareId: string, target: string, kind: "user" | "conv") : Promise<boolean> { return this.servicesStore.shareDirectoryToTarget(shareId, target, kind); }
  refreshEngineMappings() : Promise<void> { return this.servicesStore.refreshEngineMappings(); }
  ensureEngineRunning() : Promise<boolean> { return this.servicesStore.ensureEngineRunning(); }
  openOrConnectService(svc: { serviceId: string; proto: string; name?: string }) : Promise<string | null> { return this.servicesStore.openOrConnectService(svc); }
  stopServiceMapping(serviceId: string) : Promise<void> { return this.servicesStore.stopServiceMapping(serviceId); }
  get engineCloud() { return this.servicesStore.engineCloud; }
  set engineCloud(v) { this.servicesStore.engineCloud = v; }
  get services() { return this.servicesStore.services; }
  set services(v) { this.servicesStore.services = v; }
  get nodes() { return this.servicesStore.nodes; }
  set nodes(v) { this.servicesStore.nodes = v; }
  get nodesLoading() { return this.servicesStore.nodesLoading; }
  loadNodes() : Promise<void> { return this.servicesStore.loadNodes(); }
  revokeNode(id: string) : Promise<boolean> { return this.servicesStore.revokeNode(id); }
  get servicesLoading() { return this.servicesStore.servicesLoading; }
  set servicesLoading(v) { this.servicesStore.servicesLoading = v; }
  get grants() { return this.servicesStore.grants; }
  set grants(v) { this.servicesStore.grants = v; }
  get shares() { return this.servicesStore.shares; }
  set shares(v) { this.servicesStore.shares = v; }
  get convRes() { return this.servicesStore.convRes; }
  set convRes(v) { this.servicesStore.convRes = v; }
  get devices() { return this.servicesStore.devices; }
  set devices(v) { this.servicesStore.devices = v; }
  get pair() { return this.servicesStore.pair; }
  set pair(v) { this.servicesStore.pair = v; }
  get grantFor() { return this.servicesStore.grantFor; }
  set grantFor(v) { this.servicesStore.grantFor = v; }
  get tempFor() { return this.servicesStore.tempFor; }
  set tempFor(v) { this.servicesStore.tempFor = v; }
  get tempCreated() { return this.servicesStore.tempCreated; }
  set tempCreated(v) { this.servicesStore.tempCreated = v; }
  get tempShares() { return this.servicesStore.tempShares; }
  set tempShares(v) { this.servicesStore.tempShares = v; }
  openTempShare(serviceId: string, name: string) : void { return this.servicesStore.openTempShare(serviceId, name); }
  createTempShare(ttlSeconds: number) : Promise<void> { return this.servicesStore.createTempShare(ttlSeconds); }
  loadTempShares() : Promise<void> { return this.servicesStore.loadTempShares(); }
  revokeTempShare(id: string) : Promise<void> { return this.servicesStore.revokeTempShare(id); }
  clearTempShare() : void { return this.servicesStore.clearTempShare(); }
  canTempForward(serviceId: string) : boolean { return this.servicesStore.canTempForward(serviceId); }
  loadServices() : Promise<void> { return this.servicesStore.loadServices(); }
  issueCode(ttlSeconds: number) : Promise<void> { return this.servicesStore.issueCode(ttlSeconds); }
  clearPairCode() : void { return this.servicesStore.clearPairCode(); }
  loadGrants() : Promise<void> { return this.servicesStore.loadGrants(); }
  loadServiceData() : Promise<void> { return this.servicesStore.loadServiceData(); }
  shareService(target: string, kind: "user" | "conv", perm?: "svc:connect" | "svc:forward", serviceId?: string) : Promise<boolean> { return this.servicesStore.shareService(target, kind, perm, serviceId); }
  revokeGrant(id: string) : Promise<void> { return this.servicesStore.revokeGrant(id); }
  loadAccount() : Promise<void> { return this.servicesStore.loadAccount(); }
  revokeDevice(id: string) : Promise<void> { return this.servicesStore.revokeDevice(id); }
  changePassword(oldPwd: string, newPwd: string) : Promise<boolean> { return this.servicesStore.changePassword(oldPwd, newPwd); }
  sendAccountEmailCode(purpose: "change_password" | "change_email_old" | "change_email_new" | "bind_email", newEmail?: string) : Promise<number | null> { return this.servicesStore.sendAccountEmailCode(purpose, newEmail); }
  changePasswordByEmailCode(emailCode: string, newPwd: string) : Promise<boolean> { return this.servicesStore.changePasswordByEmailCode(emailCode, newPwd); }
  changeEmail(body: { new_email: string; new_email_code: string; password?: string; old_email_code?: string }) : Promise<{ ok: boolean; status?: "bound" | "changed"; revokedOthers?: boolean }> { return this.servicesStore.changeEmail(body); }
  loadConvResources(convId: string) : Promise<void> { return this.servicesStore.loadConvResources(convId); }
  bindShareToConv(shareId: string, convId: string) : Promise<void> { return this.servicesStore.bindShareToConv(shareId, convId); }
  unbindShare(shareId: string) : Promise<void> { return this.servicesStore.unbindShare(shareId); }

  // ---- 云盘/附件门面 ----
  get filesTab() { return this.files.filesTab; }
  set filesTab(v) { this.files.filesTab = v; }
  get uploading() { return this.files.uploading; }
  set uploading(v) { this.files.uploading = v; }
  get cloud() { return this.files.cloud; }
  set cloud(v) { this.files.cloud = v; }
  get cloudLoading() { return this.files.cloudLoading; }
  set cloudLoading(v) { this.files.cloudLoading = v; }
  get cloudHasMore() { return this.files.cloudHasMore; }
  get deletedFiles() { return this.files.deletedFiles; }
  set deletedFiles(v) { this.files.deletedFiles = v; }
  get download() { return this.files.download; }
  set download(v) { this.files.download = v; }
  attachFile(file: File, head?: Record<string, unknown>) : Promise<void> { return this.files.attachFile(file, head); }
  attachFiles(files: File[], head?: Record<string, unknown>) : Promise<void> { return this.files.attachFiles(files, head); }
  cancelUpload() : void { return this.files.cancelUpload(); }
  loadFiles(reset = true) : Promise<void> { return this.files.loadFiles(reset); }
  loadMoreFiles() : Promise<void> { return this.files.loadMoreFiles(); }
  uploadToCloud(file: File) : Promise<void> { return this.files.uploadToCloud(file); }
  pinCloudFile(fileId: string, pinned = true) : Promise<void> { return this.files.pinCloudFile(fileId, pinned); }
  sendCloudFile(convId: string, file: Parameters<FilesStore["sendCloudFile"]>[1]) : Promise<boolean> { return this.files.sendCloudFile(convId, file); }
  removeFile(fileId: string) : Promise<void> { return this.files.removeFile(fileId); }
  saveAttachment(fileId: string, name: string, expectedSha256?: string) : Promise<void> { return this.files.saveAttachment(fileId, name, expectedSha256); }

  // ---- 管理台门面(向后兼容:组件继续用 app.adminUsers / app.loadAdminUsers()) ----
  get adminTab() { return this.admin.adminTab; }
  set adminTab(v) { this.admin.adminTab = v; }
  get adminOverview() { return this.admin.adminOverview; }
  loadAdminOverview() : Promise<void> { return this.admin.loadAdminOverview(); }
  setAdminUserQuota(id: string, quotaBytes: number | null) : Promise<boolean> { return this.admin.setAdminUserQuota(id, quotaBytes); }
  get adminUsers() { return this.admin.adminUsers; }
  set adminUsers(v) { this.admin.adminUsers = v; }
  get adminAdminCount() { return this.admin.adminAdminCount; }
  set adminAdminCount(v) { this.admin.adminAdminCount = v; }
  get adminQuery() { return this.admin.adminQuery; }
  set adminQuery(v) { this.admin.adminQuery = v; }
  get adminInvites() { return this.admin.adminInvites; }
  set adminInvites(v) { this.admin.adminInvites = v; }
  get adminConvs() { return this.admin.adminConvs; }
  set adminConvs(v) { this.admin.adminConvs = v; }
  get adminUserDetail() { return this.admin.adminUserDetail; }
  set adminUserDetail(v) { this.admin.adminUserDetail = v; }
  get adminConvType() { return this.admin.adminConvType; }
  set adminConvType(v) { this.admin.adminConvType = v; }
  get adminConvCursor() { return this.admin.adminConvCursor; }
  set adminConvCursor(v) { this.admin.adminConvCursor = v; }
  get adminConvHasMore() { return this.admin.adminConvHasMore; }
  set adminConvHasMore(v) { this.admin.adminConvHasMore = v; }
  get adminAudit() { return this.admin.adminAudit; }
  set adminAudit(v) { this.admin.adminAudit = v; }
  get adminAuditDays() { return this.admin.adminAuditDays; }
  set adminAuditDays(v) { this.admin.adminAuditDays = v; }
  get adminAuditAction() { return this.admin.adminAuditAction; }
  set adminAuditAction(v) { this.admin.adminAuditAction = v; }
  get inviteCode() { return this.admin.inviteCode; }
  set inviteCode(v) { this.admin.inviteCode = v; }
  get resetPwd() { return this.admin.resetPwd; }
  set resetPwd(v) { this.admin.resetPwd = v; }
  loadRole() : Promise<void> { return this.admin.loadRole(); }
  loadAdminUsers() : Promise<void> { return this.admin.loadAdminUsers(); }
  adminCreateUser(name: string, password: string, role: "admin" | "member", email?: string) : Promise<boolean> { return this.admin.adminCreateUser(name, password, role, email); }
  adminToggleDisabled(u: AdminUserRow) : Promise<void> { return this.admin.adminToggleDisabled(u); }
  adminResetUserPassword(u: AdminUserRow) : Promise<void> { return this.admin.adminResetUserPassword(u); }
  clearResetPassword() : void { return this.admin.clearResetPassword(); }
  adminToggleRole(u: AdminUserRow) : Promise<void> { return this.admin.adminToggleRole(u); }
  adminKickUser(u: AdminUserRow) : Promise<void> { return this.admin.adminKickUser(u); }
  loadInvites() : Promise<void> { return this.admin.loadInvites(); }
  createInvite(note: string) : Promise<void> { return this.admin.createInvite(note); }
  clearInviteCode() : void { return this.admin.clearInviteCode(); }
  revokeInvite(id: string) : Promise<void> { return this.admin.revokeInvite(id); }
  loadAdminUserDetail(id: string) : Promise<void> { return this.admin.loadAdminUserDetail(id); }
  clearAdminUserDetail() : void { return this.admin.clearAdminUserDetail(); }
  loadAdminConvs(reset = true) : Promise<void> { return this.admin.loadAdminConvs(reset); }
  loadMoreAdminConvs() : Promise<void> { return this.admin.loadMoreAdminConvs(); }
  freezeConv(convId: string, freeze: boolean) : Promise<void> { return this.admin.freezeConv(convId, freeze); }
  get adminMail() { return this.admin.adminMail; }
  set adminMail(v) { this.admin.adminMail = v; }
  get adminMailTest() { return this.admin.adminMailTest; }
  set adminMailTest(v) { this.admin.adminMailTest = v; }
  get adminMailBusy() { return this.admin.adminMailBusy; }
  get adminNodes() { return this.admin.adminNodes; }
  set adminNodes(v) { this.admin.adminNodes = v; }
  loadAdminNodes() : Promise<void> { return this.admin.loadAdminNodes(); }
  adminRevokeNode(id: string) : Promise<void> { return this.admin.adminRevokeNode(id); }
  loadAdminMail() : Promise<void> { return this.admin.loadAdminMail(); }
  saveAdminMail(body: AdminMailPut) : Promise<boolean> { return this.admin.saveAdminMail(body); }
  resetAdminMail() : Promise<boolean> { return this.admin.resetAdminMail(); }
  testAdminMail(to: string) : Promise<void> { return this.admin.testAdminMail(to); }
  loadAudit() : Promise<void> { return this.admin.loadAudit(); }
}

export const app = new AppState();

// 开发期把实例挂到 window,便于在浏览器里查内部状态(不进生产构建)
if (import.meta.env?.DEV) {
  const g = globalThis as unknown as { __app: AppState; __events?: Array<{ t: number; brief: string }> };
  g.__app = app;
  g.__events = [];
  app.devLog = (brief) => g.__events!.push({ t: Math.round(performance.now()), brief });
}
