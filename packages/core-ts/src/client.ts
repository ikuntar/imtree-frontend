/**
 * client.ts:会话引擎(连接 / 鉴权 / 心跳 / 发消息幂等 / 补拉与空洞检测)。
 *
 * 设计要点:
 *  - 应答关联 = "帧型 + rid" 双键。后端投递帧曾沿用发送方 rid(2026-10-22 已修),
 *    双键仍然更稳:即使将来再出现碰撞,也不会把投递当应答。
 *  - 发消息唯一合法重试路径 = 同一 client_msg_id 重发(§4.2);因此 outbox 只重发不换 id。
 *  - 补拉游标只在"连续区间"上推进;发现空洞先二次补拉,仍在则报 ERR_SEQ_GAP 且不前进(§4.4)。
 *  - 心跳:PING 必须回 PONG 并回填 nonce/rid;间隔以 AUTH_OK 下发值为准,不硬编码。
 */

import { FrameError, FrameReader, Type, decodeJson, encodeJson } from "./frame.ts";
import type { Frame } from "./frame.ts";
import { policyFor } from "./errors.ts";
import type { ErrPolicy } from "./errors.ts";
import { MemoryStore } from "./store.ts";
import type { ConvState, Store, StoredMessage } from "./store.ts";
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

export interface SendResult {
  seq: number;
  status: "ok" | "duplicate";
  msgTs: number;
  /** 本次使用的幂等键;重试/续命(outbox)必须沿用同一个。 */
  clientMsgId: string;
}

export interface PullResult {
  convId: string;
  messages: StoredMessage[];
  maxSeq: number;
  hasMore: boolean;
  lastReadSeq?: number;
  members?: string[];
}

export interface ClientEvent {
  kind: "state" | "message" | "note_read" | "error";
  state?: "connecting" | "online" | "offline" | "auth_failed" | "closed";
  convId?: string;
  message?: StoredMessage;
  userId?: string;
  readSeq?: number;
  error?: Error;
}

export interface ClientOptions {
  transport: () => Promise<Transport>;
  deviceId: string;
  store?: Store;
  /** 事件回调:必须快速返回(引擎同步调用)。 */
  onEvent?: (ev: ClientEvent) => void;
  /** 单个请求的应答超时(毫秒)。 */
  ackTimeoutMs?: number;
  /** 发消息最大尝试次数(含首次)。 */
  maxSendAttempts?: number;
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
  private closedByUser = false;
  store: Store;

  constructor(opts: ClientOptions) {
    this.opts = opts;
    this.store = opts.store ?? new MemoryStore();
  }

  get auth(): AuthOk | null {
    return this.authOk;
  }

  /** 建立连接(transport 协商)→ 返回 session_id 前不鉴权。 */
  async connect(): Promise<void> {
    this.emit({ kind: "state", state: "connecting" });
    const t = await this.opts.transport();
    t.onData((f) => this.onFrame(f));
    t.onFatal((e) => this.onFatal(e));
    t.onClose((reason) => this.onClosed(reason));
    await t.connect();
    this.transport = t;
    this.reader = new FrameReader();
    this.closedByUser = false;
  }

  /** 口令登录;成功后启动心跳。 */
  async authPassword(username: string, password: string): Promise<AuthOk> {
    return this.authWith({
      proto_version: 1,
      method: "password",
      username,
      password,
      device_id: this.opts.deviceId,
    });
  }

  /** 用 refresh 续期(一次一换:新值由调用方持久化后再用)。 */
  async authRefresh(refreshToken: string): Promise<AuthOk> {
    return this.authWith({
      proto_version: 1,
      method: "access_token",
      token: refreshToken,
      device_id: this.opts.deviceId,
    });
  }

  private async authWith(payload: Record<string, unknown>): Promise<AuthOk> {
    const ok = (await this.request(Type.AUTH, payload, Type.AUTH_OK)) as unknown as AuthOk;
    this.authOk = ok;
    this.startHeartbeat(ok.heartbeat_interval || 15);
    this.emit({ kind: "state", state: "online" });
    return ok;
  }

