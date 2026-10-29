/**
 * outbox.ts:发送队列(断网不丢,联网自动补发)。
 *
 * 规矩(DESIGN §2 / PROTOCOL §4.2):
 *  - 每条待发消息在入队时就固定 client_msg_id;之后**任何重发都用同一个**,
 *    这是唯一合法的重试路径(服务端靠它幂等,重复投递返回原 seq);
 *  - 队列在内存里按入队顺序(FIFO)发送,同一会话内因此保持用户点击顺序;
 *  - 失败分两类:可重试(留在队列里退避后重发)与需人工(标记 failed 并交还调用方)。
 */

export type OutboxStatus = "queued" | "sending" | "acked" | "failed";

export interface SendOutcome {
  seq: number;
  status: "ok" | "duplicate";
  msgTs: number;
  clientMsgId: string;
}

export interface OutboxEntry {
  clientMsgId: string;
  convId: string;
  kind: string;
  body: string;
  /** 附加头(附件/引用回复等):随 MSG 帧原样上送,并随队列一起持久化。 */
  head?: Record<string, unknown>;
  attempts: number;
  status: OutboxStatus;
  resolve: (v: SendOutcome) => void;
  reject: (e: Error) => void;
}

/** 可持久化的队列条目(不含 Promise;用于刷新页面/重启后继续补发)。 */
export interface PersistedOutboxEntry {
  clientMsgId: string;
  convId: string;
  kind: string;
  body: string;
  head?: Record<string, unknown>;
  attempts: number;
}

export class Outbox {
  private items: OutboxEntry[] = [];
  /** 队列变更回调(宿主接持久化:一有入队/出队就把队列写到 IndexedDB)。 */
  onChange: ((entries: PersistedOutboxEntry[]) => void) | undefined;

  /** 入队并返回"发送结果"的 Promise(调用方 await 即可,不必关心重连)。 */
  add(
    convId: string,
    body: string,
    kind = "text",
    clientMsgId?: string,
    head?: Record<string, unknown>,
  ): Promise<SendOutcome> {
    const id = clientMsgId ?? globalThis.crypto.randomUUID();
    return new Promise<SendOutcome>((resolve, reject) => {
      this.items.push({
        clientMsgId: id,
        convId,
        kind,
        body,
        head,
        attempts: 0,
        status: "queued",
        resolve,
        reject,
      });
      this.notify();
    });
  }

  /**
   * 从持久化条目恢复队列(同 client_msg_id 重发是唯一合法重试路径)。
   * 返回的 Promise 由调用方决定是否等待;恢复项与原条目无差别。
   */
  restore(entries: PersistedOutboxEntry[]): Promise<SendOutcome>[] {
    const out: Promise<SendOutcome>[] = [];
    for (const e of entries) {
      const p = this.add(e.convId, e.body, e.kind, e.clientMsgId, e.head);
      const mine = this.items.find((x) => x.clientMsgId === e.clientMsgId);
      if (mine) mine.attempts = e.attempts;
      out.push(p);
    }
    return out;
  }

  /** 当前待发/在途条目的持久化形态。 */
  persisted(): PersistedOutboxEntry[] {
    return this.items
      .filter((e) => e.status === "queued" || e.status === "sending")
      .map((e) => ({
        clientMsgId: e.clientMsgId,
        convId: e.convId,
        kind: e.kind,
        body: e.body,
        head: e.head,
        attempts: e.attempts,
      }));
  }

  private notify(): void {
    try {
      this.onChange?.(this.persisted());
    } catch {
      /* 持久化失败不能影响发送 */
    }
  }

  /** 取下一条待发(标记 sending);没有则返回 undefined。 */
  next(): OutboxEntry | undefined {
    const e = this.items.find((x) => x.status === "queued");
    if (e) e.status = "sending";
    return e;
  }

  /** 连接断了:在途的一条退回队列(仍用同一 client_msg_id)。 */
  requeue(e: OutboxEntry): void {
    if (e.status === "sending" || e.status === "queued") {
      e.attempts++;
      e.status = "queued";
      this.notify();
    }
  }

  ack(e: OutboxEntry, out: SendOutcome): void {
    e.status = "acked";
    this.remove(e);
    this.notify();
    e.resolve(out);
  }

  fail(e: OutboxEntry, err: Error): void {
    e.status = "failed";
    this.remove(e);
    this.notify();
    e.reject(err);
  }

  private remove(e: OutboxEntry): void {
    const i = this.items.indexOf(e);
    if (i >= 0) this.items.splice(i, 1);
  }

  /** 待发/在途条数(界面"待发送 N 条"用)。 */
  get pending(): number {
    return this.items.filter((e) => e.status === "queued" || e.status === "sending").length;
  }

  /** 断开时清点在途与待发(用于日志/测试)。 */
  snapshot(): Array<{ clientMsgId: string; convId: string; status: OutboxStatus; attempts: number }> {
    return this.items.map((e) => ({
      clientMsgId: e.clientMsgId,
      convId: e.convId,
      status: e.status,
      attempts: e.attempts,
    }));
  }

  /** 彻底关闭:所有未完成条目以错误结束(不允许悬挂的 Promise)。 */
  closeAll(err: Error): void {
    for (const e of [...this.items]) {
      e.status = "failed";
      this.remove(e);
      e.reject(err);
    }
    this.notify();
  }
}
