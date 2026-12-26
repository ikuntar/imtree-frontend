/**
 * client.ts:会话引擎(连接 / 鉴权 / 心跳 / 发送队列 / 补拉与空洞检测 / 自动重连)。
 *
 * 设计要点:
 *  - 应答关联 = "帧型 + rid" 双键(后端投递帧已改 rid=0,双键仍然更稳)。
 *  - 发消息走 outbox:断网不丢,联网自动补发,重发沿用同一 client_msg_id(唯一合法重试路径)。
 *  - 续期串行:同一时刻只允许一个 refresh 在飞;新 refresh 先落盘再使用(否则崩溃窗口会触发全端吊销)。
 *  - 补拉游标只在连续区间上推进;空洞先二次补拉,仍缺则报 SeqGapError 且不前进(§4.4)。
 *  - 心跳:PING 必须回 PONG 并回填 nonce/rid;自 Ping 间隔取 AUTH_OK 下发值,不硬编码。
 */

import { FrameError, FrameReader, Type, decodeJson, encodeJson } from "./frame.ts";
import { sha256Hex } from "./sha256.ts";
import { policyFor } from "./errors.ts";
import { MemoryStore } from "./store.ts";
import { MemoryCredentials } from "./credentials.ts";
import { Outbox } from "./outbox.ts";
import type { SendOutcome } from "./outbox.ts";
import type { Frame } from "./frame.ts";
import type { ErrPolicy } from "./errors.ts";
import type { ConvState, Store, StoredMessage } from "./store.ts";
import type { CredentialState, CredentialStore } from "./credentials.ts";
import type { Transport } from "./transport.ts";

export interface AuthOk {
  session_id: string;
  user_id: string;
  access_token?: string;
  refresh_token?: string;
  expires_at: string;
  server_time: number;
  max_frame_bytes: number;
  heartbeat_interval: number;
}

export interface SendResult extends SendOutcome {}

export interface PullResult {
  convId: string;
  messages: StoredMessage[];
  maxSeq: number;
  hasMore: boolean;
  lastReadSeq?: number;
  members?: string[];
}

export type ClientState = "idle" | "connecting" | "online" | "offline" | "auth_failed" | "closed";

export interface ClientEvent {
  kind: "state" | "message" | "note_read" | "error";
  state?: ClientState;
  convId?: string;
  message?: StoredMessage;
  userId?: string;
  readSeq?: number;
  error?: Error;
}

export interface ClientOptions {
  transport: () => Promise<Transport>;
  deviceId: string;
  /**
   * 可读设备名(如 `Web · Chrome · Windows`)。随 AUTH 的 `client_caps.device_name`
   * 上送;后端请求 #7 落地前服务端忽略该字段(不报错),落地后会写进 devices.ua。
   */
  deviceName?: string;
  store?: Store;
  credentials?: CredentialStore;
  onEvent?: (ev: ClientEvent) => void;
  ackTimeoutMs?: number;
  /** 单条消息最多尝试次数(含首次)。 */
  maxSendAttempts?: number;
  /** 重连退避:初次与上限(毫秒)。 */
  reconnectMinMs?: number;
  reconnectMaxMs?: number;
}

export class ErrResponse extends Error {
  code: string;
  retryable: boolean;
  afterMs?: number;
  ridRef?: number;

  constructor(payload: Record<string, unknown>) {
    const code = String(payload.code ?? "ERR_INTERNAL");
    super(String(payload.message ?? code));
    this.name = "ErrResponse";
    this.code = code;
    this.retryable = Boolean(payload.retryable ?? false);
    if (typeof payload.after_ms === "number") this.afterMs = payload.after_ms;
    if (typeof payload.rid_ref === "number") this.ridRef = payload.rid_ref;
  }
}

/**
 * 没有任何可用凭证(既无 refresh,也没给用户名口令)。
 * 这不是"网络抖动",重试一万次也不会成功 —— 必须立刻进入 auth_failed,让界面去登录页。
 */