  /** 发文本消息;断线/超时/限速都走"同 client_msg_id 重发"。 */
  async sendText(
    convId: string,
    body: string,
    kind = "text",
    opts: { clientMsgId?: string } = {},
  ): Promise<SendResult> {
    // 用 WebCrypto 的 UUID:浏览器与 Node 19+ 同源,避免把 core 绑到 node:crypto
    const clientMsgId = opts.clientMsgId ?? globalThis.crypto.randomUUID();
    const maxAttempts = this.opts.maxSendAttempts ?? 4;
    let attempt = 0;
    for (;;) {
      attempt++;
      const payload: Record<string, unknown> = {
        conv_id: convId,
        client_msg_id: clientMsgId,
        kind,
        body,
        ts_client: Date.now(),
      };
      try {
        const ack = await this.request(Type.MSG, payload, Type.MSG_ACK);
        const seq = Number(ack.seq);
        const msgTs = Number(ack.msg_ts);
        // 本地乐观落库:自己发的消息也要能立刻显示、并让游标/排序正确
        this.store.putMessages(convId, [
          { conv_id: convId, seq, sender_id: this.authOk?.user_id, kind, body, msg_ts: msgTs, client_msg_id: clientMsgId },
        ]);
        this.touchConv(convId, seq, msgTs);
        return { seq, status: (ack.status as "ok" | "duplicate") ?? "ok", msgTs, clientMsgId };
      } catch (e) {
        const policy = this.policyOf(e);
        const retryable = e instanceof FrameError ? true : policy.retryable;
        if (!retryable || attempt >= maxAttempts) throw e;
        await sleep(this.backoffFor(attempt, e, policy));
      }
    }
  }

