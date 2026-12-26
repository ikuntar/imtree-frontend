/**
 * stores/chat.svelte.ts:聊天领域 store(会话列表/消息发送/群管理/撤回)。
 *
 * 从 state.svelte.ts 拆出;AppState 门面保持 app.convs / app.send() 等 API 不变。
 * boot/login/连接生命周期仍留在 AppState(它们装配 svc 并驱动本 store)。
 */
import type { UiConv, UiMessage } from "../demo.ts";
import { unreadOf } from "../demo.ts";
import type { AppState } from "../state.svelte.ts";
import { friendlyGroupError } from "./errors.ts";
import { toUiMessage } from "./mappers.ts";

function sortMessages(list: UiMessage[]): UiMessage[] {
  return list.sort((a, b) => {
    const aConf = a.seq > 0;
    const bConf = b.seq > 0;
    if (aConf && bConf) return a.seq - b.seq;
    if (aConf !== bConf) return aConf ? -1 : 1;
    return a.ts - b.ts;
  });
}

function mergeConfirmedWithPending(confirmed: UiMessage[], existing: UiMessage[]): UiMessage[] {
  const confirmedCids = new Set(confirmed.map((m) => m.clientMsgId).filter(Boolean));
  const pending = existing.filter(
    (m) => (m.state === "queued" || m.state === "failed") && (!m.clientMsgId || !confirmedCids.has(m.clientMsgId)),
  );
  return sortMessages([...confirmed, ...pending]);
}

export class ChatStore {
  private app: AppState;

  constructor(app: AppState) {
    this.app = app;
  }

  convs = $state<UiConv[]>([]);
  activeId = $state<string | null>(null);
  /** 会话首次打开时捕获的「以下为新消息」分隔线 seq。 */
  unreadDividerSeq = $state<Record<string, number>>({});
  /** 新建对话时的用户搜索结果(裸 id + 名字)。 */
  searchResults = $state<Array<{ userId: string; name: string }>>([]);
  searching = $state(false);
  get active(): UiConv | undefined {
    return this.convs.find((c) => c.id === this.activeId);
  }

  /** 发送者/用户的展示名:自己=我,其次用户目录,最后才退回裸 id。 */
  displayName(senderId: string): string {
    const bare = (senderId ?? "").replace(/^user:/, "");
    if (!bare) return "未知用户";
    if (bare === this.app.meId || (this.app.demo && bare === "u-me")) return "我";
    const hit = this.app.svc?.userName(bare);
    if (hit) return hit;
    if (this.app.demo) {
      const demoNames: Record<string, string> = { "u-chen": "陈墨", "u-lin": "林一", "u-bob": "bob", "u-sys": "告警机器人" };
      if (demoNames[bare]) return demoNames[bare]!;
    }
    return bare;
  }

  get unreadTotal(): number {
    return this.convs.reduce((n, c) => n + unreadOf(c), 0);
  }

  /** 待发队列 = 各会话里还没 ACK 的消息(投递账本与"待发"气泡共用同一个来源)。 */
  get pending(): UiMessage[] {
    return this.convs.flatMap((c) => c.messages.filter((m) => m.state === "queued"));
  }

  get pendingCount(): number {
    return this.pending.length;
  }
  select(id: string): void {
    this.activeId = id;
    if (this.app.convRes.convId && this.app.convRes.convId !== id) {
      this.app.convRes = { convId: "", services: [], shares: [], loading: false };
    }
    const conv = this.convs.find((c) => c.id === id);
    if (!conv) return;
    if (unreadOf(conv) > 0) {
      const firstUnread = conv.messages.find((m) => !m.mine && !m.tombstone && m.seq > conv.readSeq);
      if (firstUnread && firstUnread.seq > 0) {
        this.unreadDividerSeq = { ...this.unreadDividerSeq, [id]: firstUnread.seq };
      }
    } else if (this.unreadDividerSeq[id]) {
      const next = { ...this.unreadDividerSeq };
      delete next[id];
      this.unreadDividerSeq = next;
    }
    const last = [...conv.messages].reverse().find((m) => m.seq > 0);
    if (last && last.seq > conv.readSeq) conv.readSeq = last.seq;
    if (this.app.svc && last) void this.app.svc.markRead(id, last.seq).catch(() => {});
    if (this.app.svc) {
      void this.app.svc
        .openConv(id)
        .then((msgs) => {
          // 期间列表可能已刷新(conv 对象被换掉):重新按 id 取,别改到旧对象上
          const cur = this.convs.find((c) => c.id === id);
          if (cur) {
            const confirmed = msgs.map((m) => toUiMessage(m, this.app.svc?.self?.userId ?? ""));
            cur.messages = mergeConfirmedWithPending(confirmed, cur.messages);
          }
        })
        .catch((e: unknown) => {
          this.app.error = e instanceof Error ? e.message : String(e);
        });
    }
  }

