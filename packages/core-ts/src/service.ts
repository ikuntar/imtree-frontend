/**
 * service.ts:ChatService 门面(M1-⑥⑦)——界面只跟它打交道,不碰帧/rid/seq。
 *
 * 它把这几件东西装成一个状态机:
 *   ImtreeClient(帧面:AUTH/心跳/补拉/outbox/重连)
 * + ImtreeHttp(HTTP 面:/v1 自助面)
 * + PersistentStore(写穿持久)+ KvCredentials(凭证)
 * + ConvDirectory(会话列表/用户名目录)
 * + 续期策略(S3 实测结论:提前重连 + refresh 轮换;HTTP 401 兜底同一路径)
 *
 * 对界面只暴露「状态 + 命令」:
 *   订阅 subscribe(fn) / 状态 state / 会话 listConvs() / 消息 messages(conv)
 *   命令 login / openConv / sendText / markRead / revoke / createP2P / createGroup / renameGroup
 */

import { ImtreeClient, NoCredentialsError, RefreshReplayedError } from "./client.ts";
import type { AuthOk, ClientEvent, ClientState, SendResult } from "./client.ts";
import { HttpError, ImtreeHttp, secToMs, toEpochMs } from "./http.ts";
import { FileUploader } from "./files.ts";
import type { UploadProgress, UploadResult, UploadSource } from "./files.ts";
import type {
  AdminMailConfig,
  AdminMailPut,
  AdminMailTestResult,
  ConvFilesParams,
  FetchLike,
  GrantRow,
  NodeCertResponse,
  NodeEnrollRequest,
  NodeRenewRequest,
  NodeRevokeResponse,
  NodeRow,
} from "./http.ts";
import { ConvDirectory } from "./convs.ts";
import type { ConvListItem } from "./convs.ts";
import { PersistentStore } from "./store-persist.ts";
import { KvCredentials } from "./credentials.ts";
import { OutboxPersistence } from "./outbox-persist.ts";
import type { ConvMeta, StoredMessage } from "./store.ts";
import type { KvBackend } from "./kv.ts";
import type { Transport } from "./transport.ts";
import { bareUserId } from "./user.ts";

/** changes 的一行 → 本地消息行(kind=revoke 就是墓碑;created_at 是毫秒)。消息不可编辑,changes 只同步撤回。 */
function toStoredFromChange(convId: string, row: Record<string, unknown>): StoredMessage {
  const kind = String(row.kind ?? "text");
  const tombstone = kind === "revoke";
  return {
    conv_id: convId,
    seq: Number(row.seq),
    sender_id: row.sender_id === undefined ? undefined : String(row.sender_id),
    kind: tombstone ? "revoke" : kind,
    body: tombstone ? undefined : row.body === undefined ? undefined : String(row.body),
    msg_ts: typeof row.created_at === "number" ? row.created_at : undefined,
    tombstone: tombstone || undefined,
  };
}

export interface ChatServiceOptions {
  /** 造传输(每次重连都调用一次)。 */
  transport: () => Promise<Transport>;
  /** HTTP 基址,如 `https://127.0.0.1:8443`。 */
  httpBaseUrl: string;
  /** 逻辑服务器地址（桌面壳本地反代端口每次随机时，用于稳定判定 account_owner，避免重启清缓存）。 */
  logicalServer?: string;
  deviceId: string;
  /** 持久化后端(Web=IdbKv;Node/测试=MemoryKv)。 */
  kv: KvBackend;
  /** 可读设备名(AUTH 的 client_caps.device_name;后端 #7 落地后写进 devices.ua)。 */
  deviceName?: string;
  /** 提前多久续期(毫秒),默认 5 分钟。 */
  renewLeadMs?: number;
  /** 续期后等待重新上线的最长时间(毫秒),默认 20s。 */
  renewTimeoutMs?: number;
  pageSize?: number;
  fetchImpl?: FetchLike;
  /** 事件回调(等价于 subscribe,宿主可任选一种)。 */
  onEvent?: (ev: ServiceEvent) => void;
}

export type ServiceEvent =
  | { kind: "state"; state: ClientState }
  | { kind: "message"; convId: string; message: StoredMessage }
  | { kind: "convs"; items: ConvListItem[]; names: Record<string, string> }
  | { kind: "renewed"; expiresAt: string }
  | { kind: "error"; error: Error };

export interface StorageInfo {
  usedBytes: number;
  quotaBytes: number;
  maxFileBytes: number;
  hardCapBytes: number;
}

export interface SelfIdentity {
  userId: string;
  name: string;
  role: string;
  deviceId: string;
  email: string;
  storage?: StorageInfo;
}

export class ChatService {
  readonly client: ImtreeClient;
  readonly http: ImtreeHttp;
  convs: ConvDirectory;
  readonly store: PersistentStore;
  private opts: ChatServiceOptions;
  private creds: KvCredentials;
  private outboxPersistence: OutboxPersistence;
  private listeners = new Set<(ev: ServiceEvent) => void>();
  private renewTimer: ReturnType<typeof setTimeout> | null = null;
  private renewing: Promise<void> | null = null;
  private uploader: FileUploader | null = null;
  private onlineWaiters: Array<() => void> = [];
  private started = false;
  self: SelfIdentity | undefined;

  private constructor(opts: ChatServiceOptions, store: PersistentStore) {
    this.opts = opts;
    this.store = store;
    this.creds = new KvCredentials(opts.kv);
    this.outboxPersistence = new OutboxPersistence(opts.kv);

    this.client = new ImtreeClient({
      deviceId: opts.deviceId,
      deviceName: opts.deviceName,
      transport: opts.transport,
      store,
      credentials: this.creds,
      onEvent: (ev) => this.onClientEvent(ev),
    });
    this.http = new ImtreeHttp({
      baseUrl: opts.httpBaseUrl,
      accessToken: () => this.client.accessToken,
      onUnauthorized: () => this.renewByHttp(),
      fetchImpl: opts.fetchImpl,
    });
    this.convs = new ConvDirectory({ http: this.http, store, pageSize: opts.pageSize });
  }