  /** 补拉:分批直到 has_more=false;区间内必须连续,否则二次补拉、仍空洞则抛 SeqGapError。 */
  async pull(convId: string, sinceSeq: number, limit = 200): Promise<PullResult> {
    const conv = this.store.getConv(convId);
    let since = Math.max(sinceSeq, 0);
    const collected: StoredMessage[] = [];
    let maxSeq = conv?.maxSeq ?? 0;
    let lastReadSeq = conv?.lastReadSeq ?? 0;
    let members: string[] | undefined;
    let hasMore = false;
    let gaveGapRetry = false;

    for (;;) {
      const resp = await this.request(Type.PULL, { conv_id: convId, since_seq: since, limit }, Type.PULL_RESP, 20000);
      const raw = (resp.messages ?? []) as unknown as StoredMessage[];
      const batch = raw
        .map((m) => ({ ...m, conv_id: m.conv_id || convId }))
        .sort((a, b) => a.seq - b.seq);
      maxSeq = Number(resp.max_seq ?? maxSeq);
      if (typeof resp.last_read_seq === "number") lastReadSeq = resp.last_read_seq;
      if (Array.isArray(resp.members)) members = resp.members as string[];
      hasMore = Boolean(resp.has_more);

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
          continue; // 从最后连续处再补一次
        }
        this.writeConv(convId, since, maxSeq, lastReadSeq);
        throw new SeqGapError(convId, gapAt, gapGot);
      }
      if (!hasMore || batch.length === 0) break;
      gaveGapRetry = false;
    }

    this.writeConv(convId, since, maxSeq, lastReadSeq);
    return { convId, messages: collected, maxSeq, hasMore, lastReadSeq, members };
  }

  /** 推进自己在该会话的已读水位,并通知其他成员(NOTE read)。 */
  async markRead(convId: string, seq: number): Promise<void> {
    await this.request(Type.NOTE, { conv_id: convId, type: "read", seq }, Type.ACK, 10000);
    const c = this.store.getConv(convId);
    this.writeConv(convId, c?.cursor ?? 0, c?.maxSeq ?? seq, Math.max(seq, c?.lastReadSeq ?? 0));
  }

  close(): void {
    this.closedByUser = true;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    this.transport?.close();
    this.transport = null;
    for (const [rid, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(`连接关闭,请求 rid=${rid} 未完成`));
      this.pending.delete(rid);
    }
    this.emit({ kind: "state", state: "closed" });
  }

  // ---------------------------------------------------------------- 内部

  private writeConv(convId: string, cursor: number, maxSeq: number, lastReadSeq: number): void {
    const prev = this.store.getConv(convId);
    const next: ConvState = {
      conv_id: convId,
      cursor: Math.max(cursor, prev?.cursor ?? 0),
      maxSeq: Math.max(maxSeq, prev?.maxSeq ?? 0),
      lastReadSeq: Math.max(lastReadSeq, prev?.lastReadSeq ?? 0),
    };
    this.store.putConv(next);
  }

  private touchConv(convId: string, seq: number, msgTs: number): void {
    this.store.putConv({
      conv_id: convId,
      cursor: seq,
      maxSeq: Math.max(seq, this.store.getConv(convId)?.maxSeq ?? 0),
      lastReadSeq: this.store.getConv(convId)?.lastReadSeq ?? 0,
    });
    void msgTs;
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
      // 客户端也可主动 PING(服务端必须 PONG);用独立 rid 以免与业务应答混淆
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
        // JSON 非法 = 帧边界语义坏了,严格按协议断连重连
        this.onFatal(e as Error);
        return;
      }
    }
    const rid = f.header.rid;

    switch (f.header.type) {
      case Type.PING: {
        // 必须回 PONG,回填 nonce 且沿用 PING 的 rid
        this.transport?.send(encodeJson(Type.PONG, rid, { nonce: payload.nonce ?? "" })).catch(() => {});
        return;
      }
      case Type.PONG:
        return; // 服务端对客户端 PING 的应答;无业务语义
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
          this.close();
        }
        return;
      }
      case Type.MSG: {
        const m = payload as unknown as StoredMessage;
        m.conv_id = String(payload.conv_id);
        m.seq = Number(payload.seq);
        this.store.putMessages(m.conv_id, [m]);
        this.store.putConv({
          conv_id: m.conv_id,
          cursor: this.store.getConv(m.conv_id)?.cursor ?? 0,
          maxSeq: Math.max(m.seq, this.store.getConv(m.conv_id)?.maxSeq ?? 0),
          lastReadSeq: this.store.getConv(m.conv_id)?.lastReadSeq ?? 0,
        });
        this.emit({ kind: "message", convId: m.conv_id, message: m });
        return;
      }
      case Type.NOTE: {
        if (payload.type === "read") {
          this.emit({ kind: "note_read", convId: String(payload.conv_id), userId: String(payload.user_id ?? ""), readSeq: Number(payload.seq ?? 0) });
        }
        return;
      }
    }

    // 其余都是应答:按"帧型 + rid"双键交付
    const p = this.pending.get(rid);
    if (p && p.expect === f.header.type) {
      clearTimeout(p.timer);
      this.pending.delete(rid);
      p.resolve(payload);
      return;
    }
    // 未匹配的帧(未知类型/迟到应答)忽略并计数(§2.2 向前兼容)
  }

  private onFatal(err: Error): void {
    this.emit({ kind: "error", error: err });
    const wasOnline = this.authOk !== null;
    this.authOk = null;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    for (const [rid, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pending.delete(rid);
    }
    if (this.transport) {
      this.transport.close();
      this.transport = null;
    }
    this.emit({ kind: "state", state: wasOnline ? "offline" : "connecting" });
  }

  private onClosed(reason: string): void {
    if (this.closedByUser) return;
    this.onFatal(new Error(`连接关闭:${reason}`));
  }

  private policyOf(e: unknown): ErrPolicy {
    if (e instanceof ErrResponse) return policyFor(e.code, "frame");
    return { retryable: true, action: "retry_backoff" };
  }

  private backoffFor(attempt: number, e: unknown, _policy: ErrPolicy): number {
    if (e instanceof ErrResponse && typeof e.afterMs === "number") return Math.max(0, e.afterMs);
    return Math.min(8000, 300 * 2 ** (attempt - 1));
  }

  private emit(ev: ClientEvent): void {
    try {
      this.opts.onEvent?.(ev);
    } catch {
      /* 宿主回调异常不得影响引擎 */
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
