/**
 * store-persist.ts:持久化存储(内存热缓存 + 写穿)。
 *
 * 设计(PLAN M1-③):
 *  - **读同步**:界面/引擎的读路径不能等 IO,所以内存 `MemoryStore` 是唯一读源;
 *  - **写穿**:每次写入登记脏键(会话游标 / 会话元数据 / 单条消息),在同一个
 *    microtask 里合并成一批写进后端(IndexedDB 或 MemoryKv)。**不做整库快照**
 *    (消息多了会慢,而且每次都重写全部数据);
 *  - **启动**:`open()` 先把分区读回内存再联网(界面首屏不白屏);
 *  - **失败**:写入失败只记账(`lastError`)并保留脏键,下一轮重试;不抛错打断消息处理
 *    (与 FileBackedStore 同策略)。凭证是例外——`KvCredentials.save` 必须抛错,
 *    因为"refresh 先落盘后使用"是硬规矩。
 */

import { MemoryStore } from "./store.ts";
import type { ConvMeta, ConvState, Store, StoreSnapshot, StoredMessage } from "./store.ts";
import type { KvBackend } from "./kv.ts";

export class PersistentStore implements Store {
  private inner: MemoryStore;
  private backend: KvBackend;
  private dirtyConvs = new Set<string>();
  private dirtyMetas = new Set<string>();
  private dirtyMsgs = new Set<string>();
  private flushQueued = false;
  private flushEpoch = 0;
  private closed = false;
  /** 最近一次落盘错误(宿主可读;不抛出)。 */
  lastError: Error | null = null;
  /** 是否已完成首次载入。 */
  hydrated = false;

  private constructor(backend: KvBackend) {
    this.backend = backend;
    this.inner = new MemoryStore();
  }

  /** 打开并把已有数据载回内存(失败则退化为纯内存,`lastError` 记录原因)。 */
  static async open(backend: KvBackend): Promise<PersistentStore> {
    const s = new PersistentStore(backend);
    try {
      const metas = await backend.entries("metas");
      for (const { value } of metas) s.inner.putMeta(value as ConvMeta);
      const convs = await backend.entries("convs");
      for (const { value } of convs) s.inner.putConv(value as ConvState);
      const msgs = await backend.entries("messages");
      const byConv = new Map<string, StoredMessage[]>();
      for (const { value } of msgs) {
        const m = value as StoredMessage;
        const list = byConv.get(m.conv_id) ?? [];
        list.push(m);
        byConv.set(m.conv_id, list);
      }
      for (const [convId, list] of byConv) s.inner.putMessages(convId, list);
      s.hydrated = true;
    } catch (e) {
      s.lastError = e instanceof Error ? e : new Error(String(e));
    }
    return s;
  }

  // ---------------------------------------------------------------- Store 读

  getConv(convId: string): ConvState | undefined {
    return this.inner.getConv(convId);
  }

  messages(convId: string, fromSeq?: number, toSeq?: number): StoredMessage[] {
    return this.inner.messages(convId, fromSeq, toSeq);
  }

  convOrder(): string[] {
    return this.inner.convOrder();
  }

  getMeta(convId: string): ConvMeta | undefined {
    return this.inner.getMeta(convId);
  }

  allMeta(): ConvMeta[] {
    return this.inner.allMeta();
  }

  searchMessages(query: string, opts?: { convId?: string; limit?: number }): Array<{ conv_id: string; msg: StoredMessage }> {
    return this.inner.searchMessages(query, opts);
  }

  snapshot(): StoreSnapshot {
    return this.inner.snapshot();
  }

  // ---------------------------------------------------------------- Store 写(写穿)

  putConv(state: ConvState): void {
    this.inner.putConv(state);
    this.dirtyConvs.add(state.conv_id);
    this.scheduleFlush();
  }

  putMeta(meta: ConvMeta): void {
    this.inner.putMeta(meta);
    this.dirtyMetas.add(meta.conv_id);
    this.scheduleFlush();
  }

