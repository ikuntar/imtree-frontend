/**
 * outbox-persist.ts:发送队列持久化(M1-③)。
 *
 * 解决的问题:现在队列只在内存里,刷新页面/杀进程就丢待发消息。
 * 做法:队列每次变化(`add/ack/fail/requeue/closeAll`)整份写入键值后端(条目很少),
 * 启动时读回并**用原 client_msg_id 重新入队**——服务端按 client_msg_id 幂等,
 * 这是唯一合法的重发路径(重发不会产生重复消息)。
 */

import type { Outbox, PersistedOutboxEntry } from "./outbox.ts";
import type { KvBackend } from "./kv.ts";

export class OutboxPersistence {
  private kv: KvBackend;
  private key: string;
  /** 最近一次落盘错误(宿主可读;不抛出,发送优先)。 */
  lastError: Error | null = null;

  constructor(kv: KvBackend, key = "outbox") {
    this.kv = kv;
    this.key = key;
  }

  /** 读回上次未发完的队列(按原顺序、原 client_msg_id 入队)。返回恢复的条数。 */
  async restore(outbox: Outbox): Promise<number> {
    let entries: PersistedOutboxEntry[] = [];
    try {
      const raw = await this.kv.get("kv", this.key);
      if (Array.isArray(raw)) entries = raw as PersistedOutboxEntry[];
    } catch (e) {
      this.lastError = e instanceof Error ? e : new Error(String(e));
      return 0;
    }
    if (entries.length === 0) return 0;
    // 恢复的 Promise 无人 await:吞掉拒绝,避免 unhandledRejection
    for (const p of outbox.restore(entries)) p.catch(() => {});
    return entries.length;
  }

  /** 挂上变更订阅:队列一变就落盘(合并写入由键值后端自己保证顺序)。 */
  attach(outbox: Outbox): void {
    outbox.onChange = (entries) => {
      void this.kv
        .put("kv", this.key, entries)
        .then(() => {
          this.lastError = null;
        })
        .catch((e: unknown) => {
          this.lastError = e instanceof Error ? e : new Error(String(e));
        });
    };
  }

  /** 清空持久化队列(登出/换账号时)。 */
  async clear(): Promise<void> {
    await this.kv.delete("kv", this.key);
  }
}