export class NoCredentialsError extends Error {
  constructor() {
    super("缺少可用凭证:既没有 refresh,也没有用户名口令");
    this.name = "NoCredentialsError";
  }
}

/**
 * 同一个 refresh 值**已经提交过一次,且结果未知**(发送超时/连接中断)。
 *
 * 为什么必须停:refresh 是一次性轮换,服务端把"旧值再次出现"当泄露信号 →
 * 吊销该用户**全部**会话。所以宁可让用户重新登录,也绝不重放同一个值。
 * 若上一次其实成功(只是响应丢了),盘上会已有新值,下次鉴权会自动用新值。
 */
export class RefreshReplayedError extends Error {
  constructor() {
    super("refresh 已提交过且结果未知:为免触发全端吊销,不再重放,需要重新登录");
    this.name = "RefreshReplayedError";
  }
}

export class SeqGapError extends Error {
  convId: string;
  expectedAt: number;
  got: number;

  constructor(convId: string, expectedAt: number, got: number) {
    super(`会话 ${convId} seq 空洞:期望 ${expectedAt},收到 ${got}(游标不前进)`);
    this.name = "SeqGapError";
    this.convId = convId;
    this.expectedAt = expectedAt;
    this.got = got;
  }
}

interface Pending {
  expect: number;
  resolve: (payload: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class ImtreeClient {
  private opts: ClientOptions;
  private transport: Transport | null = null;
  private reader = new FrameReader();
  private pending = new Map<number, Pending>();
  private nextRid = 1;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private authOk: AuthOk | null = null;
  private state: ClientState = "idle";
  private stopped = true;
  /** 本轮连接是否已拆(onFatal/onClosed 互相调用的重入闸)。 */
  private down = true;
  private refreshInFlight: Promise<AuthOk> | null = null;
  /** 外部(HTTP `/v1/token/refresh`)续期占闸：与 WS AUTH 的 refresh 轮换互斥，防止同一枚一次性 refresh 被两条路径同时 claim。 */
  private httpRefreshGate: Promise<void> | null = null;
  /** 本进程已提交过的 refresh 值(一次轮换一次提交;结果未知也不许重放)。 */
  private spentRefresh = new Set<string>();
  private onlineWaiters: Array<() => void> = [];
  private drainRunning = false;
  private creds: CredentialStore;
  private credentials: CredentialState = {};
  outbox = new Outbox();
  store: Store;

  constructor(opts: ClientOptions) {
    this.opts = opts;
    this.store = opts.store ?? new MemoryStore();
    this.creds = opts.credentials ?? new MemoryCredentials();
  }

  get auth(): AuthOk | null {
    return this.authOk;
  }

  /** 当前可用 access token：本次连接 AUTH_OK 优先，其次盘上预载凭证（离线冷启动首屏 HTTP 用，避免先 401 触发续期）。 */
  get accessToken(): string | undefined {
    return this.authOk?.access_token ?? this.credentials.accessToken;
  }

  /** 预载磁盘凭证到内存（`ChatService.open` 在渲染首屏前调用；WS 重连仍照常 AUTH 轮换）。 */
  async preloadCredentials(): Promise<void> {
    const stored = await this.creds.load();
    if (stored) this.credentials = { ...this.credentials, ...stored };
  }

  /**
   * HTTP 续期路径占闸：等当前在飞的 WS AUTH 续期结束，并在释放前让 `doAuthenticate` 等待，
   * 保证同一时刻只有一个路径能 claim/轮换 refresh。返回释放函数（必须 finally 调用）。
   */
  async beginHttpRefresh(): Promise<() => void> {
    const prev = this.httpRefreshGate;
    let release!: () => void;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    this.httpRefreshGate = gate;
    if (prev) await prev.catch(() => {});
    const inflight = this.refreshInFlight;
    if (inflight) await inflight.catch(() => {});
    return () => {
      if (this.httpRefreshGate === gate) this.httpRefreshGate = null;
      release();
    };
  }

  private async awaitHttpRefresh(): Promise<void> {
    while (this.httpRefreshGate) {
      await this.httpRefreshGate.catch(() => {});
    }
  }

  get currentState(): ClientState {
    return this.state;
  }

  /**
   * 自动重连主循环:连上→鉴权→排空发送队列;断开后退避重连,直到 stop()。
   * 凭证优先级:已存 refresh → 用 refresh 续期;否则用给出的 username/password 登录。
   */
  async start(auth: { username?: string; password?: string } = {}): Promise<void> {
    this.stopped = false;
    const stored = await this.creds.load();
    if (stored) this.credentials = stored;
    if (auth.username) this.username = auth.username;
    if (auth.password) this.password = auth.password;

    let backoff = this.opts.reconnectMinMs ?? 500;
    const maxBackoff = this.opts.reconnectMaxMs ?? 30000;

    while (!this.stopped) {
      try {
        // 已经连上且鉴权成功(界面刚 login 完再接管重连):不重复 connect/AUTH,
        // 直接等这条连接断开;此后掉线沿用盘上的 refresh 轮换续上。
        if (!(this.authOk && this.transport && !this.down)) {
          await this.connect();
          await this.authenticate();
          backoff = this.opts.reconnectMinMs ?? 500; // 成功一次即重置退避
        }
        await this.waitDisconnected();
      } catch (e) {
        const err = e instanceof Error ? e : new Error(String(e));
        if (this.isFatalAuth(err) || err instanceof NoCredentialsError) {
          this.setState("auth_failed");
          this.emit({ kind: "error", error: err });
          this.outbox.closeAll(err);
          this.stopped = true;
          return;
        }
        this.emit({ kind: "error", error: err });
      }
      if (this.stopped) return;
      this.setState("offline");
      await sleep(backoff + Math.floor(Math.random() * Math.min(250, backoff / 2)));
      backoff = Math.min(maxBackoff, backoff * 2);
    }
  }

  /**
   * 主动重建连接(网络切换/系统休眠唤醒时调用):立即拆链,start() 的循环会退避重连。
   * 队列里的消息不受影响,重连后自动补发。
   */
  reconnect(reason = "manual reconnect"): void {
    if (this.down) return;
    this.onFatal(new Error(reason));
  }

  /** 停止自动重连并关闭连接(未发出的消息以错误结束,防止 Promise 悬挂)。 */
  stop(): void {
    this.stopped = true;
    this.close();
  }

  /** 单次连接(测试/短连接场景);正常用法是 start()。 */
  async connect(): Promise<void> {
    this.setState("connecting");
    const t = await this.opts.transport();
    t.onData((f) => this.onFrame(f));
    t.onFatal((e) => this.onFatal(e));
    t.onClose((reason) => this.onClosed(reason));
    await t.connect();
    this.transport = t;
    this.down = false;
    this.reader = new FrameReader();
  }

  /**
   * 鉴权:有 refresh 用它(串行、先落盘后用),否则用口令。
   * 并发调用共享同一次续期,绝不重复提交同一个 refresh。
   */
  async authenticate(): Promise<AuthOk> {
    if (this.authOk) return this.authOk;
    if (this.refreshInFlight) return this.refreshInFlight;
    this.refreshInFlight = this.doAuthenticate().finally(() => {
      this.refreshInFlight = null;
    });
    return this.refreshInFlight;
  }

  private async doAuthenticate(): Promise<AuthOk> {
    // 若 HTTP 续期路径正在换 refresh，先等它落盘，再用新值走 WS AUTH（避免误判重放）
    await this.awaitHttpRefresh();
    if (!this.credentials.refreshToken) {
      const st = await this.creds.load();
      if (st) this.credentials = st;
    }
    const refresh = this.credentials.refreshToken;
    if (refresh) {
      try {
        return await this.submitRefresh(refresh);
      } catch (e) {
        if (this.isFatalAuth(e)) throw e; // 吊销/设备不符:不得回退到口令,也绝不重试
        // 过期等可恢复错误:退回口令登录(若调用方给了)
        if (!this.username || !this.password) throw e;
      }
    }
    const username = this.username;
    const password = this.password;
    if (!username || !password) {
      throw new NoCredentialsError();
    }
    return this.authWith({
      proto_version: 1,
      method: "password",
      username,
      identifier: username,
      password,
      device_id: this.opts.deviceId,
    });
  }

  private username = "";
  /** 明文口令只活到一次成功鉴权:成功后立刻抹掉,stop()/close() 也抹。 */
  private password: string | undefined;

  /** 口令登录(成功后凭证写入 creds,并由 start() 的重连循环接管)。 */
  async authPassword(identifier: string, password: string): Promise<AuthOk> {
    this.username = identifier;
    this.password = password;
    const ok = await this.authWith({
      proto_version: 1,
      method: "password",
      username: identifier,
      identifier,
      password,
      device_id: this.opts.deviceId,
    });
    this.password = undefined;
    return ok;
  }

  /**
   * 邮箱验证码登录(一次性验证码:不缓存、不进入重连状态;成功后凭证写入 creds)。
   */
  async authEmailCode(email: string, code: string): Promise<AuthOk> {
    return this.authWith({
      proto_version: 1,
      method: "email_code",
      email: email.trim().toLowerCase(),
      code: code.trim(),
      device_id: this.opts.deviceId,
    });
  }

  /** 手动续期(语义同 authenticate 的 refresh 分支,同样串行且不重放)。 */
  async authRefresh(refreshToken: string): Promise<AuthOk> {
    if (this.refreshInFlight) return this.refreshInFlight;
    this.refreshInFlight = this.submitRefresh(refreshToken).finally(() => {
      this.refreshInFlight = null;
    });
    return this.refreshInFlight;
  }

  /**
   * 提交一次 refresh(唯一入口):先看盘上有没有更新的值,再检查是否已提交过。
   * 规矩:同一个值绝不发第二次 —— 宁可要求重新登录,也不触发服务端的全端吊销。
   */
  private async submitRefresh(refresh: string): Promise<AuthOk> {
    let token = refresh;
    const stored = await this.creds.load();
    if (stored?.refreshToken && stored.refreshToken !== token) {
      // 上一次轮换其实成功了(只是内存没更新/响应迟到):用盘上的新值
      token = stored.refreshToken;
      this.credentials = { ...this.credentials, ...stored };
    }
    if (!(await this.claimRefresh(token))) throw new RefreshReplayedError();
    return this.authWith({ proto_version: 1, method: "access_token", token, device_id: this.opts.deviceId });
  }

  private async authWith(payload: Record<string, unknown>): Promise<AuthOk> {
    const caps = this.opts.deviceName ? { device_name: this.opts.deviceName } : undefined;
    const ok = (await this.request(
      Type.AUTH,
      caps ? { ...payload, client_caps: caps } : payload,
      Type.AUTH_OK,
      15000,
    )) as unknown as AuthOk;
    // 先落盘、后使用:落盘失败即视为本轮鉴权失败(宁可断开,也不带着未持久化的 refresh 继续跑)
    if (ok.refresh_token) {
      await this.creds.save({
        deviceId: this.opts.deviceId,
        accessToken: ok.access_token,
        refreshToken: ok.refresh_token,
        expiresAt: ok.expires_at,
      });
      this.credentials = {
        deviceId: this.opts.deviceId,
        accessToken: ok.access_token,
        refreshToken: ok.refresh_token,
        expiresAt: ok.expires_at,
      };
    }
    this.authOk = ok;
    this.startHeartbeat(ok.heartbeat_interval || 15);
    this.setState("online");
    this.wakeWaiters();
    void this.drain();
    return ok;
  }

  /** 入队发送(断网时排队,联网自动补发);返回该条消息的最终结果。 */
  async sendText(
    convId: string,
    body: string,
    kind = "text",
    opts: { clientMsgId?: string; head?: Record<string, unknown> } = {},
  ): Promise<SendResult> {
    const p = this.outbox.add(convId, body, kind, opts.clientMsgId, opts.head);
    void this.drain();
    return p;
  }

  /** 补拉:分批直到 has_more=false;区间必须连续,否则二次补拉、仍空洞则抛 SeqGapError。 */
  async pull(convId: string, sinceSeq: number, limit = 200): Promise<PullResult> {
    const conv = this.store.getConv(convId);
    let since = Math.max(sinceSeq, 0);
    const collected: StoredMessage[] = [];
    let maxSeq = conv?.maxSeq ?? 0;
    let lastReadSeq = conv?.lastReadSeq ?? 0;
    let members: string[] | undefined;
    let gaveGapRetry = false;

    for (;;) {
      const resp = await this.request(Type.PULL, { conv_id: convId, since_seq: since, limit }, Type.PULL_RESP, 20000);
      const raw = (resp.messages ?? []) as unknown as StoredMessage[];
      const batch = raw.map((m) => ({ ...m, conv_id: m.conv_id || convId })).sort((a, b) => a.seq - b.seq);
      maxSeq = Number(resp.max_seq ?? maxSeq);
      if (typeof resp.last_read_seq === "number") lastReadSeq = resp.last_read_seq;
      if (Array.isArray(resp.members)) members = resp.members as string[];

      let expected = since + 1;
      let lastContiguous = since;
      let gapAt = -1;
      let gapGot = -1;
      for (const m of batch) {
        if (m.seq !== expected) {
          gapAt = expected;
          gapGot = m.seq;
          break;
        }
        lastContiguous = m.seq;
        expected++;
      }
      const accepted = batch.filter((m) => m.seq <= lastContiguous);
      if (accepted.length > 0) {
        this.store.putMessages(convId, accepted);
        collected.push(...accepted);
      }
      since = lastContiguous;

      if (gapAt > 0) {
        if (!gaveGapRetry) {
          gaveGapRetry = true;
          continue;
        }
        this.writeConv(convId, since, maxSeq, lastReadSeq);
        throw new SeqGapError(convId, gapAt, gapGot);
      }
      const hasMore = Boolean(resp.has_more);
      if (!hasMore || batch.length === 0) break;
      gaveGapRetry = false;
    }

    this.writeConv(convId, since, maxSeq, lastReadSeq);
    return { convId, messages: collected, maxSeq, hasMore: false, lastReadSeq, members };
  }

  /** 群加人(仅群主/群管;由服务端判定)→ ACK。 */
  async groupAdd(convId: string, members: string[]): Promise<void> {
    await this.request(Type.GRP_ADD, { conv_id: convId, members }, Type.ACK, 10000);
  }

  /** 群踢人(仅群主)→ ACK。 */
  async groupKick(convId: string, userId: string): Promise<void> {
    await this.request(Type.GRP_KICK, { conv_id: convId, user_id: userId }, Type.ACK, 10000);
  }

  /** 退群(p2p 会被拒,服务端回 ERR_SCOPE_DENIED)→ ACK。 */
  async groupLeave(convId: string): Promise<void> {
    await this.request(Type.GRP_LEAVE, { conv_id: convId }, Type.ACK, 10000);
  }

  /** 撤回消息:新 UUID + head.reply=目标 seq;服务端把原行改成墓碑,不占新 seq。 */
  async revokeMessage(convId: string, seq: number): Promise<SendResult> {
    const clientMsgId = globalThis.crypto.randomUUID();
    const ack = await this.request(
      Type.MSG,
      { conv_id: convId, client_msg_id: clientMsgId, kind: "revoke", head: { reply: seq } },
      Type.MSG_ACK,
      15000,
    );
    this.store.putMessages(convId, [{ conv_id: convId, seq, kind: "revoke", tombstone: true }]);
    return {
      seq: Number(ack.seq ?? seq),
      status: (ack.status as "ok" | "duplicate") ?? "ok",
      msgTs: Number(ack.msg_ts ?? Date.now()),
      clientMsgId,
    };
  }

  /** 推进已读水位并通知其他成员(NOTE read)。 */
  async markRead(convId: string, seq: number): Promise<void> {
    await this.request(Type.NOTE, { conv_id: convId, type: "read", seq }, Type.ACK, 10000);
    const c = this.store.getConv(convId);
    this.writeConv(convId, c?.cursor ?? 0, c?.maxSeq ?? seq, Math.max(seq, c?.lastReadSeq ?? 0));
  }

  close(): void {
    this.down = true;
    this.password = undefined;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    const t = this.transport;
    this.transport = null;
    if (t) t.close();
    for (const [rid, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(`连接关闭,请求 rid=${rid} 未完成`));
      this.pending.delete(rid);
    }
    this.authOk = null;
    if (this.state !== "auth_failed") this.setState("closed");
    this.wakeWaiters();
  }

  // ---------------------------------------------------------------- 发送队列

  private async drain(): Promise<void> {
    if (this.drainRunning) return;
    this.drainRunning = true;
    try {
      for (;;) {
        if (!this.transport || !this.authOk) return; // 等重连:条目留在队列里
        const e = this.outbox.next();
        if (!e) return;
        const maxAttempts = this.opts.maxSendAttempts ?? 4;
        try {
          const ack = await this.request(
            Type.MSG,
            {
              conv_id: e.convId,
              client_msg_id: e.clientMsgId,
              kind: e.kind,
              body: e.body,
              ...(e.head ? { head: e.head } : {}),
              ts_client: Date.now(),
            },
            Type.MSG_ACK,
          );
          const seq = Number(ack.seq);
          const msgTs = Number(ack.msg_ts);
          this.store.putMessages(e.convId, [
            {
              conv_id: e.convId,
              seq,
              sender_id: this.authOk?.user_id,
              kind: e.kind,
              body: e.body,
              // 附件等头信息必须跟着本地行落库:否则自己发的附件消息在本地是一条空正文,
              // 只有等下一次全量补拉才会"突然出现"(实测:上传成功但对端有、自己看不到)
              head: e.head,
              msg_ts: msgTs,
              client_msg_id: e.clientMsgId,
            },
          ]);
          this.touchConv(e.convId, seq);
          this.outbox.ack(e, {
            seq,
            status: (ack.status as "ok" | "duplicate") ?? "ok",
            msgTs,
            clientMsgId: e.clientMsgId,
          });
        } catch (err) {
          const e2 = err instanceof Error ? err : new Error(String(err));
          const policy = this.policyOf(e2);
          const offline = !this.transport || !this.authOk || e2 instanceof FrameError;
          if (offline) {
            this.outbox.requeue(e); // 连接类问题:退回队列,由重连后继续
            return;
          }
          if (!policy.retryable || e.attempts + 1 >= maxAttempts) {
            this.outbox.fail(e, e2);
            continue;
          }
          this.outbox.requeue(e);
          await sleep(this.backoffFor(e.attempts, e2, policy));
        }
      }
    } finally {
      this.drainRunning = false;
    }
  }

  // ---------------------------------------------------------------- 内部

  private writeConv(convId: string, cursor: number, maxSeq: number, lastReadSeq: number): void {
    const prev = this.store.getConv(convId);
    const next: ConvState = {
      conv_id: convId,
      cursor: Math.max(cursor, prev?.cursor ?? 0),
      maxSeq: Math.max(maxSeq, prev?.maxSeq ?? 0),
      lastReadSeq: Math.max(lastReadSeq, prev?.lastReadSeq ?? 0),
      revCursor: prev?.revCursor,
    };
    this.store.putConv(next);
  }

  private touchConv(convId: string, seq: number): void {
    const prev = this.store.getConv(convId);
    this.store.putConv({
      conv_id: convId,
      // 自己发的消息拿到的是服务端 seq,可能与本地游标之间存在别人发的空洞:
      // 游标只认连续区间(seq === cursor+1),否则跨过去会让中间的消息永远补不回来。
      cursor: prev && seq === prev.cursor + 1 ? seq : (prev?.cursor ?? 0),
      maxSeq: Math.max(seq, prev?.maxSeq ?? 0),
      lastReadSeq: prev?.lastReadSeq ?? 0,
      revCursor: prev?.revCursor,
    });
  }

  private request(
    type: number,
    payload: Record<string, unknown>,
    expect: number,
    timeoutMs = this.opts.ackTimeoutMs ?? 15000,
  ): Promise<Record<string, unknown>> {
    if (!this.transport) return Promise.reject(new Error("未连接"));
    const rid = this.nextRid++;
    if (this.nextRid > 0xffffffff) this.nextRid = 1;
    const bytes = encodeJson(type, rid, payload);
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(rid);
        reject(new Error(`请求超时(rid=${rid} type=0x${type.toString(16)})`));
      }, timeoutMs);
      this.pending.set(rid, { expect, resolve, reject, timer });
      this.transport!.send(bytes).catch((e) => {
        clearTimeout(timer);
        this.pending.delete(rid);
        reject(e as Error);
      });
    });
  }

  private startHeartbeat(intervalSec: number): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(() => {
      if (!this.transport) return;
      const rid = this.nextRid++;
      this.transport.send(encodeJson(Type.PING, rid, { nonce: `c-${rid}` })).catch(() => {});
    }, Math.max(5, intervalSec) * 1000);
  }

  private onFrame(f: Frame): void {
    let payload: Record<string, unknown> = {};
    if (f.header.type !== Type.DATA) {
      try {
        payload = decodeJson(f);
      } catch (e) {
        this.onFatal(e as Error);
        return;
      }
    }
    const rid = f.header.rid;

    switch (f.header.type) {
      case Type.PING: {
        this.transport?.send(encodeJson(Type.PONG, rid, { nonce: payload.nonce ?? "" })).catch(() => {});
        return;
      }
      case Type.PONG:
        return;
      case Type.ERR: {
        const err = new ErrResponse(payload);
        const ref = typeof payload.rid_ref === "number" ? payload.rid_ref : rid;
        const p = this.pending.get(ref);
        if (p) {
          clearTimeout(p.timer);
          this.pending.delete(ref);
          p.reject(err);
        } else if (err.code === "ERR_SESSION_SUPERSEDED" || err.code === "ERR_TOKEN_REVOKED") {
          this.emit({ kind: "error", error: err });
          this.onFatal(err);
        }
        return;
      }
      case Type.MSG: {
        const m = payload as unknown as StoredMessage;
        m.conv_id = String(payload.conv_id);
        m.seq = Number(payload.seq);
        const prev = this.store.getConv(m.conv_id);
        this.store.putMessages(m.conv_id, [m]);
        this.store.putConv({
          conv_id: m.conv_id,
          cursor: prev?.cursor ?? 0,
          maxSeq: Math.max(m.seq, prev?.maxSeq ?? 0),
          lastReadSeq: prev?.lastReadSeq ?? 0,
          // 推送只带来新消息,不是 changes 的应用结果:变更游标不能因此被抹掉
          revCursor: prev?.revCursor,
        });
        this.emit({ kind: "message", convId: m.conv_id, message: m });
        return;
      }
      case Type.NOTE: {
        if (payload.type === "read") {
          this.emit({
            kind: "note_read",
            convId: String(payload.conv_id),
            userId: String(payload.user_id ?? ""),
            readSeq: Number(payload.seq ?? 0),
          });
        }
        return;
      }
    }

    const p = this.pending.get(rid);
    if (p && p.expect === f.header.type) {
      clearTimeout(p.timer);
      this.pending.delete(rid);
      p.resolve(payload);
    }
  }

  private onFatal(err: Error): void {
    if (this.down) return;
    this.down = true;
    const wasOnline = this.authOk !== null;
    this.authOk = null;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    for (const [rid, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pending.delete(rid);
    }
    const t = this.transport;
    this.transport = null;
    if (t) t.close();
    if (wasOnline || this.state === "online") this.setState("offline");
    this.wakeWaiters();
  }

  private onClosed(reason: string): void {
    if (this.down) return; // 主动 close()/onFatal 已拆链,不再二次上报
    this.onFatal(new Error(`连接关闭:${reason}`));
  }

  /** 阻塞到连接断开或停止(start() 的循环节拍)。 */
  private waitDisconnected(): Promise<void> {
    if (!this.transport && !this.authOk) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.onlineWaiters.push(resolve);
    });
  }

  private wakeWaiters(): void {
    const ws = this.onlineWaiters;
    this.onlineWaiters = [];
    for (const w of ws) w();
  }

  /**
   * 声明"这个 refresh 值我要提交了":同一值只允许提交一次(结果未知也不许重放)。
   * 返回 false = 这个值已经提交过,调用方必须放弃并要求重新登录。
   * 同时持久化已提交摘要(spentRefreshHash)到凭证库，防止 F5 刷新后重放触发全端吊销。
   */
  async claimRefresh(token: string): Promise<boolean> {
    const h = sha256Hex(new TextEncoder().encode(token));
    if (this.spentRefresh.has(h)) return false;
    const stored = await this.creds.load();
    if (stored?.spentRefreshHash === h) {
      this.spentRefresh.add(h);
      return false;
    }
    this.spentRefresh.add(h);
    await this.creds.save({
      ...stored,
      deviceId: stored?.deviceId ?? this.opts.deviceId,
      refreshToken: stored?.refreshToken ?? token,
      spentRefreshHash: h,
    });
    return true;
  }

  /** 外部(HTTP 续期)换了新 access 后同步进来:HTTP 面读它,重连时的 AUTH 也要用它。 */
  applyAccessToken(access: string, expiresAt: string, refresh?: string): void {
    this.credentials = {
      ...this.credentials,
      accessToken: access,
      expiresAt,
      ...(refresh ? { refreshToken: refresh } : {}),
    };
    if (this.authOk) {
      this.authOk = { ...this.authOk, access_token: access, expires_at: expiresAt };
    }
  }

  private isFatalAuth(e: unknown): boolean {
    if (e instanceof NoCredentialsError || e instanceof RefreshReplayedError) return true;
    if (!(e instanceof ErrResponse)) return false;
    return (
      e.code === "ERR_TOKEN_REVOKED" ||
      e.code === "ERR_ACCOUNT_DISABLED" ||
      e.code === "ERR_DEVICE_MISMATCH" ||
      e.code === "ERR_VERSION_MISMATCH" ||
      e.code === "ERR_NOT_AUTHENTICATED"
    );
  }

  private policyOf(e: unknown): ErrPolicy {
    if (e instanceof ErrResponse) return policyFor(e.code, "frame");
    return { retryable: true, action: "retry_backoff" };
  }

  private backoffFor(attempt: number, e: unknown, _policy: ErrPolicy): number {
    if (e instanceof ErrResponse && typeof e.afterMs === "number") return Math.max(0, e.afterMs);
    return Math.min(8000, 300 * 2 ** Math.max(0, attempt));
  }

  private setState(s: ClientState): void {
    if (this.state === s) return;
    this.state = s;
    this.emit({ kind: "state", state: s });
  }

  private emit(ev: ClientEvent): void {
    try {
      this.opts.onEvent?.(ev);
    } catch {
      /* 宿主回调异常不影响引擎 */
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
