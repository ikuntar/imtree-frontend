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
  attempts: number;
  status: OutboxStatus;
  resolve: (v: SendOutcome) => void;
  reject: (e: Error) => void;
}

export class Outbox {
  private items: OutboxEntry[] = [];

  /** 入队并返回"发送结果"的 Promise(调用方 await 即可,不必关心重连)。 */
  add(convId: string, body: string, kind = "text", clientMsgId?: string): Promise<SendOutcome> {
    const id = clientMsgId ?? globalThis.crypto.randomUUID();
    return new Promise<SendOutcome>((resolve, reject) => {
      this.items.push({
        clientMsgId: id,
        convId,
        kind,
        body,
        attempts: 0,
        status: "queued",
        resolve,
        reject,
      });
    });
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
    }
  }

  ack(e: OutboxEntry, out: SendOutcome): void {
    e.status = "acked";
    this.remove(e);
    e.resolve(out);
  }

  fail(e: OutboxEntry, err: Error): void {
    e.status = "failed";
    this.remove(e);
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
  }
}
