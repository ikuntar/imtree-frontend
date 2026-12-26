/**
 * convs.ts:会话同步服务(M1-⑤)。
 *
 * 职责:
 *  - `sync()` 拉 `GET /v1/convs`(limit/offset 分页)**合并进本地**(群名、成员、
 *    各成员已读水位、服务端 seq 水位),不覆盖本地补拉游标;
 *  - `list()` 给界面用的会话列表:本地排序(**最后一条消息 msg_ts + seq**,
 *    不用服务端 `updated_ts`——它只有秒精度会抖)+ 未读 = `max_seq − last_read_seq`;
 *  - 用户名目录缓存(`GET /v1/users?ids=` 批量 ≤100,带缓存):
 *    消息里 `sender_id` 是 principal(`user:u-x`),`/v1/users` 只认裸 id,这里统一归一。
 *
 * 服务端不推会话事件(产品非目标):新会话靠"打开列表 / 重连后重拉"发现。
 */

import type { ConvMeta, StoredMessage, Store } from "./store.ts";
import type { ImtreeHttp } from "./http.ts";
import { bareUserId } from "./user.ts";

/** 会话列表项(界面直接渲染这个)。 */
export interface ConvListItem {
  convId: string;
  type: string;
  /** 群名;p2p 为空串(界面显示对端用户名)。 */
  name: string;
  /** 成员裸 id 列表。 */
  members: string[];
  /** 成员角色映射(user_id → owner|admin|member)。 */
  membersRoles?: Record<string, "owner" | "admin" | "member">;
  /** 我在该会话的角色(第三批 #5)。 */
  myRole: "owner" | "admin" | "member";
  /** 被管理员冻结(只读):发新消息/加人/踢人/改名会被拒,撤回仍可(消息不可编辑)。 */
  frozen: boolean;
  /** 会话变更计数(第三批 #2):撤回/改名/成员变动都会 +1(编辑已移除);与本地游标比对决定是否要拉 changes。 */
  rev: number;
  /** 未读条数 = max_seq − last_read_seq(服务端不另设未读接口)。 */
  unread: number;
  maxSeq: number;
  lastReadSeq: number;
  /** 对端已读水位(p2p 才有)。 */
  peerReadSeq?: number;
  /** 最后一条消息(本地排序依据来自它的 msg_ts)。 */
  lastMessage?: StoredMessage;
}

export interface ConvDirectoryOptions {
  http: ImtreeHttp;
  store: Store;
  /** 当前登录用户的裸 id(算 p2p 对端已读用)。 */
  selfId?: string;
  /** 单页大小(sync 内部分页),默认 100。 */
  pageSize?: number;
}

export class ConvDirectory {
  private http: ImtreeHttp;
  private store: Store;
  private pageSize: number;
  private names = new Map<string, string>();
  selfId: string | undefined;

  constructor(opts: ConvDirectoryOptions) {
    this.http = opts.http;
    this.store = opts.store;
    this.selfId = opts.selfId;
    this.pageSize = opts.pageSize ?? 100;
  }

  /**
   * 全量同步(分页直到 has_more=false),把元数据合并进本地。
   * 返回本次看到的会话元数据。**不动** conv.cursor(补拉游标由补拉自己推进)。
   */
  async sync(): Promise<ConvMeta[]> {
    const out: ConvMeta[] = [];
    for (let offset = 0; ; ) {
      const page = await this.http.convs(this.pageSize, offset);
      const rows = page.convs ?? [];
      for (const r of rows) {
        const meta: ConvMeta = {
          conv_id: r.conv_id,
          type: r.type,
          name: r.name ?? "",
          members: (r.members ?? []).map(bareUserId),
          members_roles: normalizeRoles((r as { members_roles?: Record<string, string> }).members_roles),
          members_read: normalizeReads(r.members_read),
          updated_ts: Number(r.updated_ts ?? 0),
          rev: Number((r as { rev?: number }).rev ?? 0),
          myRole: ((r as { my_role?: string }).my_role ?? "member") as ConvMeta["myRole"],
          frozen: Boolean((r as { frozen?: boolean }).frozen),
        };
        this.store.putMeta(meta);
        // 服务端水位只升不降;本地游标(cursor)保守取自身
        const prev = this.store.getConv(r.conv_id);
        this.store.putConv({
          conv_id: r.conv_id,
          cursor: prev?.cursor ?? 0,
          maxSeq: Math.max(Number(r.max_seq ?? 0), prev?.maxSeq ?? 0),
          lastReadSeq: Math.max(Number(r.last_read_seq ?? 0), prev?.lastReadSeq ?? 0),
          // 变更游标必须原样带过:丢了它 = 每次刷列表都把"已应用到的 rev"清空,
          // 于是 syncChanges 永远以为是第一次见 → 永远从 rev 对齐、一条 changes 也不拉。
          revCursor: prev?.revCursor,
        });
        out.push(meta);
      }
      if (!page.has_more || rows.length === 0) break;
      if (this.pageSize >= 500) break; // 一次拉完时不必再翻(offset 翻页期间排序会变)
      offset += rows.length;
    }
    return out;
  }

