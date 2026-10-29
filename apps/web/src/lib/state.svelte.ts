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
import { blobUrls } from "./blobs.ts";

export type Screen = "chats" | "files" | "services" | "me";
export type Connection = "online" | "connecting" | "offline" | "relogin";

/**
 * 端点解析。
 *  - `server=dev`:同源,由 Vite 开发服务器反代到本机 imtreed(免自签证书、免后端 CORS);
 *  - 其他值:直连(生产形态,需要可信 HTTPS 与 allowed_origins)。
 */
function endpoints(server: string): { http: string; ws: string } {
  if (server === "dev") {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    return { http: location.origin, ws: `${proto}//${location.host}/ws` };
  }
  const base = server.replace(/\/+$/, "");
  return { http: base, ws: base.replace(/^http/, "ws") + "/ws" };
}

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
  /** 开发期事件流水(见文件末尾的 DEV 块);生产构建里是空函数。 */
  devLog: (brief: string) => void = () => {};
  /** 当前打开的对话框:新建对话 / 群管理。 */
  dialog = $state<null | "new" | "group">(null);
  /** 新建对话时的用户搜索结果(裸 id + 名字)。 */
  searchResults = $state<Array<{ userId: string; name: string }>>([]);
  searching = $state(false);
  /** 正在上传的文件(界面只显示一条进度,不做多任务排队)。 */
  uploading = $state<null | { name: string; phase: string; done: number; total: number }>(null);
  /** 云盘页的文件列表(真链才有;演示模式为空)。 */
  cloud = $state<Array<{
    id: string;
    name: string;
    size: number;
    mime: string;
    status: string;
    thumbStatus?: string;
    createdAt?: number;
  }>>([]);
  cloudLoading = $state(false);
  /** 已知被删的附件(file_id → true):消息里显示"文件已删除",不再给下载按钮。 */
  deletedFiles = $state<Record<string, true>>({});
  /** 大文件下载进度(流式写盘时才出现)。 */
  download = $state<null | { name: string; done: number; total: number }>(null);
  /** 另一个标签页已持有连接(同 device_id 会互相顶号,所以这里主动让位)。 */
  leaderBlocked = $state(false);
  private releaseLeader: (() => void) | null = null;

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
    if (!(await this.claimLeadership())) return;
    await this.connectReal(server);
  }

  /**
   * 单活动标签页(Web Locks)。同 device_id 的第二条连接会被服务端判为顶号,
   * 而两个标签页共用一份 refresh 还会因轮换竞争触发"重放"。
   * 拿不到锁就让位,由界面提示"已在别处打开",而不是两边都连。
   */
  async claimLeadership(force = false): Promise<boolean> {
    if (force || typeof navigator === "undefined" || !navigator.locks) {
      this.leaderBlocked = false;
      return true;
    }
    const got = await new Promise<boolean>((resolve) => {
      navigator.locks
        .request("imtree:leader", { ifAvailable: true }, async (lock) => {
          if (!lock) {
            resolve(false);
            return;
          }
          resolve(true);
          // 持有到页面关闭/主动释放:用一个不 resolve 的 Promise 占住锁
          await new Promise<void>((done) => {
            this.releaseLeader = done;
          });
        })
        .catch(() => resolve(false));
    });
    this.leaderBlocked = !got;
    return got;
  }

  /** 用户在"已在别处打开"的提示里选择强行在此连接。 */
  async forceTakeOver(): Promise<void> {
    this.leaderBlocked = false;
    this.releaseLeader = null;
    await this.boot();
  }

  /** 注册:邀请码建号 + 立刻登录(服务端注册只建号、不发凭证)。 */
  async register(server: string, inviteCode: string, username: string, password: string): Promise<void> {
    this.error = null;
    this.connection = "connecting";
    try {
      await this.ensureService(server);
      await this.svc!.register(inviteCode, username, password);
      this.meName = this.svc?.self?.name ?? username;
      this.demo = false;
      await this.svc!.refreshConvs();
    } catch (e) {
      this.connection = "offline";
      this.error = e instanceof Error ? e.message : String(e);
      throw e;
    }
  }

  /** 建好(或复用)门面实例;登录/注册共用。 */
  private async ensureService(server: string): Promise<void> {
    if (this.svc) return;
    const ep = endpoints(server);
    this.svc = await ChatService.open({
      transport: async () => WebSocketTransport.create({ url: ep.ws }),
      httpBaseUrl: ep.http,
      deviceId: deviceId(),
      deviceName: deviceName(),
      kv: await IdbKv.open("imtree"),
    });
    this.svc.subscribe((ev) => this.onServiceEvent(ev));
  }

  private async connectReal(server: string): Promise<void> {
    this.connection = "connecting";
    const ep = endpoints(server);
    const svc = await ChatService.open({
      transport: async () => WebSocketTransport.create({ url: ep.ws }),
      httpBaseUrl: ep.http,
      deviceId: deviceId(),
      deviceName: deviceName(),
      kv: await IdbKv.open("imtree"),
    });
    this.svc = svc;
    // 缩略图/下载都要 Bearer:统一交给 blob URL 缓存(带 LRU,切会话不炸内存)
    blobUrls.use((fileId, size) => svc.thumbnail(fileId, size));
    svc.subscribe((ev) => this.onServiceEvent(ev));
    // 有 refresh 就直接续上;没有(或已吊销)会转 auth_failed,界面据此切登录页
    void svc.start().catch(() => {});
  }

  get needLogin(): boolean {
    return this.connection === "relogin";
  }

  private onServiceEvent(ev: ServiceEvent): void {
    this.devLog(ev.kind === "error" ? `ERR ${ev.error.message}` : ev.kind === "convs" ? `convs ${ev.items.length}` : ev.kind);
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
      // 首屏没有选中项时自动打开第一条;已有选中项则重拉它的消息
      // (登录/重连后 convs 会再发一次,此时旧消息可能还没拉过)
      const first = this.convs[0];
      if (!this.activeId && first && this.screen === "chats") this.select(first.id);
      else void this.reloadActive();
      return;
    }
    if (ev.kind === "message") {
      const conv = this.convs.find((c) => c.id === ev.convId);
      if (!conv) return;
      const m = toUiMessage(ev.message, this.svc?.self?.userId ?? "");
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
          conv.messages = msgs.map((m) => toUiMessage(m, this.svc?.self?.userId ?? ""));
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

    const localId = `local-${ts}-${Math.round(Math.random() * 1e6)}`;
    const local: UiMessage = {
      id: localId,
      seq,
      senderId: this.svc.self?.userId ?? "me",
      mine: true,
      body: text,
      ts,
      state: "queued",
      attempts: 0,
    };
    conv.messages = [...conv.messages, local];
    try {
      const out = await this.svc.sendText(conv.id, text);
      // 用服务端给的 seq/时间覆盖同一条(按住 id,不产生第二条)
      conv.messages = conv.messages.map((m) =>
        m.id === localId ? { ...m, seq: out.seq, ts: out.msgTs, state: "sent" as const } : m,
      );
    } catch (e) {
      conv.messages = conv.messages.map((m) => (m.id === localId ? { ...m, state: "failed" as const } : m));
      this.error = e instanceof Error ? e.message : String(e);
    }
  }

  async login(server: string, username: string, password: string): Promise<void> {
    this.error = null;
    this.connection = "connecting";
    try {
      await this.ensureService(server);
      await this.svc!.login(username, password);
      this.meName = this.svc.self?.name ?? username;
      this.demo = false;
      await this.svc.refreshConvs();
    } catch (e) {
      this.connection = "offline";
      this.error = e instanceof Error ? e.message : String(e);
      throw e;
    }
  }

  /** 重拉当前会话的消息(登录/重连/列表刷新后调用)。 */
  private async reloadActive(): Promise<void> {
    const id = this.activeId;
    if (!id || !this.svc) return;
    try {
      const msgs = await this.svc.openConv(id);
      const conv = this.convs.find((c) => c.id === id);
      if (!conv) return;
      conv.messages = msgs.map((m) => toUiMessage(m, this.svc?.self?.userId ?? ""));
    } catch (e) {
      this.error = e instanceof Error ? e.message : String(e);
    }
  }

  // ---------------------------------------------------------------- 新建 / 群管理 / 编辑撤回

  /** 找人(真链走 /v1/users?q=;demo 里给一份固定名单,便于看界面)。 */
  async search(q: string): Promise<void> {
    const key = q.trim();
    if (!key) {
      this.searchResults = [];
      return;
    }
    this.searching = true;
    try {
      if (this.svc) {
        this.searchResults = await this.svc.searchUsers(key);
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
      this.error = e instanceof Error ? e.message : String(e);
    } finally {
      this.searching = false;
    }
  }

  /** 新建/打开与某人的单聊(p2p 同两人幂等,服务端会返回既有会话)。 */
  async startP2P(otherUserId: string): Promise<void> {
    try {
      if (this.svc) {
        const id = await this.svc.createP2P(otherUserId);
        await this.svc.refreshConvs(); // 让列表带着名字回来(别用 Lite 转换,否则 p2p 会丢名字)
        this.dialog = null;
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
        this.dialog = null;
        this.activeId = id;
      }
    } catch (e) {
      this.error = e instanceof Error ? e.message : String(e);
    }
  }

  /** 建群(自己会被服务端加进去;群名可选)。 */
  async createGroup(name: string, members: string[]): Promise<void> {
    try {
      if (this.svc) {
        const id = await this.svc.createGroup(members, name.trim() || undefined);
        await this.svc.refreshConvs();
        this.dialog = null;
        this.activeId = id;
        await this.reloadActive();
      } else {
        const id = `c-local-grp-${Date.now()}`;
        this.convs = [
          { id, name: name.trim() || "新群", kind: "grp", members: members.length + 1, readSeq: 0, messages: [] },
          ...this.convs,
        ];
        this.dialog = null;
        this.activeId = id;
      }
    } catch (e) {
      this.error = e instanceof Error ? e.message : String(e);
    }
  }

  async renameGroup(name: string): Promise<void> {
    const conv = this.active;
    if (!conv || !this.svc) return;
    try {
      await this.svc.renameGroup(conv.id, name);
      conv.name = name;
      this.dialog = null;
    } catch (e) {
      this.error = friendlyGroupError(e);
    }
  }

  async addMembers(members: string[]): Promise<void> {
    const conv = this.active;
    if (!conv || !this.svc) return;
    try {
      await this.svc.groupAdd(conv.id, members);
      conv.members += members.length;
    } catch (e) {
      this.error = friendlyGroupError(e);
    }
  }

  async kickMember(userId: string): Promise<void> {
    const conv = this.active;
    if (!conv || !this.svc) return;
    try {
      await this.svc.groupKick(conv.id, userId);
      conv.members = Math.max(1, conv.members - 1);
    } catch (e) {
      this.error = friendlyGroupError(e);
    }
  }

  // ---------------------------------------------------------------- 云盘

  /** 发附件:上传 → 以附件消息发出。演示模式只提示,不假装成功。 */
  async attachFile(file: File): Promise<void> {
    const conv = this.active;
    if (!conv) return;
    if (!this.svc) {
      this.error = "演示模式下不能上传文件:用 ?server=dev 连本机后端再试。";
      return;
    }
    if (conv.frozen) {
      this.error = "这个群被冻结了,不能发文件。";
      return;
    }
    this.uploading = { name: file.name, phase: "hash", done: 0, total: file.size };
    try {
      const meta = await imageMeta(file);
      await this.svc.sendAttachment(
        conv.id,
        { name: file.name, size: file.size, mime: file.type, blob: file },
        {
          meta,
          onProgress: (p) => {
            this.uploading = { name: file.name, phase: p.phase, done: p.done, total: p.total };
          },
        },
      );
      this.uploading = null;
      await this.reloadActive();
      if (this.screen === "files") void this.loadFiles();
    } catch (e) {
      this.uploading = null;
      this.error = friendlyFileError(e);
    }
  }

  async loadFiles(): Promise<void> {
    if (!this.svc) {
      this.cloud = [];
      return;
    }
    this.cloudLoading = true;
    try {
      const rows = await this.svc.listFiles({ limit: 100 });
      this.cloud = rows
        .filter((r) => String((r as Record<string, unknown>).status ?? "") !== "deleted")
        .map((r) => ({
        id: String((r as Record<string, unknown>).file_id ?? (r as Record<string, unknown>).id ?? ""),
        name: String((r as Record<string, unknown>).name ?? "未命名"),
        size: Number((r as Record<string, unknown>).size ?? 0),
        mime: String((r as Record<string, unknown>).mime ?? ""),
        status: String((r as Record<string, unknown>).status ?? ""),
        thumbStatus:
          (r as Record<string, unknown>).thumb_status === undefined
            ? undefined
            : String((r as Record<string, unknown>).thumb_status),
        createdAt: Number((r as Record<string, unknown>).created_at ?? 0) || undefined,
      }));
    } catch (e) {
      this.error = friendlyFileError(e);
    } finally {
      this.cloudLoading = false;
    }
  }

  /** 只上传(不进会话):云盘页的"上传到云盘"。 */
  async uploadToCloud(file: File): Promise<void> {
    if (!this.svc) {
      this.error = "演示模式下不能上传文件:用 ?server=dev 连本机后端再试。";
      return;
    }
    this.uploading = { name: file.name, phase: "hash", done: 0, total: file.size };
    try {
      await this.svc.uploadFile(
        { name: file.name, size: file.size, mime: file.type, blob: file },
        { onProgress: (p) => (this.uploading = { name: file.name, phase: p.phase, done: p.done, total: p.total }) },
      );
      this.uploading = null;
      await this.loadFiles();
    } catch (e) {
      this.uploading = null;
      this.error = friendlyFileError(e);
    }
  }

  async removeFile(fileId: string): Promise<void> {
    if (!this.svc) return;
    try {
      await this.svc.deleteFile(fileId);
      this.cloud = this.cloud.filter((f) => f.id !== fileId);
    } catch (e) {
      this.error = friendlyFileError(e);
    }
  }

  /**
   * 下载:带 Bearer。
   * - 支持 File System Access 且文件 >50MiB → 让用户选位置,边读边写(不整包进内存);
   * - 否则整包 Blob 交给浏览器(单文件上限 100MiB,内存扛得住)。
   * - 410(已删/已回收)→ 记下来,消息里改成"文件已删除",不再给下载。
   */
  async saveAttachment(fileId: string, name: string): Promise<void> {
    if (!this.svc) {
      this.error = "演示模式下没有真实文件。";
      return;
    }
    try {
      const res = await this.svc.openFileStream(fileId);
      const total = Number(res.headers.get("content-length") ?? 0);
      const picker = (globalThis as { showSaveFilePicker?: (o: unknown) => Promise<FileSystemFileHandle> })
        .showSaveFilePicker;
      if (picker && total > 50 * 1024 * 1024 && res.body) {
        const handle = await picker({ suggestedName: name || "file" });
        const writable = await handle.createWritable();
        const reader = res.body.getReader();
        let done = 0;
        this.download = { name: name || "file", done: 0, total };
        for (;;) {
          const { done: end, value } = await reader.read();
          if (end) break;
          if (value) {
            await writable.write(value);
            done += value.byteLength;
            this.download = { name: name || "file", done, total };
          }
        }
        await writable.close();
        this.download = null;
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = name || "file";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch (e) {
      this.download = null;
      if (/ERR_FILE_DELETED|ERR_FILE_RECYCLED/.test(e instanceof Error ? e.message : String(e))) {
        this.deletedFiles = { ...this.deletedFiles, [fileId]: true };
      }
      this.error = friendlyFileError(e);
    }
  }

  /** 群主解散(不可逆):成员关系清空、历史保留但此后一律 404。 */
  async dissolveGroup(): Promise<void> {
    const conv = this.active;
    if (!conv || !this.svc) return;
    try {
      await this.svc.dissolveGroup(conv.id);
      this.convs = this.convs.filter((c) => c.id !== conv.id);
      this.activeId = this.convs[0]?.id ?? null;
      this.dialog = null;
    } catch (e) {
      this.error = friendlyGroupError(e);
    }
  }

  async leaveGroup(): Promise<void> {
    const conv = this.active;
    if (!conv || !this.svc) return;
    try {
      await this.svc.groupLeave(conv.id);
      this.convs = this.convs.filter((c) => c.id !== conv.id);
      this.activeId = this.convs[0]?.id ?? null;
      this.dialog = null;
    } catch (e) {
      this.error = friendlyGroupError(e);
    }
  }

  /** 撤回(作者 120 秒内;服务端判定,超出会被拒)。 */
  async revokeMessage(m: UiMessage): Promise<void> {
    const conv = this.active;
    if (!conv) return;
    try {
      if (this.svc) await this.svc.revoke(conv.id, m.seq);
      conv.messages = conv.messages.map((x) =>
        x.seq === m.seq ? { ...x, body: "这条消息已撤回", tombstone: true } : x,
      );
    } catch (e) {
      this.error = e instanceof Error ? e.message : String(e);
    }
  }

  /** 编辑(服务端限定作者;body 是整体替换)。 */
  async editMessage(m: UiMessage, body: string): Promise<void> {
    const conv = this.active;
    if (!conv) return;
    const text = body.trim();
    if (!text) return;
    try {
      if (this.svc) await this.svc.edit(conv.id, m.seq, text);
      conv.messages = conv.messages.map((x) => (x.seq === m.seq ? { ...x, body: text } : x));
    } catch (e) {
      this.error = e instanceof Error ? e.message : String(e);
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

/** 图片宽高(仅用于占位,失败就算了 —— 不因为解不出尺寸阻断上传)。 */
async function imageMeta(file: File): Promise<Record<string, number> | undefined> {
  if (!file.type.startsWith("image/")) return undefined;
  try {
    const bmp = await createImageBitmap(file);
    const meta = { w: bmp.width, h: bmp.height };
    bmp.close();
    return meta;
  } catch {
    return undefined;
  }
}

function friendlyFileError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (/ERR_FILE_TOO_LARGE/.test(msg)) return "文件超过上限:100MiB 以内可直接上传,更大的请走共享目录。";
  if (/ERR_QUOTA_EXCEEDED/.test(msg)) return "你的空间不够了:清一清云盘,或找管理员加额度。";
  if (/ERR_STORAGE_FULL/.test(msg)) return "服务器磁盘快满了,暂时不能上传;请联系管理员。";
  if (/ERR_UPLOAD_EXPIRED/.test(msg)) return "这次上传会话过期了(超过 24 小时),重新选文件再传一次即可。";
  if (/ERR_FILE_DELETED|ERR_FILE_RECYCLED/.test(msg)) return "这个文件已被删除。";
  if (/ERR_FILE_NOT_READY/.test(msg)) return "文件还没传完或不被允许引用。";
  if (/ERR_HASH_MISMATCH/.test(msg)) return "文件校验没过(传输中损坏),再传一次试试。";
  if (/ERR_EMPTY_FILE/.test(msg)) return "这个文件是空的,发不了。";
  return msg;
}

function friendlyGroupError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (msg.includes("ERR_SCOPE_DENIED")) return "只有群主能做这个操作(群管理员角色 v1 还没开放)。";
  if (msg.includes("ERR_CONV_NOT_FOUND")) return "这个群已经被解散了。";
  if (msg.includes("ERR_NOT_MEMBER")) return "你已不在这个群里。";
  if (msg.includes("ERR_CONV_FROZEN")) return "这个群被管理员冻结了,只能看和撤回自己的消息。";
  if (msg.includes("ERR_ACCOUNT_DISABLED")) return "账号已被管理员停用,请联系管理员。";
  if (msg.includes("ERR_METHOD_NOT_ALLOWED")) return "客户端与服务端版本不匹配(接口方法变了),请刷新页面。";
  if (msg.includes("ERR_FILE_DELETED") || msg.includes("ERR_FILE_RECYCLED")) return "这个文件已被删除。";
  return msg;
}

/** 列表项 → 界面会话(消息留空,由 reloadActive 补拉填)。 */
function toUiConvLite(item: {
  convId: string;
  type: string;
  name: string;
  members: string[];
  unread: number;
  myRole?: "owner" | "admin" | "member";
  frozen?: boolean;
  lastMessage?: StoredMessage;
}): UiConv {
  const last = item.lastMessage;
  return {
    id: item.convId,
    name: item.name || (last ? "" : item.convId),
    kind: item.type === "grp" ? "grp" : "p2p",
    members: item.members.length,
    memberIds: item.members,
    myRole: item.myRole,
    frozen: item.frozen,
    readSeq: Math.max(0, (last?.seq ?? 0) - item.unread),
    messages: last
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
      : [],
  };
}

function toUiMessage(m: StoredMessage, selfId: string): UiMessage {
  const mine = Boolean(selfId) && (m.sender_id ?? "").replace(/^user:/, "") === selfId;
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
    kind: m.kind,
    attachments: attachmentsOf(m),
  };
}

/** 从 `head.attachments` 取出附件(容错:脏数据不炸界面)。 */
function attachmentsOf(m: StoredMessage): UiMessage["attachments"] {
  const raw = (m.head as { attachments?: unknown } | undefined)?.attachments;
  if (!Array.isArray(raw)) return undefined;
  const out: NonNullable<UiMessage["attachments"]> = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const a = item as Record<string, unknown>;
    if (typeof a.file_id !== "string") continue;
    out.push({
      file_id: a.file_id,
      kind: a.kind === undefined ? undefined : String(a.kind),
      name: a.name === undefined ? undefined : String(a.name),
      mime: a.mime === undefined ? undefined : String(a.mime),
      size: typeof a.size === "number" ? a.size : undefined,
      sha256: a.sha256 === undefined ? undefined : String(a.sha256),
      w: typeof a.w === "number" ? a.w : undefined,
      h: typeof a.h === "number" ? a.h : undefined,
    });
  }
  return out.length > 0 ? out : undefined;
}

function toUiConv(
  item: {
    convId: string;
    type: string;
    name: string;
    members: string[];
    unread: number;
    myRole?: "owner" | "admin" | "member";
    frozen?: boolean;
    lastMessage?: StoredMessage;
  },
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
    memberIds: item.members,
    myRole: item.myRole,
    frozen: item.frozen,
    readSeq: Math.max(0, (last?.seq ?? 0) - item.unread),
    messages: msgs,
  };
}

export const app = new AppState();

// 开发期把实例挂到 window,便于在浏览器里查内部状态(不进生产构建)
if (import.meta.env?.DEV) {
  const g = globalThis as unknown as { __app: AppState; __events?: Array<{ t: number; brief: string }> };
  g.__app = app;
  g.__events = [];
  app.devLog = (brief) => g.__events!.push({ t: Math.round(performance.now()), brief });
}