  async send(body: string, head?: Record<string, unknown>): Promise<void> {
    const conv = this.active;
    const text = body.trim();
    if (!conv || !text) return;
    if (this.unreadDividerSeq[conv.id]) {
      const next = { ...this.unreadDividerSeq };
      delete next[conv.id];
      this.unreadDividerSeq = next;
    }
    const ts = Date.now();
    const headReply = typeof head?.reply === "number" ? head.reply : undefined;
    const headReplySender = typeof head?.reply_sender === "string" ? head.reply_sender : undefined;
    const headReplySnippet = typeof head?.reply_snippet === "string" ? head.reply_snippet : undefined;
    const headMentions = Array.isArray(head?.mentions) ? head.mentions.map((x) => String(x)) : undefined;

    if (!this.app.svc) {
      const seq = (conv.messages[conv.messages.length - 1]?.seq ?? 0) + 1;
      const mine: UiMessage = {
        id: `local-${ts}`,
        seq,
        senderId: "u-me",
        mine: true,
        body: text,
        ts,
        state: this.app.connection === "online" ? "sent" : "queued",
        attempts: 0,
        ...(headReply ? { reply: headReply } : {}),
        ...(headReplySender ? { replySender: headReplySender } : {}),
        ...(headReplySnippet ? { replySnippet: headReplySnippet } : {}),
        ...(headMentions?.length ? { mentions: headMentions } : {}),
      };
      conv.messages.push(mine);
      conv.readSeq = Math.max(conv.readSeq, seq);
      return;
    }

    const clientMsgId = crypto.randomUUID();
    const localId = `local-${clientMsgId}`;
    const local: UiMessage = {
      id: localId,
      seq: 0,
      clientMsgId,
      senderId: this.app.svc.self?.userId ?? "me",
      mine: true,
      body: text,
      ts,
      state: "queued",
      attempts: 0,
      ...(headReply ? { reply: headReply } : {}),
      ...(headReplySender ? { replySender: headReplySender } : {}),
      ...(headReplySnippet ? { replySnippet: headReplySnippet } : {}),
      ...(headMentions?.length ? { mentions: headMentions } : {}),
    };
    conv.messages = sortMessages([...conv.messages, local]);
    try {
      const out = await this.app.svc.sendText(conv.id, text, { clientMsgId, head });
      // 若实时推送已写入同 seq，则移除本地占位；否则原地更新为服务端 seq/时间
      const dupExists = conv.messages.some((m) => m.id !== localId && m.seq === out.seq);
      if (dupExists) {
        conv.messages = conv.messages.filter((m) => m.id !== localId);
      } else {
        conv.messages = sortMessages(
          conv.messages.map((m) =>
            m.id === localId ? { ...m, id: `${conv.id}-${out.seq}`, seq: out.seq, ts: out.msgTs, state: "sent" as const } : m,
          ),
        );
      }
    } catch (e) {
      conv.messages = conv.messages.map((m) => (m.id === localId ? { ...m, state: "failed" as const } : m));
      this.app.error = e instanceof Error ? e.message : String(e);
    }
  }

  /** 重拉当前会话的消息(登录/重连/列表刷新后调用)。 */
  async reloadActive(): Promise<void> {
    const id = this.activeId;
    if (!id || !this.app.svc) return;
    try {
      const msgs = await this.app.svc.openConv(id);
      const conv = this.convs.find((c) => c.id === id);
      if (!conv) return;
      const confirmed = msgs.map((m) => toUiMessage(m, this.app.svc?.self?.userId ?? ""));
      conv.messages = mergeConfirmedWithPending(confirmed, conv.messages);
    } catch (e) {
      this.app.error = e instanceof Error ? e.message : String(e);
    }
  }

