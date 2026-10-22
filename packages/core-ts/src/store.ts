/**
 * store.ts:本地存储抽象 + 内存实现 + 快照序列化。
 *
 * 只存"协议真相"需要的部分:消息(以 seq 为键)、每个会话的补拉游标、已读水位。
 *
 * 两条硬语义:
 *  1. **seq 是唯一键**:同 seq 重复投递必须幂等(不产生第二行);
 *  2. **原地更新**:编辑(kind=edit)/撤回(墓碑)都是对既有 seq 的更新,不新增行、不占新 seq
 *     (§4.3 单真相系统的红利)。因此 putMessages 对已存在的 seq 只在"带更新语义"时覆盖。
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
  /** 服务端该会话当前最大 seq。 */
  maxSeq: number;
}

export interface Store {
  getConv(convId: string): ConvState | undefined;
  putConv(state: ConvState): void;
  /** 写入消息:新 seq 追加;已存在 seq 仅当带"更新语义"(edit/revoke 墓碑)时覆盖。 */
  putMessages(convId: string, msgs: StoredMessage[]): void;
  messages(convId: string, fromSeq?: number, toSeq?: number): StoredMessage[];
  /** 本地按"最后一条消息的 msg_ts(毫秒)+ seq"排序(不依赖服务端 updated_ts)。 */
  convOrder(): string[];
  /** 快照(落盘/IndexedDB 持久化用)。 */
  snapshot(): StoreSnapshot;
  /** 从快照恢复(幂等:重复恢复同一快照结果一致)。 */
  restore(snap: StoreSnapshot): void;
}

export interface StoreSnapshot {
  version: 1;
  convs: ConvState[];
  messages: StoredMessage[];
}

/** 带"更新语义"的判定:编辑/撤回是要覆盖既有行的,其余重复投递一律忽略。 */
export function isUpdate(kind: string, tombstone?: boolean): boolean {
  return kind === "edit" || kind === "revoke" || Boolean(tombstone);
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
      const prev = box.get(m.seq);
      if (!prev) {
        box.set(m.seq, m);
        continue;
      }
      if (m.kind === "edit") {
        // 编辑是"补丁":改正文/head,消息类型仍是原文类型(显示层不把编辑当成一种消息)
        box.set(m.seq, {
          ...prev,
          body: m.body,
          head: { ...(prev.head ?? {}), ...(m.head ?? {}) },
        });
      } else if (m.kind === "revoke" || m.tombstone) {
        // 撤回 = 墓碑:清正文/附件,保留 seq 与发送者(游标照常越过)
        box.set(m.seq, { ...prev, kind: "revoke", body: undefined, head: undefined, tombstone: true });
      }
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
    rows.sort((a, b) => b.ts - a.ts || b.seq - a.seq || a.id.localeCompare(b.id));
    return rows.map((r) => r.id);
  }

  snapshot(): StoreSnapshot {
    const convs: ConvState[] = [...this.convs.values()];
    const messages: StoredMessage[] = [];
    for (const [convId, box] of this.msgs) {
      for (const m of box.values()) messages.push({ ...m, conv_id: m.conv_id || convId });
    }
    return { version: 1, convs, messages };
  }

  restore(snap: StoreSnapshot): void {
    if (!snap || snap.version !== 1) return;
    this.convs = new Map(snap.convs.map((c) => [c.conv_id, c]));
    this.msgs = new Map();
    for (const m of snap.messages) {
      let box = this.msgs.get(m.conv_id);
      if (!box) {
        box = new Map();
        this.msgs.set(m.conv_id, box);
      }
      box.set(m.seq, m);
    }
  }
}
