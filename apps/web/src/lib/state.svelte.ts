/**
 * state.svelte.ts:界面状态与命令(界面只跟这里打交道)。
 *
 * 两种模式:
 *  - demo(默认,`?server=` 缺省):内置数据,用来设计与验收布局;发送是本地模拟。
 *  - real(`?server=https://host:port`):接 `@imtree/core` 的 ChatService,数据来自本地 IndexedDB 与真链。
 *
 * 无论哪种模式,组件只读 `app.*` 的字段、只调 `app.*()` 的方法。
 */

import { ChatService, IdbKv, WebSocketTransport } from "@imtree/core/browser";
import type { ServiceEvent, StoredMessage } from "@imtree/core/browser";

import { demoConvs, unreadOf } from "./demo.ts";
import type { MsgState, UiConv, UiMessage } from "./demo.ts";
import { preview } from "./format.ts";

export type Screen = "chats" | "files" | "services" | "me";
export type Connection = "online" | "connecting" | "offline" | "relogin";

function deviceId(): string {
  const key = "imtree.device";
  const saved = localStorage.getItem(key);
  if (saved) return saved;
  const id = `web-${crypto.randomUUID().slice(0, 13)}`;
  localStorage.setItem(key, id);
  return id;
}

export function deviceName(): string {
  const ua = navigator.userAgent;
  const browser = /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : "浏览器";
  const os = /Windows/.test(ua) ? "Windows" : /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : "Linux";
  return `Web · ${browser} · ${os}`;
}

class AppState {
  demo = $state(true);
  screen = $state<Screen>("chats");
  connection = $state<Connection>("offline");
  convs = $state<UiConv[]>([]);
  activeId = $state<string | null>(null);
  meName = $state("我");
  error = $state<string | null>(null);
  /** 真实模式下的服务门面。 */
  svc: ChatService | null = null;