  // ---------------------------------------------------------------- 新建 / 群管理 / 撤回

  /** 找人(真链走 /v1/users?q=;demo 里给一份固定名单,便于看界面)。 */
  async search(q: string): Promise<void> {
    const key = q.trim();
    if (!key) {
      this.searchResults = [];
      return;
    }
    this.searching = true;
    try {
      if (this.app.svc) {
        this.searchResults = await this.app.svc.searchUsers(key);
      } else {
        const pool = [
          { userId: "u-chen", name: "陈墨" },
          { userId: "u-lin", name: "林一" },
          { userId: "u-bob", name: "bob" },
          { userId: "u-sys", name: "告警机器人" },
        ];
        this.searchResults = pool.filter((u) => u.name.toLowerCase().includes(key.toLowerCase()));
      }
    } catch (e) {
      this.app.error = e instanceof Error ? e.message : String(e);
    } finally {
      this.searching = false;
    }
  }

  /** 新建/打开与某人的单聊(p2p 同两人幂等,服务端会返回既有会话)。 */
  async startP2P(otherUserId: string): Promise<void> {
    try {
      if (this.app.svc) {
        const id = await this.app.svc.createP2P(otherUserId);
        await this.app.svc.refreshConvs(); // 让列表带着名字回来(别用 Lite 转换,否则 p2p 会丢名字)
        this.app.dialog = null;
        this.activeId = id;
        await this.reloadActive();
      } else {
        const name = this.searchResults.find((u) => u.userId === otherUserId)?.name ?? otherUserId;
        const id = `c-local-${otherUserId}`;
        if (!this.convs.some((c) => c.id === id)) {
          this.convs = [
            { id, name, kind: "p2p", members: 2, readSeq: 0, messages: [] },
            ...this.convs,
          ];
        }
        this.app.dialog = null;
        this.activeId = id;
      }
    } catch (e) {
      this.app.error = e instanceof Error ? e.message : String(e);
    }
  }

  /** 建群(自己会被服务端加进去;群名可选)。 */
  async createGroup(name: string, members: string[]): Promise<void> {
    try {
      if (this.app.svc) {
        const id = await this.app.svc.createGroup(members, name.trim() || undefined);
        await this.app.svc.refreshConvs();
        this.app.dialog = null;
        this.activeId = id;
        await this.reloadActive();
      } else {
        const id = `c-local-grp-${Date.now()}`;
        this.convs = [
          { id, name: name.trim() || "新群", kind: "grp", members: members.length + 1, readSeq: 0, messages: [] },
          ...this.convs,
        ];
        this.app.dialog = null;
        this.activeId = id;
      }
    } catch (e) {
      this.app.error = e instanceof Error ? e.message : String(e);
    }
  }

  async renameGroup(name: string): Promise<void> {
    const conv = this.active;
    if (!conv || !this.app.svc) return;
    try {
      await this.app.svc.renameGroup(conv.id, name);
      conv.name = name;
      this.app.dialog = null;
    } catch (e) {
      this.app.error = friendlyGroupError(e);
    }
  }

  async addMembers(members: string[]): Promise<void> {
    const conv = this.active;
    if (!conv || !this.app.svc) return;
    try {
      await this.app.svc.groupAdd(conv.id, members);
      conv.members += members.length;
    } catch (e) {
      this.app.error = friendlyGroupError(e);
    }
  }

  searchLocalMessages(query: string): Array<{ convId: string; convName: string; sender: string; body: string; ts: number; seq: number }> {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    if (this.app.svc) {
      return this.app.svc.searchLocalMessages(query, { limit: 40 }).map(({ conv_id, msg }) => {
        const conv = this.convs.find((c) => c.id === conv_id);
        return {
          convId: conv_id,
          convName: conv?.name ?? conv_id,
          sender: this.displayName(msg.sender_id ?? ""),
          body: msg.body || "[附件]",
          ts: msg.msg_ts ?? 0,
          seq: msg.seq,
        };
      });
    }
    const hits: Array<{ convId: string; convName: string; sender: string; body: string; ts: number; seq: number }> = [];
    for (const c of this.convs) {
      for (const m of c.messages) {
        if (m.tombstone) continue;
        if (m.body.toLowerCase().includes(q) || (m.attachments ?? []).some((a) => (a.name ?? "").toLowerCase().includes(q))) {
          hits.push({
            convId: c.id,
            convName: c.name,
            sender: this.displayName(m.senderId),
            body: m.body || "[附件]",
            ts: m.ts,
            seq: m.seq,
          });
        }
      }
    }
    hits.sort((a, b) => b.ts - a.ts);
    return hits.slice(0, 40);
  }