  putMessages(convId: string, msgs: StoredMessage[]): void {
    this.inner.putMessages(convId, msgs);
    for (const m of msgs) {
      // 合并后的真实行(可能被撤回墓碑覆盖过)才是要落盘的
      const row = this.inner.messages(convId, m.seq - 1, m.seq)[0];
      if (row) this.dirtyMsgs.add(msgKey(convId, row.seq));
    }
    this.scheduleFlush();
  }

  restore(snap: StoreSnapshot): void {
    this.inner.restore(snap);
    for (const c of snap.convs) this.dirtyConvs.add(c.conv_id);
    for (const m of snap.metas ?? []) this.dirtyMetas.add(m.conv_id);
    for (const m of snap.messages) this.dirtyMsgs.add(msgKey(m.conv_id, m.seq));
    this.scheduleFlush();
  }

  // ---------------------------------------------------------------- 落盘

  /** 立即把脏数据写进后端;返回是否全部成功。 */
  async flush(): Promise<boolean> {
    if (this.closed) return true;
    const epoch = this.flushEpoch;
    const convs = [...this.dirtyConvs];
    const metas = [...this.dirtyMetas];
    const msgs = [...this.dirtyMsgs];
    this.dirtyConvs.clear();
    this.dirtyMetas.clear();
    this.dirtyMsgs.clear();
    try {
      for (const id of convs) {
        if (epoch !== this.flushEpoch) return true;
        const v = this.inner.getConv(id);
        if (v) await this.backend.put("convs", id, v);
      }
      for (const id of metas) {
        if (epoch !== this.flushEpoch) return true;
        const v = this.inner.getMeta(id);
        if (v) await this.backend.put("metas", id, v);
      }
      for (const key of msgs) {
        if (epoch !== this.flushEpoch) return true;
        const [convId, seqStr] = splitKey(key);
        const row = this.inner.messages(convId, Number(seqStr) - 1, Number(seqStr))[0];
        if (row) await this.backend.put("messages", key, row);
      }
      if (epoch === this.flushEpoch) this.lastError = null;
      return true;
    } catch (e) {
      if (epoch !== this.flushEpoch) return true;
      this.lastError = e instanceof Error ? e : new Error(String(e));
      // 写失败的键重新置脏,下一轮再试(不丢数据)
      for (const id of convs) this.dirtyConvs.add(id);
      for (const id of metas) this.dirtyMetas.add(id);
      for (const key of msgs) this.dirtyMsgs.add(key);
      return false;
    }
  }

  /** 清空内存缓存与持久化消息/会话分区(登出或切换账号时用)。 */
  async clearAll(): Promise<void> {
    // 递增 epoch 使在途或已排队的 flush 失效,防止把旧数据写回刚清空的库
    this.flushEpoch++;
    this.flushQueued = false;
    this.dirtyConvs.clear();
    this.dirtyMetas.clear();
    this.dirtyMsgs.clear();
    this.inner = new MemoryStore();
    this.lastError = null;
    await this.backend.clear("convs");
    await this.backend.clear("metas");
    await this.backend.clear("messages");
  }

  /** 关闭:等一次落盘。 */
  async close(): Promise<void> {
    await this.flush();
    this.closed = true;
  }

  private scheduleFlush(): void {
    if (this.flushQueued || this.closed) return;
    this.flushQueued = true;
    const epoch = this.flushEpoch;
    queueMicrotask(() => {
      this.flushQueued = false;
      if (epoch !== this.flushEpoch) return;
      void this.flush();
    });
  }
}

/** 消息键:`${conv_id}|${seq}`(IndexedDB 里按字符串键存,前缀可扫)。 */
export function msgKey(convId: string, seq: number): string {
  return `${convId}|${seq}`;
}

function splitKey(key: string): [string, string] {
  const i = key.lastIndexOf("|");
  return [key.slice(0, i), key.slice(i + 1)];
}