  get active(): UiConv | undefined {
    return this.convs.find((c) => c.id === this.activeId);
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

  // ---------------------------------------------------------------- 模式装配

  /** 启动:默认 demo;带 `?server=` 则连真链。 */
  async boot(): Promise<void> {
    const params = new URLSearchParams(location.search);
    const server = params.get("server");
    this.demo = !server;
    if (!server) {
      this.convs = demoConvs();
      this.connection = "offline"; // demo 里刻意显示"离线",让投递账本与状态条可见
      const first = this.convs[0]?.id;
      if (first) this.select(first);
      return;
    }
    await this.connectReal(server);
  }

  private async connectReal(server: string): Promise<void> {
    this.connection = "connecting";
    const wsUrl = server.replace(/^http/, "ws").replace(/\/+$/, "") + "/ws";
    const svc = await ChatService.open({
      transport: async () => WebSocketTransport.create({ url: wsUrl }),
      httpBaseUrl: server.replace(/\/+$/, ""),
      deviceId: deviceId(),
      deviceName: deviceName(),
      kv: await IdbKv.open("imtree"),
    });
    this.svc = svc;
    svc.subscribe((ev) => this.onServiceEvent(ev));
    // 有 refresh 就直接续上;没有(或已吊销)会转 auth_failed,界面据此切登录页
    void svc.start().catch(() => {});
  }

  get needLogin(): boolean {
    return this.connection === "relogin";
  }

  private onServiceEvent(ev: ServiceEvent): void {
    if (ev.kind === "state") {
      this.connection =
        ev.state === "online" ? "online" : ev.state === "auth_failed" ? "relogin" : ev.state === "connecting" ? "connecting" : "offline";
      return;
    }
    if (ev.kind === "error") {
      this.error = ev.error.message;
      return;
    }
    if (ev.kind === "convs") {
      this.convs = ev.items.map((item) => toUiConv(item, this.svc, ev.names));
      if (!this.activeId && this.convs[0]) this.activeId = this.convs[0].convId;
      return;
    }
    if (ev.kind === "message") {
      const conv = this.convs.find((c) => c.id === ev.convId);
      if (!conv) return;
      const m = toUiMessage(ev.message, this.meName);
      const i = conv.messages.findIndex((x) => x.seq === m.seq);
      if (i >= 0) conv.messages[i] = m;
      else conv.messages.push(m);
      conv.messages.sort((a, b) => a.seq - b.seq);
      return;
    }
  }

  // ---------------------------------------------------------------- 命令

  select(id: string): void {
    this.activeId = id;
    const conv = this.convs.find((c) => c.id === id);
    if (!conv) return;
    const last = conv.messages[conv.messages.length - 1];
    if (last && last.seq > conv.readSeq) conv.readSeq = last.seq;
    if (this.svc && last) void this.svc.markRead(id, last.seq).catch(() => {});
    if (this.svc) {
      void this.svc
        .openConv(id)
        .then((msgs) => {
          conv.messages = msgs.map((m) => toUiMessage(m, this.meName));
        })
        .catch((e: unknown) => {
          this.error = e instanceof Error ? e.message : String(e);
        });
    }
  }

  async send(body: string): Promise<void> {
    const conv = this.active;
    const text = body.trim();
    if (!conv || !text) return;
    const ts = Date.now();
    const seq = (conv.messages[conv.messages.length - 1]?.seq ?? 0) + 1;

    if (!this.svc) {
      const mine: UiMessage = {
        id: `local-${ts}`,
        seq,
        senderId: "u-me",
        mine: true,
        body: text,
        ts,
        state: this.connection === "online" ? "sent" : "queued",
        attempts: 0,
      };
      conv.messages.push(mine);
      conv.readSeq = Math.max(conv.readSeq, seq);
      return;
    }

    const local: UiMessage = {
      id: `local-${ts}`,
      seq,
      senderId: "u-me",
      mine: true,
      body: text,
      ts,
      state: "queued",
      attempts: 0,
    };
    conv.messages.push(local);
    try {
      const out = await this.svc.sendText(conv.id, text);
      local.seq = out.seq;
      local.ts = out.msgTs;
      local.state = "sent";
    } catch (e) {
      local.state = "failed";
      this.error = e instanceof Error ? e.message : String(e);
    }
  }

  async login(server: string, username: string, password: string): Promise<void> {
    this.error = null;
    this.connection = "connecting";
    try {
      if (!this.svc) {
        const wsUrl = server.replace(/^http/, "ws").replace(/\/+$/, "") + "/ws";
        this.svc = await ChatService.open({
          transport: async () => WebSocketTransport.create({ url: wsUrl }),
          httpBaseUrl: server.replace(/\/+$/, ""),
          deviceId: deviceId(),
          deviceName: deviceName(),
          kv: await IdbKv.open("imtree"),
        });
        this.svc.subscribe((ev) => this.onServiceEvent(ev));
      }
      await this.svc.login(username, password);
      this.meName = this.svc.self?.name ?? username;
      this.demo = false;
      await this.svc.refreshConvs();
    } catch (e) {
      this.connection = "offline";
      this.error = e instanceof Error ? e.message : String(e);
      throw e;
    }
  }

  async retryFailed(m: UiMessage): Promise<void> {
    const conv = this.active;
    if (!conv) return;
    m.state = "queued";
    if (this.svc) {
      try {
        const out = await this.svc.sendText(conv.id, m.body);
        m.seq = out.seq;
        m.state = "sent";
      } catch {
        m.state = "failed";
      }
    } else {
      m.state = "sent";
    }
  }
}

function toUiMessage(m: StoredMessage, meName: string): UiMessage {
  const mine = (m.sender_id ?? "").endsWith(`u-me`) || m.sender_id === "u-me";
  const state: MsgState = mine ? "sent" : "sent";
  return {
    id: `${m.conv_id}-${m.seq}`,
    seq: m.seq,
    senderId: m.sender_id ?? "",
    mine,
    body: m.tombstone ? "这条消息已撤回" : (m.body ?? ""),
    ts: m.msg_ts ?? Date.now(),
    state,
    tombstone: Boolean(m.tombstone),
  };
  void meName;
}

function toUiConv(
  item: { convId: string; type: string; name: string; members: string[]; unread: number; lastMessage?: StoredMessage },
  svc: ChatService | null,
  names: Record<string, string>,
): UiConv {
  const last = item.lastMessage;
  const peer = item.members.find((m) => m !== svc?.self?.userId);
  const title = item.name || (peer ? (names[peer] ?? peer) : item.convId);
  const msgs: UiMessage[] = last
    ? [
        {
          id: `${item.convId}-${last.seq}`,
          seq: last.seq,
          senderId: last.sender_id ?? "",
          mine: false,
          body: last.tombstone ? "这条消息已撤回" : preview(last.body),
          ts: last.msg_ts ?? 0,
          state: "sent",
        },
      ]
    : [];
  return {
    id: item.convId,
    name: title,
    kind: item.type === "grp" ? "grp" : "p2p",
    members: item.members.length,
    readSeq: Math.max(0, (last?.seq ?? 0) - item.unread),
    messages: msgs,
  };
}

export const app = new AppState();