  /** 打开服务:先载入本地库(离线也有内容),再把上次没发完的队列接回去。 */
  static async open(opts: ChatServiceOptions): Promise<ChatService> {
    const store = await PersistentStore.open(opts.kv);
    const svc = new ChatService(opts, store);
    svc.outboxPersistence.attach(svc.client.outbox);
    await svc.outboxPersistence.restore(svc.client.outbox);
    // 离线冷启动首屏会立刻发缩略图等 HTTP 请求：先把盘上 access 预载进内存，
    // 否则请求无 Bearer → 401 → renewByHttp 与 WS AUTH 同时抢同一枚一次性 refresh。
    await svc.client.preloadCredentials();
    return svc;
  }

  // ---------------------------------------------------------------- 状态订阅

  subscribe(fn: (ev: ServiceEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  get connectionState(): ClientState {
    return this.client.currentState;
  }

  get online(): boolean {
    return this.client.currentState === "online";
  }

  /** 待发送条数(界面"发送中"角标用)。 */
  get pendingSends(): number {
    return this.client.outbox.pending;
  }

  private emit(ev: ServiceEvent): void {
    for (const fn of this.listeners) {
      try {
        fn(ev);
      } catch {
        /* 宿主回调异常不影响服务 */
      }
    }
    try {
      this.opts.onEvent?.(ev);
    } catch {
      /* 同上 */
    }
  }

  private onClientEvent(ev: ClientEvent): void {
    if (ev.kind === "state") {
      this.emit({ kind: "state", state: ev.state! });
      if (ev.state === "online") {
        this.wakeOnlineWaiters();
        // 断线期间的撤回/改名/成员变动都要认领(消息不可编辑):
        // 先刷列表拿到最新 rev(否则本地 meta.rev 是旧的,changes 永远不会触发),再同步差异
        if (this.self) void this.refreshConvs().catch(() => {});
      }
      if (ev.state === "auth_failed" || ev.state === "closed") this.clearRenewTimer();
      return;
    }
    if (ev.kind === "message" && ev.convId && ev.message) {
      this.emit({ kind: "message", convId: ev.convId, message: ev.message });
      return;
    }
    if (ev.kind === "error" && ev.error) {
      this.emit({ kind: "error", error: ev.error });
    }
  }

  // ---------------------------------------------------------------- 登录 / 启动

  /**
   * 启动(带自动重连的主循环),首次鉴权按下述优先级:
   * 已存 refresh → 用它;否则用给定的用户名口令。
   */
  async start(auth: { username?: string; password?: string } = {}): Promise<void> {
    if (this.started) return;
    this.started = true;
    void this.client.start(auth).catch((e: unknown) => {
      this.emit({ kind: "error", error: e instanceof Error ? e : new Error(String(e)) });
    });
    await this.waitOnline();
    await this.bootstrap();
  }

  /**
   * 注册:用邀请码建号,然后**立刻用同一组用户名口令登录**(服务端注册只建号、不发凭证)。
   * 返回登录结果;失败时抛 HttpError(码见 API §1.1:邀请码无效/重名/限速)。
   */
  async register(
    inviteCode: string,
    username: string,
    password: string,
    opts?: { email?: string; emailCode?: string },
  ): Promise<AuthOk> {
    await this.http.redeemInvite(inviteCode, username.trim(), password, opts);
    return this.login(username.trim(), password);
  }

  /**
   * 界面登录成功后接管自动重连:已经在线时只挂重连循环(不重连、不重复 AUTH),
   * 掉线后由 start() 用盘上的 refresh 轮换续上。重复调用幂等。
   *
   * 刻意不放在 login() 里:现有单测/一次性脚本只登录、不想要后台定时器。
   */
  ensureReconnect(): void {
    if (this.started) return;
    this.started = true;
    void this.client.start().catch((e: unknown) => {
      this.emit({ kind: "error", error: e instanceof Error ? e : new Error(String(e)) });
    });
  }

  /** 只登录一次(不挂重连循环;测试/一次性脚本用)。 */
  async login(username: string, password: string): Promise<AuthOk> {
    await this.client.connect();
    const ok = await this.client.authPassword(username, password);
    await this.bootstrap();
    return ok;
  }

  /** 邮箱验证码只登录一次(不挂重连循环;验证码一次性,不缓存)。 */
  async loginWithEmailCode(email: string, code: string): Promise<AuthOk> {
    await this.client.connect();
    const ok = await this.client.authEmailCode(email, code);
    await this.bootstrap();
    return ok;
  }

  /** 已登录时拉齐身份 + 会话列表(幂等)。 */
  async bootstrap(): Promise<void> {
    const auth = this.client.auth;
    if (!auth) return;
    try {
      const me = await this.http.me();
      this.self = {
        userId: bareUserId(me.user_id),
        name: me.name,
        role: me.role,
        deviceId: me.device_id,
        email: me.email ?? "",
        storage: me.storage
          ? {
              usedBytes: Number(me.storage.used_bytes ?? 0),
              quotaBytes: Number(me.storage.quota_bytes ?? 0),
              maxFileBytes: Number(me.storage.max_file_bytes ?? 0),
              hardCapBytes: Number(me.storage.hard_cap_bytes ?? 0),
            }
          : undefined,
      };
      this.uploader = null; // 拿到最新 storage 限额后重建上传器
      // 同一后端/同一本地库上若换了账号(如未登出直接重登),清掉上一个人的会话/消息/待发缓存
      const ownerKey = `${(this.opts.logicalServer || this.opts.httpBaseUrl).replace(/\/+$/, "")}|${this.self.userId}`;
      const prev = await this.opts.kv.get("kv", "account_owner");
      if (typeof prev === "string" && prev !== "" && prev !== ownerKey) {
        await this.store.clearAll();
        await this.opts.kv.delete("kv", "outbox");
        for (const { key } of await this.opts.kv.entries("kv")) {
          if (key !== "credentials") {
            await this.opts.kv.delete("kv", key);
          }
        }
        this.convs = new ConvDirectory({ http: this.http, store: this.store, pageSize: this.opts.pageSize });
      }
      this.convs.selfId = this.self.userId;
      await this.opts.kv.put("kv", "account_owner", ownerKey);
      await this.opts.kv.put("kv", "self_profile", this.self);
    } catch (e) {
      this.emit({ kind: "error", error: e instanceof Error ? e : new Error(String(e)) });
    }
    this.scheduleRenewal(auth);
    await this.refreshConvs();
  }

  /**
   * 离线冷启动恢复:在 WS 建链前从本地 kv 恢复 self_profile、user_names 与本地会话/消息缓存。
   * 返回 true 表示本地已具备完整的缓存身份，可立即进入主界面。
   */
  async restoreOfflineCache(): Promise<boolean> {
    try {
      const savedSelf = (await this.opts.kv.get("kv", "self_profile")) as SelfIdentity | undefined;
      if (!savedSelf || !savedSelf.userId) return false;
      this.self = savedSelf;
      this.convs.selfId = savedSelf.userId;
      const savedNames = (await this.opts.kv.get("kv", "user_names")) as Record<string, string> | undefined;
      this.convs.hydrateNames(savedNames);
      const items = this.convs.list();
      this.emit({ kind: "convs", items, names: this.convs.exportNames() });
      return true;
    } catch {
      return false;
    }
  }

  // ---------------------------------------------------------------- 会话

  /** 重拉会话列表(打开列表/重连后调用;服务端不推会话事件)。 */
  async refreshConvs(): Promise<ConvListItem[]> {
    await this.convs.sync();
    await this.syncAllChanges();
    const names = await this.convs.resolveConvMembers();
    await this.opts.kv.put("kv", "user_names", names).catch(() => {});
    const items = this.convs.list();
    this.emit({ kind: "convs", items, names });
    return items;
  }

  listConvs(): ConvListItem[] {
    return this.convs.list();
  }

  /**
   * 变更同步(第三批 #2):把「离线期间的撤回/改名/成员变动」按 `rev` 精确补回来(消息不可编辑,2026-12-24 起只同步撤回)。
   *
   * 为什么要它:PULL 只按 seq 区间补新消息,而撤回是**原地改写旧 seq**、不产生新 seq ——
   * 离线期间别人撤回的那条,单纯 PULL 永远看不到。`GET /v1/convs/{id}/changes?since_rev=`
   * 按会话变更计数返回"变过的行",本地按 seq 覆盖即可(幂等)。
   * 首次见到某会话(没有本地游标)时直接把游标对齐到服务端 rev,不做历史回填。
   */
  async syncChanges(convId: string): Promise<number> {
    const meta = this.store.getMeta(convId);
    const state = this.store.getConv(convId);
    if (!meta) return 0;
    const target = meta.rev ?? 0;
    let cursor = state?.revCursor;
    if (cursor === undefined) {
      this.store.putConv({
        conv_id: convId,
        cursor: state?.cursor ?? 0,
        maxSeq: state?.maxSeq ?? 0,
        lastReadSeq: state?.lastReadSeq ?? 0,
        revCursor: target,
      });
      return 0;
    }
    let applied = 0;
    for (;;) {
      if (cursor >= target) break;
      const page = await this.http.convChanges(convId, cursor, 200);
      const rows = page.changes ?? [];
      if (rows.length > 0) {
        const msgs = rows.map((r) => toStoredFromChange(convId, r));
        this.store.putMessages(convId, msgs);
        applied += msgs.length;
      }
      cursor = Math.max(cursor, Number(page.rev ?? cursor));
      const st = this.store.getConv(convId);
      const maxSeq = Math.max(st?.maxSeq ?? 0, ...rows.map((r) => Number(r.seq) || 0));
      this.store.putConv({
        conv_id: convId,
        cursor: st?.cursor ?? 0,
        maxSeq,
        lastReadSeq: st?.lastReadSeq ?? 0,
        revCursor: cursor,
      });
      if (!page.has_more || rows.length === 0) break;
    }
    return applied;
  }

  /** 对所有会话做一次变更同步(重连/打开列表后调用)。 */
  async syncAllChanges(): Promise<number> {
    let applied = 0;
    for (const meta of this.store.allMeta()) {
      try {
        applied += await this.syncChanges(meta.conv_id);
      } catch (e) {
        this.emit({ kind: "error", error: e instanceof Error ? e : new Error(String(e)) });
      }
    }
    return applied;
  }

  /** 打开会话:从本地游标补拉到最新,返回本地全部消息。 */
  async openConv(convId: string): Promise<StoredMessage[]> {
    const state = this.store.getConv(convId);
    const since = state?.cursor ?? 0;
    try {
      await this.client.pull(convId, since);
    } catch (e) {
      this.emit({ kind: "error", error: e instanceof Error ? e : new Error(String(e)) });
    }
    return this.store.messages(convId);
  }

  messages(convId: string): StoredMessage[] {
    return this.store.messages(convId);
  }

  // ---------------------------------------------------------------- 命令

  sendText(convId: string, body: string, opts?: { clientMsgId?: string; head?: Record<string, unknown> }): Promise<SendResult> {
    return this.client.sendText(convId, body, "text", opts);
  }

  searchLocalMessages(query: string, opts?: { convId?: string; limit?: number }): Array<{ conv_id: string; msg: StoredMessage }> {
    return this.store.searchMessages(query, opts);
  }

  async setMemberRole(convId: string, userId: string, role: "admin" | "member"): Promise<void> {
    await this.http.setMemberRole(convId, bareUserId(userId), role);
    await this.refreshConvs();
  }

  async transferOwnership(convId: string, toUserId: string): Promise<void> {
    await this.http.transferOwnership(convId, bareUserId(toUserId));
    await this.refreshConvs();
  }

  inspectQrLogin(requestId: string) {
    return this.http.inspectQrLogin(requestId);
  }

  approveQrLogin(requestId: string, sessionTtlSecs = 7200) {
    return this.http.approveQrLogin(requestId, sessionTtlSecs);
  }

  rejectQrLogin(requestId: string) {
    return this.http.rejectQrLogin(requestId);
  }

  getPushVapidKey() {
    return this.http.getPushVapidKey();
  }

  listPushSubscriptions() {
    return this.http.listPushSubscriptions();
  }

  upsertPushSubscription(body: Parameters<ImtreeHttp["upsertPushSubscription"]>[0]) {
    return this.http.upsertPushSubscription(body);
  }

  deletePushSubscription(id: string) {
    return this.http.deletePushSubscription(id);
  }

  testPushNotification(id?: string) {
    return this.http.testPushNotification(id);
  }

  adminOverview() {
    return this.http.adminOverview();
  }

  adminSetUserQuota(id: string, quotaBytes: number | null) {
    return this.http.adminSetUserQuota(id, quotaBytes);
  }

  async markRead(convId: string, seq: number): Promise<void> {
    await this.client.markRead(convId, seq);
    const meta = this.store.getMeta(convId);
    if (meta) {
      meta.members_read[this.self?.userId ?? ""] = seq;
      this.store.putMeta(meta);
    }
  }

  async revoke(convId: string, seq: number): Promise<void> {
    await this.client.revokeMessage(convId, seq);
  }

  /** 新建/复用 p2p 会话(同两人幂等),成功后刷新列表。 */
  async createP2P(peerUserId: string): Promise<string> {
    const r = await this.http.createConv("p2p", [bareUserId(peerUserId)]);
    await this.refreshConvs();
    return r.conv_id;
  }

  async createGroup(members: string[], name?: string): Promise<string> {
    const r = await this.http.createConv("grp", members.map(bareUserId));
    if (name) await this.http.renameConv(r.conv_id, name);
    await this.refreshConvs();
    return r.conv_id;
  }

  async renameGroup(convId: string, name: string): Promise<void> {
    await this.http.renameConv(convId, name);
    await this.refreshConvs();
  }

  async groupAdd(convId: string, members: string[]): Promise<void> {
    await this.client.groupAdd(convId, members.map(bareUserId));
    await this.refreshConvs();
  }

  async groupKick(convId: string, userId: string): Promise<void> {
    await this.client.groupKick(convId, bareUserId(userId));
    await this.refreshConvs();
  }

  async groupLeave(convId: string): Promise<void> {
    await this.client.groupLeave(convId);
    await this.refreshConvs();
  }

  /** 群主解散群(p2p 不可解散;不可逆:成员关系清空、历史保留但一律 404)。 */
  // ---------------------------------------------------------------- 管理端(M5)

  /** 我是谁(含 role/storage):界面据此决定"管理"入口与配额展示。 */
  async myProfile(): Promise<{
    userId: string;
    name: string;
    role: string;
    deviceId: string;
    email?: string;
    storage?: StorageInfo;
  }> {
    const me = await this.http.me();
    const storage = me.storage
      ? {
          usedBytes: Number(me.storage.used_bytes ?? 0),
          quotaBytes: Number(me.storage.quota_bytes ?? 0),
          maxFileBytes: Number(me.storage.max_file_bytes ?? 0),
          hardCapBytes: Number(me.storage.hard_cap_bytes ?? 0),
        }
      : undefined;
    if (this.self) {
      this.self.storage = storage;
      if (me.email !== undefined) this.self.email = me.email;
    }
    return {
      userId: me.user_id,
      name: me.name,
      role: me.role,
      deviceId: me.device_id,
      email: me.email,
      storage,
    };
  }

  async adminListUsers(params: { q?: string; role?: "admin" | "member"; status?: "active" | "disabled"; limit?: number; cursor?: string } = {}) {
    return this.http.adminUsers(params);
  }

  /** 用户详情(设备/会话数/存储);不存在时服务端 404,由界面翻成人话。 */
  adminUserDetail(id: string) {
    return this.http.adminUser(id);
  }

  adminCreateUser(name: string, password: string, role: "admin" | "member" = "member", email?: string) {
    return this.http.adminCreateUser(email === undefined ? { name, password, role } : { name, password, role, email });
  }

  adminDisableUser(id: string, reason?: string) {
    return this.http.adminDisableUser(id, reason);
  }

  adminEnableUser(id: string) {
    return this.http.adminEnableUser(id);
  }

  adminResetPassword(id: string, password?: string) {
    return this.http.adminResetPassword(id, password);
  }

  adminSetRole(id: string, role: "admin" | "member") {
    return this.http.adminSetRole(id, role);
  }

  adminKick(id: string) {
    return this.http.adminKick(id);
  }

  /** 签发邀请码;`code` 明文只出现这一次。 */
  async adminCreateInvite(note = ""): Promise<{ id: string; code: string }> {
    const r = await this.http.adminCreateInvite(note);
    return { id: r.id, code: r.code };
  }

  async adminListInvites(status?: "pending" | "redeemed" | "expired" | "revoked") {
    const r = await this.http.adminInvites(status);
    return r.items ?? [];
  }

  adminRevokeInvite(id: string) {
    return this.http.adminRevokeInvite(id);
  }

  /** 会话列表(游标分页):原样返回 `items` + `next_cursor`,由界面决定追加还是重来。 */
  adminListConvs(params: { type?: "p2p" | "grp"; limit?: number; cursor?: string } = {}) {
    return this.http.adminConvs(params);
  }

  adminFreezeConv(convId: string, freeze: boolean) {
    return this.http.adminFreezeConv(convId, freeze);
  }

  async adminAudit(params: { sinceDays?: number; limit?: number; action?: string } = {}) {
    const since_ts = params.sinceDays === undefined ? undefined : Math.floor(Date.now() / 1000) - params.sinceDays * 86400;
    const r = await this.http.adminAudit({ since_ts, limit: params.limit ?? 100, action: params.action || undefined });
    return {
      ...r,
      entries: (r.entries ?? []).map((e) => ({ ...e, ts: secToMs(e.ts) })),
    };
  }

  /** 邮件服务配置(管理面热配;密码永不回传)。 */
  adminMailConfig(): Promise<AdminMailConfig> {
    return this.http.adminMail();
  }

  adminSaveMail(body: AdminMailPut): Promise<AdminMailConfig> {
    return this.http.adminPutMail(body);
  }

  adminResetMailConfig(): Promise<AdminMailConfig> {
    return this.http.adminResetMail();
  }

  adminTestMail(to?: string): Promise<AdminMailTestResult> {
    return this.http.adminTestMail(to);
  }

  // ---------------------------------------------------------------- 服务控制面(M4)

  /** 我能用的服务清单(来源标签 owner/grant/conv_share/share_acl 由服务端算好)。 */
  async listServices() {
    const r = await this.http.services();
    return r.services ?? [];
  }

  /** 发一次性配对口令;明文只在返回值里出现一次,调用方显示后要抹掉。expiresAt 统一为毫秒。 */
  async issuePairCode(ttlSeconds: number): Promise<{ code: string; expiresAt: number }> {
    const r = await this.http.issueL1({ ttl_secs: ttlSeconds });
    return { code: r.code, expiresAt: toEpochMs(r.expires_at) };
  }

  /** 我持有的 / 我签发的授权（exp/created_at 统一为毫秒）。 */
  async listGrants(): Promise<{ held: GrantRow[]; issued: GrantRow[] }> {
    const r = await this.http.grants();
    const norm = (g: GrantRow): GrantRow => ({
      ...g,
      exp: g.exp ? secToMs(g.exp) : 0,
      created_at: g.created_at ? secToMs(g.created_at) : undefined,
    });
    return { held: (r.grants ?? []).map(norm), issued: (r.issued ?? []).map(norm) };
  }

  /**
   * 分享服务。
   * - 到人:`expSeconds` 会被服务端夹到 ≤7200;到群(`conv:`)**长期有效**(直到撤销)。
   * - 只有服务属主能签发,否则服务端 400。
   */
  async shareService(opts: {
    serviceId: string;
    principal: string;
    perm?: "svc:connect" | "svc:forward";
    expSeconds?: number;
  }): Promise<{ id: string; exp: number; principal: string }> {
    const r = await this.http.createGrant({
      resource: opts.serviceId.startsWith("svc:") ? opts.serviceId : `svc:${opts.serviceId}`,
      principal: opts.principal,
      perm: opts.perm ?? "svc:connect",
      exp_seconds: opts.expSeconds ?? 0,
    });
    return { id: r.id, exp: r.exp ? secToMs(r.exp) : 0, principal: r.principal };
  }

  /** 把共享目录按 ACL 授权给个人或群(长期策略行;支持多受众)。 */
  async shareDirectory(opts: {
    shareId: string;
    principal: string;
    perm?: "dav:mount" | "file:read";
  }): Promise<{ id: string; principal: string }> {
    const r = await this.http.createGrant({
      resource: opts.shareId.startsWith("share:") ? opts.shareId : `share:${opts.shareId}`,
      principal: opts.principal,
      perm: opts.perm ?? "dav:mount",
      kind: "acl",
    });
    return { id: r.id, principal: r.principal };
  }

  /** 撤销授权(幂等:`revoked=false` 表示本来就不存在/已撤销/不是你的)。 */
  async revokeGrant(id: string): Promise<boolean> {
    const r = await this.http.revokeGrant(id);
    return Boolean(r.revoked);
  }

  /** 临时分享列表(mine=自己发出的;managed=属主看服务全部;时间统一为毫秒)。 */
  async listTempShares(params: { view?: "mine" | "managed"; serviceId?: string } = {}) {
    const r = await this.http.tempShares(params);
    return (r.shares ?? []).map((s) => ({
      ...s,
      expires_at: toEpochMs(s.expires_at),
      created_at: toEpochMs(s.created_at),
      last_used_at: s.last_used_at ? toEpochMs(s.last_used_at) : undefined,
    }));
  }

  /** 生成一次性临时分享(二维码/ticket 只在响应中出现一次;expires_at 统一为毫秒)。 */
  async createTempShare(serviceId: string, ttlSecs = 600) {
    const r = await this.http.createTempShare(serviceId, ttlSecs);
    return { ...r, expires_at: toEpochMs(r.expires_at) };
  }

  /** 撤销临时分享(属主/签发者);返回是否本次真正撤销。 */
  async revokeTempShare(id: string): Promise<boolean> {
    const r = await this.http.revokeTempShare(id);
    return Boolean(r.revoked);
  }

  /** 可挂载共享目录(只做发现;挂载属桌面端 M6)。 */
  async listShares() {
    const r = await this.http.shares();
    return r.shares ?? [];
  }

  /** 自助节点列表(admin 可传 all=true 查看全部;时间字段统一归一为毫秒)。 */
  async listNodes(opts: { all?: boolean } = {}): Promise<NodeRow[]> {
    const r = await this.http.nodes(opts);
    return (r.nodes ?? []).map((n) => ({
      id: n.id,
      name: n.name,
      owner: n.owner,
      online: Boolean(n.online),
      tunnel_status: n.tunnel_status,
      last_seen: secToMs(n.last_seen),
      cert_expires_at: toEpochMs(n.cert_expires_at),
      lan_cert_expires_at: n.lan_cert_expires_at ? toEpochMs(n.lan_cert_expires_at) : undefined,
      created_at: secToMs(n.created_at),
    }));
  }

  /** 注册本机自助节点(CSR 由 Go 壳生成;保留 cert_expires_at 原始 RFC3339 串)。 */
  enrollNode(body: NodeEnrollRequest): Promise<NodeCertResponse> {
    return this.http.enrollNode(body);
  }

  /** 续期自助节点证书(旧序列号立即失效;保留原始 RFC3339 串)。 */
  renewNode(id: string, body: NodeRenewRequest): Promise<NodeCertResponse> {
    return this.http.renewNode(id, body);
  }

  /** 软吊销自助节点并清理关联服务/共享/授权。 */
  revokeNode(id: string): Promise<NodeRevokeResponse> {
    return this.http.revokeNode(id);
  }

  /** 本会话可见的服务与目录(服务端聚合,权限由后端裁决)。 */
  async convResources(convId: string) {
    const r = await this.http.convResources(convId);
    return { services: r.services ?? [], shares: r.shares ?? [] };
  }

  /** 把目录挂到会话 / 解绑(只有目录属主或管理员会成功)。 */
  async bindShare(shareId: string, convId: string): Promise<void> {
    await this.http.bindShare(shareId, convId);
  }

  async unbindShare(shareId: string): Promise<void> {
    await this.http.unbindShare(shareId);
  }

  /** 把目录按 ACL 分享给某个群(长期策略行;与"绑定到会话"不同,可多受众)。 */
  async shareDirToConv(shareId: string, convId: string): Promise<string> {
    const r = await this.http.createGrant({
      resource: shareId.startsWith("share:") ? shareId : `share:${shareId}`,
      principal: convId.startsWith("conv:") ? convId : `conv:${convId}`,
      perm: "dav:mount",
      kind: "acl",
    });
    return r.id;
  }

  async listDevices() {
    const r = await this.http.devices();
    return (r.devices ?? []).map((d) => ({
      ...d,
      last_seen: secToMs(d.last_seen),
      created_at: d.created_at ? secToMs(d.created_at) : undefined,
    }));
  }

  async revokeDevice(deviceId: string): Promise<void> {
    await this.http.revokeDevice(deviceId);
  }

  /** 改密(服务端副作用:除当前设备外全部凭证吊销)。 */
  async changePassword(oldPassword: string, newPassword: string): Promise<void> {
    await this.http.changePassword(oldPassword, newPassword);
  }

  /** 发送已登录账号的邮箱验证码(改密/改邮箱/绑定邮箱)。 */
  sendAccountEmailCode(
    purpose: "change_password" | "change_email_old" | "change_email_new" | "bind_email",
    newEmail?: string,
  ): Promise<{ status: string; cooldown_secs: number }> {
    return this.http.sendAccountEmailCode(purpose, newEmail);
  }

  /** 邮箱验证码改密(双方式之一;服务端会吊销其他设备凭证)。 */
  async changePasswordByEmailCode(emailCode: string, newPassword: string): Promise<void> {
    await this.http.changePasswordByEmailCode(emailCode, newPassword);
  }

  /** 修改/绑定邮箱;成功后同步本地身份里的 email。 */
  async changeEmail(body: {
    new_email: string;
    new_email_code: string;
    password?: string;
    old_email_code?: string;
  }): Promise<{ user_id: string; email: string; status: "bound" | "changed"; revoked_others: boolean }> {
    const res = await this.http.changeEmail(body);
    if (this.self) this.self.email = res.email;
    return res;
  }

  /** 登出:作废当前会话(失败也继续)→ 停连接 → 清全部本地缓存与凭证,防止跨账号串库。 */
  async logout(): Promise<void> {
    try {
      await this.http.logout();
    } catch {
      /* 网络问题也要能登出 */
    }
    this.clearRenewTimer();
    this.client.stop();
    await this.store.clearAll();
    await this.opts.kv.clear("kv");
    await this.creds.clear();
    this.self = undefined;
    this.started = false;
    this.uploader = null;
    this.convs = new ConvDirectory({ http: this.http, store: this.store, pageSize: this.opts.pageSize });
  }

  // ---------------------------------------------------------------- 云盘(M3)

  /** 上传器:复用同一 HTTP 客户端与 KV(账本落盘,刷新/断网后能续传);按 /v1/me.storage 动态注入单文件上限。 */
  private fileUploader(): FileUploader {
    if (!this.uploader) {
      const st = this.self?.storage;
      this.uploader = new FileUploader({
        http: this.http,
        kv: this.opts.kv,
        ...(st && st.maxFileBytes > 0 ? { maxFileSize: st.maxFileBytes } : {}),
        ...(st && st.hardCapBytes > 0 ? { hardCap: st.hardCapBytes } : {}),
      });
    }
    return this.uploader;
  }

  /** 只上传、不发消息(云盘页用;默认 expectMessage=false, pinned=true 常驻云盘)。 */
  uploadFile(
    src: UploadSource,
    onProgress?: (p: UploadProgress) => void,
    opts?: { signal?: AbortSignal },
  ): Promise<UploadResult> {
    const expectMessage = src.expectMessage ?? false;
    const pinned = src.pinned ?? !expectMessage;
    return this.fileUploader().upload({ ...src, expectMessage, pinned }, onProgress, opts);
  }

  /** 设置/取消云盘常驻标记。 */
  pinFile(fileId: string, pinned = true): Promise<{ file_id: string; pinned: boolean }> {
    return this.http.pinFile(fileId, pinned);
  }

  /** 将云盘中已有文件发到会话(ready 直接挂接;linked 先零上传复制副本再挂接)。 */
  async sendCloudFileToConv(
    convId: string,
    file: { id: string; name: string; mime: string; size: number; status: string },
  ): Promise<SendResult> {
    let targetId = file.id;
    let name = file.name;
    let mime = file.mime || "application/octet-stream";
    let size = file.size;
    let sha256 = "";
    if (file.status === "linked") {
      const copied = await this.http.copyFile(file.id);
      targetId = copied.file_id;
      name = copied.name || name;
      mime = copied.mime || mime;
      size = copied.size || size;
      sha256 = copied.sha256 || "";
    }
    const kind = mime.startsWith("image/") ? "image" : "file";
    return this.client.sendText(convId, "", kind, {
      head: {
        attachments: [
          {
            file_id: targetId,
            kind,
            name,
            mime,
            size,
            ...(sha256 ? { sha256 } : {}),
          },
        ],
      },
    });
  }

  /**
   * 上传并作为附件消息发出(界面唯一入口)。
   * 附件形如 API §4.1:`head.attachments=[{file_id, kind, name, mime, size}]`,`kind` 取 image/file。
   */
  async sendAttachment(
    convId: string,
    src: UploadSource,
    opts: {
      caption?: string;
      onProgress?: (p: UploadProgress) => void;
      signal?: AbortSignal;
      head?: Record<string, unknown>;
      /** 附加元数据(图片 w/h、音视频 dur):协议允许,≤4000 字节;对端据此预留占位、不跳动。 */
      meta?: Record<string, number | string>;
    } = {},
  ): Promise<{ file: UploadResult; send: SendResult }> {
    const file = await this.uploadFile({ ...src, expectMessage: true, pinned: false }, opts.onProgress, { signal: opts.signal });
    const kind = file.mime.startsWith("image/") ? "image" : "file";
    try {
      const send = await this.client.sendText(convId, opts.caption ?? "", kind, {
        head: {
          ...(opts.head ?? {}),
          attachments: [
            {
              file_id: file.fileId,
              kind,
              name: file.name,
              mime: file.mime,
              size: file.size,
              sha256: file.sha256,
              ...(opts.meta ?? {}),
            },
          ],
        },
      });
      return { file, send };
    } catch (e) {
      // 消息没发出去：上传好的文件是孤儿（30 天 hold 还占配额），尽力删掉再抛。
      await this.http.deleteFile(file.fileId).catch(() => {});
      throw e;
    }
  }

  /** 批量上传最多 8 个附件并合并成一条消息发出(支持取消,保留分片账本)。 */
  async sendAttachments(
    convId: string,
    sources: Array<{ src: UploadSource; meta?: Record<string, number | string> }>,
    opts: {
      caption?: string;
      head?: Record<string, unknown>;
      signal?: AbortSignal;
      onProgress?: (index: number, totalFiles: number, p: UploadProgress) => void;
    } = {},
  ): Promise<{ files: UploadResult[]; send: SendResult }> {
    if (sources.length === 0) throw new Error("没有要发送的文件");
    if (sources.length > 8) throw new Error("单条消息最多发送 8 个附件");
    const files: UploadResult[] = [];
    const attachments: Array<Record<string, unknown>> = [];
    let send: SendResult;
    try {
      for (let i = 0; i < sources.length; i++) {
        const { src, meta } = sources[i];
        const file = await this.uploadFile(
          { ...src, expectMessage: true, pinned: false },
          (p) => opts.onProgress?.(i, sources.length, p),
          { signal: opts.signal },
        );
        files.push(file);
        const itemKind = file.mime.startsWith("image/") ? "image" : "file";
        attachments.push({
          file_id: file.fileId,
          kind: itemKind,
          name: file.name,
          mime: file.mime,
          size: file.size,
          sha256: file.sha256,
          ...(meta ?? {}),
        });
      }
      const kind = attachments.every((a) => a.kind === "image") ? "image" : "file";
      send = await this.client.sendText(convId, opts.caption ?? "", kind, {
        head: {
          ...(opts.head ?? {}),
          attachments,
        },
      });
    } catch (e) {
      // 取消/失败时已 complete 的文件不会随消息发出：尽力删除，避免留下占配额的孤儿文件。
      await Promise.all(files.map((f) => this.http.deleteFile(f.fileId).catch(() => {})));
      throw e;
    }
    return { files, send };
  }

  /** 下载:必须带 Bearer → 一律 fetch 成 Blob(`<a href>` 带不了头)。 */
  async downloadFile(fileId: string): Promise<Blob> {
    const res = await this.http.rawRequest("GET", `/files/${encodeURIComponent(fileId)}`, undefined, {
      timeoutMs: 120000,
      noRetry: true,
    });
    return res.blob();
  }

  /**
   * 打开下载流(不缓冲):大文件走 File System Access 直接写盘,小文件才整包 Blob。
   * 返回的 Response 由调用方消费(记得读 body)。
   */
  async openFileStream(fileId: string): Promise<Response> {
    return this.http.rawRequest("GET", `/files/${encodeURIComponent(fileId)}`, undefined, {
      timeoutMs: 600000,
      noRetry: true,
    });
  }

  /** 缩略图;`thumb_status != ready` 时服务端回 404 → null(界面显示占位,不出破图)。 */
  async thumbnail(fileId: string, size: 256 | 1024 = 256): Promise<Blob | null> {
    try {
      const res = await this.http.rawRequest(
        "GET",
        `/files/${encodeURIComponent(fileId)}/thumb?size=${size}`,
        undefined,
        { noRetry: true },
      );
      return await res.blob();
    } catch (e) {
      if (e instanceof HttpError && (e.status === 404 || e.code === "ERR_NOT_FOUND")) return null;
      throw e;
    }
  }

  /** 我的文件列表(云盘页,仅数组,向后兼容)。 */
  async listFiles(params: { status?: "ready" | "linked" | "deleted"; limit?: number; cursor?: string } = {}) {
    const r = await this.http.files(params);
    return r.files ?? [];
  }

  /** 我的文件列表(保留分页游标 nextCursor)。 */
  async listFilesPage(params: { status?: "ready" | "linked" | "deleted"; limit?: number; cursor?: string } = {}) {
    const r = await this.http.files(params);
    return { files: r.files ?? [], nextCursor: r.next_cursor ?? "" };
  }

  /**
   * 按会话列附件(服务端索引分页;seq 按消息倒序)。
   * 原样返回 `{ files, next_cursor }`,由界面决定追加还是重来;
   * 旧后端没有这个端点时抛 HttpError(404/405),界面自行回退本地扫描。
   */
  listConvFiles(convId: string, params: ConvFilesParams = {}) {
    return this.http.convFiles(convId, params);
  }

  /** 删除文件(仅属主;被引用的消息会显示"文件已删除")。 */
  async deleteFile(fileId: string): Promise<{ id: string; status: string; freed_bytes: number }> {
    return this.http.deleteFile(fileId);
  }

  async dissolveGroup(convId: string): Promise<number> {
    const r = await this.http.dissolveConv(convId);
    await this.refreshConvs();
    return r.revoked_grants ?? 0;
  }

  /** 找人(按名字模糊);结果进用户名目录缓存。 */
  async searchUsers(q: string): Promise<Array<{ userId: string; name: string }>> {
    const res = await this.http.users({ q });
    const out = (res.users ?? []).map((u) => ({ userId: bareUserId(u.user_id), name: u.name }));
    await this.convs.resolveNames(out.map((u) => u.userId));
    return out;
  }

  convMeta(convId: string): ConvMeta | undefined {
    return this.store.getMeta(convId);
  }

  userName(userId: string): string | undefined {
    return this.convs.nameOf(userId);
  }

  // ---------------------------------------------------------------- 续期(S3 结论)

  /**
   * 计划内续期:access 到期前 `renewLeadMs` 主动重连,重连的 AUTH 用 refresh 轮换。
   *
   * 为什么重连而不是原地续期:后端对已鉴权连接再发 AUTH 回 `ERR_PROTOCOL_STATE`;
   * S3 实测确认顶号窗口安全(旧连接先收到在飞消息的 ACK,再收 ERR_SESSION_SUPERSEDED),
   * 所以"提前主动重连"是当前最干净的方案,且不丢消息。
   */
  private scheduleRenewal(auth: AuthOk): void {
    this.clearRenewTimer();
    const expMs = Date.parse(auth.expires_at);
    if (!Number.isFinite(expMs)) return;
    const lead = this.opts.renewLeadMs ?? 5 * 60 * 1000;
    const delay = Math.max(5_000, expMs - Date.now() - lead);
    this.renewTimer = setTimeout(() => {
      void this.renew("access 到期前主动续期").catch(() => {});
    }, delay);
  }

  private clearRenewTimer(): void {
    if (this.renewTimer) clearTimeout(this.renewTimer);
    this.renewTimer = null;
  }

  /**
   * 主动续期(single-flight):走 **HTTP `POST /v1/token/refresh`**,不重连、不顶号。
   *
   * 契约(后端 PROTOCOL §3.1,2026-10-29):长开标签续期必须用这个端点——
   * 它只轮换凭证;而"新开连接 + refresh 做 AUTH"会登记设备、踢掉同 device_id 的旧连接
   * (`ERR_SESSION_SUPERSEDED`)。refresh 一次性:提交前先声明,提交后**先落盘再用**。
   */
  async renew(reason: string): Promise<void> {
    if (this.renewing) return this.renewing;
    this.renewing = (async () => {
      const release = await this.client.beginHttpRefresh();
      try {
        const stored = await this.creds.load();
        const token = stored?.refreshToken ?? this.client.auth?.refresh_token;
        if (!token) throw new NoCredentialsError();
        // 同一个 refresh 值绝不提交第二次(结果未知也不重放,否则触发全端吊销)
        if (!(await this.client.claimRefresh(token))) throw new RefreshReplayedError();

        const fresh = await this.http.refreshAccess(token, this.opts.deviceId);
        // 先落盘、后使用:落盘失败就当本轮续期失败,绝不带着未持久化的值继续
        await this.creds.save({
          deviceId: this.opts.deviceId,
          accessToken: fresh.access_token,
          refreshToken: fresh.refresh_token,
          expiresAt: fresh.expires_at,
        });
        this.client.applyAccessToken(fresh.access_token, fresh.expires_at, fresh.refresh_token);

        const auth = this.client.auth;
        if (auth) this.scheduleRenewal({ ...auth, access_token: fresh.access_token, expires_at: fresh.expires_at });
        this.emit({ kind: "renewed", expiresAt: fresh.expires_at });
        void reason;
      } finally {
        release();
      }
    })().finally(() => {
      this.renewing = null;
    });
    return this.renewing;
  }

  /** HTTP 401 兜底:走同一条续期路径,成功后把新 access 交回给调用方重试。 */
  private async renewByHttp(): Promise<string | undefined> {
    try {
      await this.renew("HTTP 401 触发续期");
    } catch {
      // 续期失败必须返回 undefined:把旧 access 交回去会让 send() 用同一枚令牌再打一次
      return undefined;
    }
    return this.client.auth?.access_token;
  }

  private waitOnline(timeoutMs = 15_000): Promise<void> {
    if (this.client.currentState === "online") return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.onlineWaiters = this.onlineWaiters.filter((w) => w !== onUp);
        reject(new Error(`等待上线超时(${timeoutMs}ms)`));
      }, timeoutMs);
      const onUp = () => {
        clearTimeout(timer);
        resolve();
      };
      this.onlineWaiters.push(onUp);
    });
  }

  private wakeOnlineWaiters(): void {
    const ws = this.onlineWaiters;
    this.onlineWaiters = [];
    for (const w of ws) w();
  }

  // ---------------------------------------------------------------- 收尾

  async dispose(): Promise<void> {
    this.clearRenewTimer();
    this.client.stop();
    await this.store.close();
    this.listeners.clear();
  }
}