  /** 会话列表(本地排序 + 未读 + 对端已读 + 最后一条消息)。 */
  list(): ConvListItem[] {
    const order = this.store.convOrder();
    const items: ConvListItem[] = [];
    for (const id of order) {
      const meta = this.store.getMeta(id);
      const state = this.store.getConv(id);
      if (!meta && !state) continue;
      const msgs = this.store.messages(id);
      const last = msgs.length > 0 ? msgs[msgs.length - 1] : undefined;
      const maxSeq = state?.maxSeq ?? 0;
      const lastReadSeq = state?.lastReadSeq ?? 0;
      const members = meta?.members ?? [];
      let peerReadSeq: number | undefined;
      if (meta?.type === "p2p" && this.selfId) {
        const peer = members.find((m) => m !== this.selfId);
        if (peer) peerReadSeq = meta.members_read[peer] ?? 0;
      }
      items.push({
        convId: id,
        type: meta?.type ?? "p2p",
        name: meta?.name ?? "",
        members,
        membersRoles: meta?.members_roles,
        myRole: meta?.myRole ?? "member",
        frozen: Boolean(meta?.frozen),
        rev: meta?.rev ?? 0,
        unread: Math.max(0, maxSeq - lastReadSeq),
        maxSeq,
        lastReadSeq,
        peerReadSeq,
        lastMessage: last,
      });
    }
    return items;
  }

  unread(convId: string): number {
    const state = this.store.getConv(convId);
    return Math.max(0, (state?.maxSeq ?? 0) - (state?.lastReadSeq ?? 0));
  }

  /** 导出当前缓存的 user_id → name 映射(持久化用)。 */
  exportNames(): Record<string, string> {
    return Object.fromEntries(this.names);
  }

  /** 恢复持久化缓存的 user_id → name 映射(离线冷启动用)。 */
  hydrateNames(raw: Record<string, string> | undefined): void {
    if (!raw) return;
    for (const [k, v] of Object.entries(raw)) {
      if (k && typeof v === "string" && v) this.names.set(bareUserId(k), v);
    }
  }

  /** 单个用户名(缓存命中直接返回;未命中返回 undefined,由界面触发 resolveNames)。 */
  nameOf(userId: string): string | undefined {
    return this.names.get(bareUserId(userId));
  }

  /** 批量解析用户名(≤100/次,已缓存的跳过);返回本次补到的映射。 */
  async resolveNames(userIds: string[]): Promise<Record<string, string>> {
    const pending = [...new Set(userIds.map(bareUserId))].filter((id) => id && !this.names.has(id));
    const got: Record<string, string> = {};
    for (let i = 0; i < pending.length; i += 100) {
      const chunk = pending.slice(i, i + 100);
      if (chunk.length === 0) continue;
      const res = await this.http.users({ ids: chunk });
      for (const u of res.users ?? []) {
        const id = bareUserId(u.user_id);
        this.names.set(id, u.name);
        got[id] = u.name;
      }
    }
    return got;
  }

  /**
   * 保证给定会话里所有成员名都已解析(界面渲染会话列表前调用一次)。
   * 返回 userId → name(含缓存)。
   */
  async resolveConvMembers(convIds?: string[]): Promise<Record<string, string>> {
    const ids: string[] = [];
    const metas = convIds ? convIds.map((id) => this.store.getMeta(id)).filter(Boolean) : this.store.allMeta();
    for (const meta of metas as ConvMeta[]) {
      for (const m of meta.members) if (!this.names.has(m)) ids.push(m);
    }
    const fetched = await this.resolveNames(ids);
    return { ...Object.fromEntries(this.names), ...fetched };
  }
}

/** 已读水位表的键归一为裸 id(老数据可能带 principal 形态)。 */
function normalizeReads(raw: Record<string, number> | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw ?? {})) {
    out[bareUserId(k)] = Number(v);
  }
  return out;
}

function normalizeRoles(raw: Record<string, string> | undefined): Record<string, "owner" | "admin" | "member"> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const out: Record<string, "owner" | "admin" | "member"> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === "owner" || v === "admin" || v === "member") {
      out[bareUserId(k)] = v;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
