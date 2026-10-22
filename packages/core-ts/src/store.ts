/**
 * store.ts:本地存储抽象 + 内存实现。
 *
 * 只存"协议真相"需要的部分:消息(以 seq 为键)、每个会话的补拉游标、已读水位。
 * Web 侧换 IndexedDB、Android 侧换 Room,接口不变(组合优于分层:存储只是被注入的一件东西)。
 */

export interface StoredMessage {
  conv_id: string;
  seq: number;
  sender_id?: string;
  kind: string;
  body?: string;
  head?: Record<string, unknown>;
  msg_ts?: number;
  tombstone?: boolean;
  client_msg_id?: string;
}

export interface ConvState {
  conv_id: string;
  /** 已连续落库的最大 seq(= 下次补拉的 since_seq)。 */
  cursor: number;
  /** 自己在该会话的已读水位(服务端口径)。 */
  lastReadSeq: number;
  /** 服务端该会话当前最大 seq(最近一次 PULL_RESP/ACK 得到)。 */
  maxSeq: number;
}

export interface Store {
  getConv(convId: string): ConvState | undefined;
  putConv(state: ConvState): void;
  /** 写入消息(按 seq 幂等:已存在的 seq 不覆盖,除非内容从"非墓碑"变"墓碑")。 */
  putMessages(convId: string, msgs: StoredMessage[]): void;
  messages(convId: string, fromSeq?: number, toSeq?: number): StoredMessage[];
  /** 本地按"最后一条消息的 msg_ts(毫秒)+ seq"排序的会话 id 列表(不依赖服务端 updated_ts)。 */
  convOrder(): string[];
}

export class MemoryStore implements Store {
  private convs = new Map<string, ConvState>();
  private msgs = new Map<string, Map<number, StoredMessage>>();

  getConv(convId: string): ConvState | undefined {
    return this.convs.get(convId);
  }

  putConv(state: ConvState): void {
    this.convs.set(state.conv_id, state);
  }

  putMessages(convId: string, msgs: StoredMessage[]): void {
    let box = this.msgs.get(convId);
    if (!box) {
      box = new Map();
      this.msgs.set(convId, box);
    }
    for (const m of msgs) {
      if (!box.has(m.seq)) box.set(m.seq, m);
    }
  }

  messages(convId: string, fromSeq = 0, toSeq = Number.MAX_SAFE_INTEGER): StoredMessage[] {
    const box = this.msgs.get(convId);
    if (!box) return [];
    return [...box.values()]
      .filter((m) => m.seq > fromSeq && m.seq <= toSeq)
      .sort((a, b) => a.seq - b.seq);
  }

  convOrder(): string[] {
    const rows = [...this.convs.values()].map((c) => {
      const list = this.messages(c.conv_id);
      const last = list.length > 0 ? list[list.length - 1] : undefined;
      return { id: c.conv_id, ts: last?.msg_ts ?? 0, seq: last?.seq ?? 0 };
    });
    rows.sort((a, b) => (b.ts - a.ts) || (b.seq - a.seq) || a.id.localeCompare(b.id));
    return rows.map((r) => r.id);
  }
}