  async setMemberRole(userId: string, role: "admin" | "member"): Promise<void> {
    const conv = this.active;
    if (!conv || !this.app.svc) return;
    try {
      await this.app.svc.setMemberRole(conv.id, userId, role);
      this.app.notice = role === "admin" ? "已设为群管理员。" : "已取消管理员身份。";
    } catch (e) {
      this.app.error = friendlyGroupError(e);
    }
  }

  async transferOwnership(toUserId: string): Promise<void> {
    const conv = this.active;
    if (!conv || !this.app.svc) return;
    try {
      await this.app.svc.transferOwnership(conv.id, toUserId);
      this.app.notice = "已转让群主身份。";
    } catch (e) {
      this.app.error = friendlyGroupError(e);
    }
  }

  async kickMember(userId: string): Promise<void> {
    const conv = this.active;
    if (!conv || !this.app.svc) return;
    try {
      await this.app.svc.groupKick(conv.id, userId);
      conv.members = Math.max(1, conv.members - 1);
    } catch (e) {
      this.app.error = friendlyGroupError(e);
    }
  }

  /** 群主解散(不可逆):成员关系清空、历史保留但此后一律 404。 */
  async dissolveGroup(): Promise<void> {
    const conv = this.active;
    if (!conv || !this.app.svc) return;
    try {
      const revoked = await this.app.svc.dissolveGroup(conv.id);
      this.convs = this.convs.filter((c) => c.id !== conv.id);
      this.activeId = this.convs[0]?.id ?? null;
      this.app.dialog = null;
      this.app.notice = revoked > 0 ? `群已解散,同时撤销了 ${revoked} 条授权。` : "群已解散。";
    } catch (e) {
      this.app.error = friendlyGroupError(e);
    }
  }

  async leaveGroup(): Promise<void> {
    const conv = this.active;
    if (!conv || !this.app.svc) return;
    try {
      await this.app.svc.groupLeave(conv.id);
      this.convs = this.convs.filter((c) => c.id !== conv.id);
      this.activeId = this.convs[0]?.id ?? null;
      this.app.dialog = null;
    } catch (e) {
      this.app.error = friendlyGroupError(e);
    }
  }

  /** 撤回(作者 120 秒内;服务端判定,超出会被拒)。 */
  async revokeMessage(m: UiMessage): Promise<void> {
    const conv = this.active;
    if (!conv) return;
    try {
      if (this.app.svc) await this.app.svc.revoke(conv.id, m.seq);
      conv.messages = conv.messages.map((x) =>
        x.seq === m.seq ? { ...x, body: "这条消息已撤回", tombstone: true } : x,
      );
    } catch (e) {
      this.app.error = e instanceof Error ? e.message : String(e);
    }
  }

  async retryFailed(m: UiMessage): Promise<void> {
    const conv = this.active;
    if (!conv) return;
    if (!m.clientMsgId) m.clientMsgId = crypto.randomUUID();
    m.state = "queued";
    if (this.app.svc) {
      try {
        const out = await this.app.svc.sendText(conv.id, m.body, { clientMsgId: m.clientMsgId });
        const dupExists = conv.messages.some((x) => x !== m && x.seq === out.seq);
        if (dupExists) {
          conv.messages = conv.messages.filter((x) => x !== m);
        } else {
          m.id = `${conv.id}-${out.seq}`;
          m.seq = out.seq;
          m.ts = out.msgTs;
          m.state = "sent";
          sortMessages(conv.messages);
        }
      } catch {
        m.state = "failed";
      }
    } else {
      m.state = "sent";
    }
  }



}
