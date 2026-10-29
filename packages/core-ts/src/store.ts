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
  /**
   * 本地已应用到的**会话变更计数**(`GET /v1/convs` 的 `rev`,第三批 #2)。
   * 与 meta.rev 比对即知"有没有编辑/撤回/改名/成员变动"要拉,不必重拉最近 N 条。
   */
  revCursor?: number;
}

/**
 * 会话元数据(来自 `GET /v1/convs`,与消息分开存):
 * 这是"会话列表"的数据源,消息表只管正文。
 */
export interface ConvMeta {
  conv_id: string;
  /** `p2p` | `grp`。 */
  type: string;
  /** 群名;p2p 恒为空串。 */
  name: string;
  /** 成员裸 user_id(服务端按角色排序)。 */
  members: string[];
  /** 各成员已读水位(`user_id → last_read_seq`),用于「对端已读」。 */
  members_read: Record<string, number>;
  /** 最后一条非墓碑消息时间(epoch **毫秒**;服务端字段,仅作分页序,本地排序另算)。 */
  updated_ts: number;
  /** 变更计数(编辑/撤回/改名/成员变动都会 +1);本地存它当"要不要拉 changes"的游标。 */
  rev?: number;
  /** 我在该会话的角色(v1 只有 owner/member)。 */
  myRole?: "owner" | "admin" | "member";
  /** 被管理员冻结(只读)。 */
  frozen?: boolean;
}

export interface Store {
  getConv(convId: string): ConvState | undefined;
  putConv(state: ConvState): void;
  /** 写入消息:新 seq 追加;已存在 seq 仅当带"更新语义"(edit/revoke 墓碑/更新 edited_at)时覆盖。 */
  putMessages(convId: string, msgs: StoredMessage[]): void;
  messages(convId: string, fromSeq?: number, toSeq?: number): StoredMessage[];
  /** 本地按"最后一条消息的 msg_ts(毫秒)+ seq"排序(不依赖服务端 updated_ts)。 */
  convOrder(): string[];
  /** 会话元数据(群名/成员/已读水位)。 */
  getMeta(convId: string): ConvMeta | undefined;
  putMeta(meta: ConvMeta): void;
  allMeta(): ConvMeta[];
  /** 快照(落盘/IndexedDB 持久化用)。 */
  snapshot(): StoreSnapshot;
  /** 从快照恢复(幂等:重复恢复同一快照结果一致)。 */
  restore(snap: StoreSnapshot): void;
}

export interface StoreSnapshot {
  version: 1;
  convs: ConvState[];
  messages: StoredMessage[];
  /** 会话元数据(snapshot v1 的增量字段;老快照没有此键 → 视为空)。 */
  metas?: ConvMeta[];
}

/** 带"更新语义"的判定:编辑/撤回是要覆盖既有行的,其余重复投递一律忽略。 */
export function isUpdate(kind: string, tombstone?: boolean): boolean {
  return kind === "edit" || kind === "revoke" || Boolean(tombstone);
}

/** 取出消息的编辑时刻(毫秒;没有则 0)。 */
function editedAt(m: StoredMessage): number {
  const v = m.head?.edited_at;
  return typeof v === "number" ? v : 0;
}

/**
 * 重复 seq 是否应当覆盖既有行。
 *
 * 背景(PLAN M1-④):补拉带回的"已被编辑的正文"其 `kind` 仍是原类型(`text`),
 * 只有 `head.edited_at` 变了。所以判定不能只看 kind:
 *  - 墓碑(revoke/tombstone)恒覆盖,且覆盖后不接受任何非墓碑回填(防僵尸复活);
 *  - 带 `head.edited_at` 且比本地大 → 覆盖(补拉拿回编辑后的正文);
 *  - 在线推送的 `kind=edit`(补丁)照旧覆盖。
 */
export function shouldApplyUpdate(prev: StoredMessage | undefined, next: StoredMessage): boolean {
  if (!prev) return true;
  const nextTomb = next.kind === "revoke" || Boolean(next.tombstone);
  const prevTomb = prev.kind === "revoke" || Boolean(prev.tombstone);
  if (nextTomb) return true;
  if (prevTomb) return false; // 墓碑是终态:不许旧正文复活
  if (next.kind === "edit") return true;
  return editedAt(next) > editedAt(prev);
}

export class MemoryStore implements Store {
  private convs = new Map<string, ConvState>();
  private metas = new Map<string, ConvMeta>();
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
      if (!shouldApplyUpdate(prev, m)) continue;
      if (!prev) {
        box.set(m.seq, m);
        continue;
      }
      if (m.kind === "revoke" || m.tombstone) {
        // 撤回 = 墓碑:清正文/附件,保留 seq 与发送者(游标照常越过)
        box.set(m.seq, { ...prev, kind: "revoke", body: undefined, head: undefined, tombstone: true });
      } else if (m.kind === "edit") {
        // 编辑是"补丁":改正文/head,消息类型仍是原文类型(显示层不把编辑当成一种消息)
        box.set(m.seq, {
          ...prev,
          body: m.body,
          head: { ...(prev.head ?? {}), ...(m.head ?? {}) },
        });
      } else {
        // 补拉带回的"已编辑正文":kind 仍是 text,但 edited_at 更新 → 整行覆盖正文
        box.set(m.seq, {
          ...prev,
          body: m.body,
          head: { ...(prev.head ?? {}), ...(m.head ?? {}) },
          msg_ts: m.msg_ts ?? prev.msg_ts,
        });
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
    const seen = new Set<string>();
    const rows = [...this.convs.values()].map((c) => {
      const list = this.messages(c.conv_id);
      const last = list.length > 0 ? list[list.length - 1] : undefined;
      return { id: c.conv_id, ts: last?.msg_ts ?? this.metas.get(c.conv_id)?.updated_ts ?? 0, seq: last?.seq ?? 0 };
    });
    for (const r of rows) seen.add(r.id);
    // 只有元数据、还没有消息的会话(刚被发现/刚建)也要出现在列表里
    for (const [id, meta] of this.metas) {
      if (seen.has(id)) continue;
      rows.push({ id, ts: meta.updated_ts ?? 0, seq: 0 });
    }
    rows.sort((a, b) => b.ts - a.ts || b.seq - a.seq || a.id.localeCompare(b.id));
    return rows.map((r) => r.id);
  }

  getMeta(convId: string): ConvMeta | undefined {
    return this.metas.get(convId);
  }

  putMeta(meta: ConvMeta): void {
    this.metas.set(meta.conv_id, meta);
  }

  allMeta(): ConvMeta[] {
    return [...this.metas.values()];
  }

  snapshot(): StoreSnapshot {
    const convs: ConvState[] = [...this.convs.values()];
    const messages: StoredMessage[] = [];
    for (const [convId, box] of this.msgs) {
      for (const m of box.values()) messages.push({ ...m, conv_id: m.conv_id || convId });
    }
    return { version: 1, convs, messages, metas: [...this.metas.values()] };
  }

  restore(snap: StoreSnapshot): void {
    if (!snap || snap.version !== 1) return;
    this.convs = new Map(snap.convs.map((c) => [c.conv_id, c]));
    this.metas = new Map((snap.metas ?? []).map((m) => [m.conv_id, m]));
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
