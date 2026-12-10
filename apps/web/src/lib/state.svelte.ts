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
import type {
  AdminAuditResp,
  AdminConvRow,
  AdminInviteRow,
  AdminUserDetail,
  AdminUserRow,
  GrantRow,
  ServiceEvent,
  StoredMessage,
} from "@imtree/core/browser";

import { demoConvs, unreadOf } from "./demo.ts";
import type { MsgState, UiConv, UiMessage } from "./demo.ts";
import { preview } from "./format.ts";
import { blobUrls } from "./blobs.ts";

export type Screen = "chats" | "files" | "services" | "me" | "admin";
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

/** FNV-1a 32 位(稳定、短、无依赖;只用于给库名分段,不做安全用途)。 */
function simpleHash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/**
 * 本地库名:一个「逻辑后端服务器 + 账号」一个 IndexedDB,彼此物理隔离。
 *
 * 为什么必须按**逻辑服务器**分段而不是连接地址:桌面壳每次启动的本地反代端口都不同
 * (`http://127.0.0.1:<随机端口>`),按连接地址分段会导致每次启动都换库 → 缓存总丢。
 * 账号名只 trim(不做大小写归一):宁可同一账号多一个空库,也不能让两个不同账号
 * 合并到同一个库里互相看见会话。没有账号提示时用 `anon` 占位(仅用于还没登录的探测)。
 */
export function kvDbName(logicalServer: string, accountHint?: string): string {
  const acct = (accountHint ?? "").trim() || "anon";
  return `imtree:${simpleHash(logicalServer.trim())}:${simpleHash(acct)}`;
}

/** 桌面/Android 壳通过 Wails 注入的 API(浏览器里没有)。 */
export type ShellApi = {
  StartProxy: (backend: string, caMode: string, caPath: string) => Promise<string>;
  PickCAFile?: () => Promise<string>;
};

/** 读取并校验 `window.go.main.App`:壳注入的对象,运行时类型不可信。 */
export function shellApp(): ShellApi | undefined {
  const root: unknown = globalThis;
  if (!root || typeof root !== "object" || !("go" in root)) return undefined;
  const go = root.go;
  if (!go || typeof go !== "object" || !("main" in go)) return undefined;
  const main = go.main;
  if (!main || typeof main !== "object" || !("App" in main)) return undefined;
  const api = main.App;
  if (!api || typeof api !== "object" || !("StartProxy" in api) || typeof api.StartProxy !== "function") return undefined;
  // 已校验 StartProxy 存在;其余可选方法由调用方按需调用
  return api as unknown as ShellApi;
}


class AppState {
  demo = $state(true);
  screen = $state<Screen>("chats");
  /** 文件页/服务页的当前页签放在全局状态里:别处可以直接跳到某个页签。 */
  filesTab = $state<"cloud" | "shared">("cloud");
  servicesTab = $state<"services" | "grants" | "engine">("services");
  /** 用户登录时填的后端地址推导出的"帧口地址"(host:8444),给桌面壳的引擎做默认值。
   *  壳里界面跑在 wails.localhost 上,直接用 location.hostname 会得到 wails.localhost:8444(连不上)。 */
  engineCloud = $state("");
  connection = $state<Connection>("offline");
  /** 进入 offline 的时刻:短暂抖动(引擎/WS 1 秒级重连)不该被渲染成"连接已断开"。 */
  offlineAt = $state<number | null>(null);
  private offlineTicker: ReturnType<typeof setInterval> | null = null;
  convs = $state<UiConv[]>([]);
  activeId = $state<string | null>(null);
  meName = $state("我");
  error = $state<string | null>(null);
  /** 真实模式下的服务门面。 */
  svc: ChatService | null = null;
  /** 当前门面占用的 IndexedDB 句柄与库名(切账号/登出要关掉并删库)。 */
  private activeKv: IdbKv | null = null;
  private activeDbName = "";
  /** 门面对应的 HTTP 端点(换服务器时必须重建门面)。 */
  private activeEndpoint = "";
  /** 逻辑后端服务器(桌面壳里是真实云端地址,不是 127.0.0.1 反代端口)。 */
  private logicalServer = "";
  /** 开发期事件流水(见文件末尾的 DEV 块);生产构建里是空函数。 */
  devLog: (brief: string) => void = () => {};
  /** 当前打开的对话框:新建对话 / 群管理。 */
  dialog = $state<null | "new" | "group" | "pair" | "grant">(null);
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
  /** 服务清单(M4;来源标签由服务端算好)。 */
  services = $state<Array<{
    serviceId: string;
    nodeId: string;
    nodeOnline: boolean;
    name: string;
    proto: string;
    directHint: "lan" | "relay";
    lan: string;
    source: "owner" | "grant" | "conv_share" | "share_acl";
    via: string;
  }>>([]);
  servicesLoading = $state(false);
  /** 授权:我持有的 / 我签发的。 */
  grants = $state<{ held: GrantRow[]; issued: GrantRow[] }>({ held: [], issued: [] });
  /** 可挂载共享目录(只做发现)。`reason` 解释"为什么我能看见它"。 */
  shares = $state<Array<{
    id: string;
    nodeId: string;
    node: string;
    name: string;
    path: string;
    bindConv: string;
    online: boolean;
    reason: "public" | "bind_conv" | "grant" | "owner";
    via: string;
  }>>([]);
  /** 本会话的资源(服务 + 目录),由 GET /v1/convs/{id}/resources 聚合。 */
  convRes = $state<{ convId: string; services: Array<{ id: string; name: string; proto: string; nodeId: string; hint: string; via: string }>; shares: Array<{ id: string; name: string; node: string; path: string; online: boolean; reason: string; via: string }>; loading: boolean }>({ convId: "", services: [], shares: [], loading: false });
  /** 一次性提示(解散撤销了几条授权之类),显示后手动关掉。 */
  notice = $state("");
  /** 我的设备。 */
  devices = $state<Array<{ id: string; ua: string; lastSeen: number; current: boolean }>>([]);
  /** 刚签发的配对口令(明文只留内存,关掉对话框即清)。 */
  pair = $state<{ code: string; expiresAt: number } | null>(null);
  /** 是否运行在桌面壳里(Wails 注入了 window.go)。 */
  shellMode = $state(false);
  /** 我的角色(admin 才渲染管理台入口)。 */
  role = $state<string>("member");
  get isAdmin(): boolean {
    return this.role === "admin";
  }
  /** 管理台当前标签页。 */
  adminTab = $state<"users" | "invites" | "convs" | "audit">("users");
  adminUsers = $state<AdminUserRow[]>([]);
  adminAdminCount = $state(0);
  adminQuery = $state("");
  adminInvites = $state<AdminInviteRow[]>([]);
  adminConvs = $state<AdminConvRow[]>([]);
  /** 用户详情弹窗数据(null=未打开);关弹窗即清。 */
  adminUserDetail = $state<AdminUserDetail | null>(null);
  /** 会话筛选:all=全部(默认)、grp=群、p2p=单聊。 */
  adminConvType = $state<"all" | "p2p" | "grp">("all");
  /** 会话列表下一页游标(空串=没有下一页)。 */
  adminConvCursor = $state("");
  adminConvHasMore = $state(false);
  /** 会话请求序号:快速切筛选时丢弃迟到的旧响应。 */
  private adminConvSeq = 0;
  adminAudit = $state<AdminAuditResp | null>(null);
  adminAuditDays = $state(7);
  /** 审计动作筛选(空串=全部动作)。 */
  adminAuditAction = $state("");
  /** 刚签发的邀请码(明文只留内存)。 */
  inviteCode = $state<{ id: string; code: string } | null>(null);
  /** 刚重置出的口令(明文只留内存)。 */
  resetPwd = $state<{ id: string; name: string; password: string; generated: boolean } | null>(null);
  /** 正在给哪个服务发授权。 */
  grantFor = $state<{ serviceId: string; name: string } | null>(null);
  /** 大文件下载进度(流式写盘时才出现)。 */
  download = $state<null | { name: string; done: number; total: number }>(null);
  /** 另一个标签页已持有连接(同 device_id 会互相顶号,所以这里主动让位)。 */
  leaderBlocked = $state(false);
  private releaseLeader: (() => void) | null = null;

  /** 我的裸用户 id(界面判断"这条是不是我"、授权列表里的"我自己")。 */
  get meId(): string {
    return (this.svc?.self?.userId ?? "").replace(/^user:/, "");
  }

  get active(): UiConv | undefined {
    return this.convs.find((c) => c.id === this.activeId);
  }

  /** 发送者/用户的展示名:自己=我,其次用户目录,最后才退回裸 id。 */
  displayName(senderId: string): string {
    const bare = (senderId ?? "").replace(/^user:/, "");
    if (!bare) return "未知用户";
    if (bare === this.meId || (this.demo && bare === "u-me")) return "我";
    const hit = this.svc?.userName(bare);
    if (hit) return hit;
    if (this.demo) {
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

  // ---------------------------------------------------------------- 模式装配

  /** 启动:默认 demo;带 `?server=` 则连真链;桌面壳里没有 query → 直接给登录页(让用户填服务器)。 */
  async boot(forceLeader = false): Promise<void> {
    const params = new URLSearchParams(location.search);
    const server = params.get("server");
    // 壳里(有 window.go)拿不到 ?server=:不能让用户卡在演示数据里,直接进登录页填地址
    const inShell = Boolean(shellApp());
    this.shellMode = inShell;
    if (!server && inShell) {
      this.demo = false;
      // 上次登录过的后端:壳里本地反代端口每次启动都变,所以把真实地址记在 localStorage,
      // 启动时重起反代并自动续上(refresh 已在库里 → 不用再填口令)。
      const raw = localStorage.getItem("imtree.lastServer");
      const api = shellApp();
      if (raw && api) {
        try {
          const last = JSON.parse(raw) as { backend?: string; caMode?: string; caPath?: string };
          if (last.backend) {
            const proxyUrl = await api.StartProxy(last.backend, last.caMode || "public", last.caPath || "");
            if (!(await this.claimLeadership(forceLeader))) return;
            await this.connectReal(proxyUrl, last.backend);
            return;
          }
        } catch {
          /* 旧配置坏了或反代起不来:退回登录页让用户重填 */
        }
      }
      this.connection = "relogin"; // needLogin → 渲染 Login(带服务器地址输入)
      return;
    }
    this.demo = !server;
    if (!server) {
      this.convs = demoConvs();
      this.connection = "offline"; // demo 里刻意显示"离线",让投递账本与状态条可见
      const first = this.convs[0]?.id;
      if (first) this.select(first);
      return;
    }
    if (!(await this.claimLeadership(forceLeader))) return;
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
    await this.boot(true);
  }

  /** 注册:邀请码建号 + 立刻登录(服务端注册只建号、不发凭证)。 */
  async register(
    server: string,
    inviteCode: string,
    username: string,
    password: string,
    logicalServer?: string,
  ): Promise<void> {
    this.error = null;
    this.connection = "connecting";
    try {
      await this.ensureService(server, logicalServer || server, username);
      await this.svc!.register(inviteCode, username, password);
      this.svc!.ensureReconnect();
      this.meName = this.svc?.self?.name ?? username;
      this.demo = false;
      await this.svc!.refreshConvs();
      await this.loadRole();
    } catch (e) {
      this.connection = "offline";
      this.error = e instanceof Error ? e.message : String(e);
      throw e;
    }
  }

  /** 本地库名:一个「逻辑服务器 + 账号」一个库,账号之间物理隔离。 */
  private namespaceDb(targetLogical: string, accountHint?: string): string {
    const nsKey = `imtree.ns:${simpleHash(targetLogical)}`;
    if (accountHint) {
      // 记住映射:下次启动(壳里没填账号)也能落到同一个库、续上 refresh
      localStorage.setItem(nsKey, accountHint);
      localStorage.setItem("imtree.lastLogicalServer", targetLogical);
      return kvDbName(targetLogical, accountHint);
    }
    const saved = localStorage.getItem(nsKey);
    return saved ? kvDbName(targetLogical, saved) : kvDbName(targetLogical);
  }

  /** 建好(或复用)门面实例;登录/注册共用。 */
  private async ensureService(server: string, logicalServer?: string, accountHint?: string): Promise<void> {
    const targetLogical = logicalServer || this.logicalServer || server;
    const dbName = this.namespaceDb(targetLogical, accountHint);
    const ep = endpoints(server);
    // 同一页面里换账号/换服务器:旧门面的连接、库句柄、object URL 全部作废,
    // 绝不能让新账号读到上一个账号的内存缓存。
    if (this.svc && (this.activeDbName !== dbName || this.activeEndpoint !== ep.http)) {
      await this.svc.dispose();
      this.svc = null;
      this.activeKv?.close();
      this.activeKv = null;
      this.activeDbName = "";
      blobUrls.clear();
    }
    if (this.svc) return;
    const kv = await IdbKv.open(dbName);
    this.activeKv = kv;
    this.activeDbName = dbName;
    this.activeEndpoint = ep.http;
    this.logicalServer = targetLogical;
    const svc = await ChatService.open({
      transport: async () => WebSocketTransport.create({ url: ep.ws }),
      httpBaseUrl: ep.http,
      deviceId: deviceId(),
      deviceName: deviceName(),
      kv,
    });
    this.svc = svc;
    blobUrls.use((fileId, size) => svc.thumbnail(fileId, size));
    svc.subscribe((ev) => this.onServiceEvent(ev));
  }

  private async connectReal(server: string, logicalServer?: string): Promise<void> {
    this.connection = "connecting";
    const ep = endpoints(server);
    const targetLogical = logicalServer || server;
    const dbName = this.namespaceDb(targetLogical);
    const kv = await IdbKv.open(dbName);
    this.activeKv = kv;
    this.activeDbName = dbName;
    this.activeEndpoint = ep.http;
    this.logicalServer = targetLogical;
    const svc = await ChatService.open({
      transport: async () => WebSocketTransport.create({ url: ep.ws }),
      httpBaseUrl: ep.http,
      deviceId: deviceId(),
      deviceName: deviceName(),
      kv,
    });
    this.svc = svc;
    // 缩略图/下载都要 Bearer:统一交给 blob URL 缓存(带 LRU,切会话不炸内存)
    blobUrls.use((fileId, size) => svc.thumbnail(fileId, size));
    svc.subscribe((ev) => this.onServiceEvent(ev));
    // 有 refresh 就直接续上;没有(或已吊销)会转 auth_failed,界面据此切登录页
    void svc.start().catch(() => {});
  }

  /** 记录 offline 起点;恢复时清掉。抖动期内界面按"重连中"显示。 */
  private markOffline(nowOffline: boolean): void {
    if (!nowOffline) {
      this.offlineAt = null;
      if (this.offlineTicker) {
        clearInterval(this.offlineTicker);
        this.offlineTicker = null;
      }
      return;
    }
    if (this.offlineAt === null) this.offlineAt = Date.now();
    if (!this.offlineTicker) {
      // 每 2 秒戳一下,让"离线已持续 N 秒"的派生值能自己翻面(不然要等下一次事件)
      this.offlineTicker = setInterval(() => {
        this.offlineTick = (this.offlineTick + 1) % 1_000_000;
      }, 2000);
    }
  }

  /** 用于触发派生的计数器(内容无意义,只为让 offlineTick 的读者重新求值)。 */
  offlineTick = $state(0);

  /** 界面该显示的连接态:offline 未满 15 秒当作 connecting(抖动),避免闪红。 */
  get connectionShown(): Connection {
    if (this.connection !== "offline") return this.connection;
    void this.offlineTick;
    if (this.offlineAt === null) return "offline";
    return Date.now() - this.offlineAt < 15_000 ? "connecting" : "offline";
  }

  get needLogin(): boolean {
    return this.connection === "relogin";
  }

  private onServiceEvent(ev: ServiceEvent): void {
    this.devLog(ev.kind === "error" ? `ERR ${ev.error.message}` : ev.kind === "convs" ? `convs ${ev.items.length}` : ev.kind);
    if (ev.kind === "state") {
      this.connection =
        ev.state === "online" ? "online" : ev.state === "auth_failed" ? "relogin" : ev.state === "connecting" ? "connecting" : "offline";
      this.markOffline(this.connection === "offline");
      // 冷启动(缓存凭证直接续上)不会走 login(),角色要在这里补取一次,
      // 否则管理员刷新页面后"管理"入口凭空消失(实测踩到)。
      if (ev.state === "online" && this.svc) {
        const name = this.svc.self?.name;
        if (name) this.meName = name;
        void this.loadRole();
      }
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
    if (this.convRes.convId && this.convRes.convId !== id) {
      this.convRes = { convId: "", services: [], shares: [], loading: false };
    }
    const conv = this.convs.find((c) => c.id === id);
    if (!conv) return;
    const last = conv.messages[conv.messages.length - 1];
    if (last && last.seq > conv.readSeq) conv.readSeq = last.seq;
    if (this.svc && last) void this.svc.markRead(id, last.seq).catch(() => {});
    if (this.svc) {
      void this.svc
        .openConv(id)
        .then((msgs) => {
          // 期间列表可能已刷新(conv 对象被换掉):重新按 id 取,别改到旧对象上
          const cur = this.convs.find((c) => c.id === id);
          if (cur) cur.messages = msgs.map((m) => toUiMessage(m, this.svc?.self?.userId ?? ""));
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

  async login(server: string, username: string, password: string, logicalServer?: string): Promise<void> {
    this.error = null;
    this.connection = "connecting";
    try {
      await this.ensureService(server, logicalServer || server, username);
      await this.svc!.login(username, password);
      this.svc!.ensureReconnect();
      this.meName = this.svc.self?.name ?? username;
      this.demo = false;
      await this.svc.refreshConvs();
      await this.loadRole();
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
      // 会话里引用它的附件立刻显示"文件已删除"
      this.deletedFiles = { ...this.deletedFiles, [fileId]: true };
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

  // ---------------------------------------------------------------- 管理台(M5)

  /** 取一次角色(失败不影响主流程:管理入口只是不出现)。 */
  async loadRole(): Promise<void> {
    if (!this.svc) return;
    try {
      const me = await this.svc.myProfile();
      this.role = me.role;
    } catch {
      this.role = "member";
    }
  }

  async loadAdminUsers(): Promise<void> {
    if (!this.svc) return;
    try {
      const r = await this.svc.adminListUsers({ q: this.adminQuery.trim() || undefined, limit: 100 });
      // 自己置顶,其余按最后活跃倒序(管理员找人时最常看"最近谁在动")
      this.adminUsers = (r.items ?? []).slice().sort((a, b) => {
        if (a.id === this.meId) return -1;
        if (b.id === this.meId) return 1;
        return Number(b.last_seen ?? 0) - Number(a.last_seen ?? 0);
      });
      this.adminAdminCount = Number(r.meta?.admin_count ?? 0);
    } catch (e) {
      this.error = friendlyAdminError(e);
    }
  }

  async adminCreateUser(name: string, password: string, role: "admin" | "member"): Promise<boolean> {
    if (!this.svc) return false;
    try {
      await this.svc.adminCreateUser(name, password, role);
      await this.loadAdminUsers();
      return true;
    } catch (e) {
      this.error = friendlyAdminError(e);
      return false;
    }
  }

  async adminToggleDisabled(u: AdminUserRow): Promise<void> {
    if (!this.svc) return;
    try {
      if (u.disabled) await this.svc.adminEnableUser(u.id);
      else await this.svc.adminDisableUser(u.id);
      await this.loadAdminUsers();
    } catch (e) {
      this.error = friendlyAdminError(e);
    }
  }

  async adminResetUserPassword(u: AdminUserRow): Promise<void> {
    if (!this.svc) return;
    try {
      const r = await this.svc.adminResetPassword(u.id);
      this.resetPwd = { id: u.id, name: u.name, password: r.password, generated: r.generated };
    } catch (e) {
      this.error = friendlyAdminError(e);
    }
  }

  clearResetPassword(): void {
    this.resetPwd = null;
  }

  async adminToggleRole(u: AdminUserRow): Promise<void> {
    if (!this.svc) return;
    try {
      await this.svc.adminSetRole(u.id, u.role === "admin" ? "member" : "admin");
      await this.loadAdminUsers();
    } catch (e) {
      this.error = friendlyAdminError(e);
    }
  }

  async adminKickUser(u: AdminUserRow): Promise<void> {
    if (!this.svc) return;
    try {
      const r = await this.svc.adminKick(u.id);
      this.error = null;
      this.notice = r.kicked > 0 ? `已断开 ${r.kicked} 个连接(凭证仍有效)` : "这个人当前不在线。";
    } catch (e) {
      this.error = friendlyAdminError(e);
    }
  }

  async loadInvites(): Promise<void> {
    if (!this.svc) return;
    try {
      this.adminInvites = await this.svc.adminListInvites();
    } catch (e) {
      this.error = friendlyAdminError(e);
    }
  }

  async createInvite(note: string): Promise<void> {
    if (!this.svc) return;
    try {
      this.inviteCode = await this.svc.adminCreateInvite(note);
      await this.loadInvites();
    } catch (e) {
      this.error = friendlyAdminError(e);
    }
  }

  clearInviteCode(): void {
    this.inviteCode = null;
  }

  async revokeInvite(id: string): Promise<void> {
    if (!this.svc) return;
    try {
      await this.svc.adminRevokeInvite(id);
      await this.loadInvites();
    } catch (e) {
      this.error = friendlyAdminError(e);
    }
  }

  /** 用户详情(设备/会话数/存储);失败只报错,不弹空窗。 */
  async loadAdminUserDetail(id: string): Promise<void> {
    if (!this.svc) return;
    try {
      this.adminUserDetail = await this.svc.adminUserDetail(id);
    } catch (e) {
      this.adminUserDetail = null;
      this.error = friendlyAdminError(e);
    }
  }

  clearAdminUserDetail(): void {
    this.adminUserDetail = null;
  }

  /**
   * 拉会话列表:reset=true 从第一页重来(切筛选/冻结后),false 按游标追加下一页。
   * 类型筛选走服务端参数,不在前端过滤(否则分页会漏)。
   */
  async loadAdminConvs(reset = true): Promise<void> {
    if (!this.svc) return;
    const cursor = reset ? "" : this.adminConvCursor;
    const seq = ++this.adminConvSeq;
    try {
      const r = await this.svc.adminListConvs({
        type: this.adminConvType === "all" ? undefined : this.adminConvType,
        limit: 50,
        cursor: cursor || undefined,
      });
      if (seq !== this.adminConvSeq) return; // 期间又切了筛选/翻了页,这次结果作废
      const items = r.items ?? [];
      this.adminConvs = reset ? items : [...this.adminConvs, ...items];
      this.adminConvCursor = r.next_cursor ?? "";
      this.adminConvHasMore = Boolean(r.next_cursor);
    } catch (e) {
      this.error = friendlyAdminError(e);
    }
  }

  /** 追加下一页;没有下一页时不动(按钮也不会出现)。 */
  async loadMoreAdminConvs(): Promise<void> {
    if (!this.adminConvHasMore || !this.adminConvCursor) return;
    await this.loadAdminConvs(false);
  }

  async freezeConv(convId: string, freeze: boolean): Promise<void> {
    if (!this.svc) return;
    try {
      const r = await this.svc.adminFreezeConv(convId, freeze);
      if (!r.changed) {
        this.error = null;
        this.notice = freeze ? "本来就是冻结状态。" : "本来就是可写状态。";
      }
      // 冻结会改 updated_ts 排序,按当前筛选重拉第一页,避免列表错位。
      await this.loadAdminConvs(true);
    } catch (e) {
      this.error = friendlyAdminError(e);
    }
  }

  async loadAudit(): Promise<void> {
    if (!this.svc) return;
    try {
      this.adminAudit = await this.svc.adminAudit({
        sinceDays: this.adminAuditDays,
        limit: 200,
        action: this.adminAuditAction || undefined,
      });
    } catch (e) {
      this.error = friendlyAdminError(e);
    }
  }

  // ---------------------------------------------------------------- 服务控制面(M4)

  async loadServices(): Promise<void> {
    if (!this.svc) return;
    this.servicesLoading = true;
    try {
      this.services = (await this.svc.listServices()).map((s) => ({
        serviceId: s.service_id,
        nodeId: s.node_id,
        nodeOnline: Boolean(s.node_online),
        // 节点可能不给展示名(SVC_LIST.name 可空):退回 service_id 的后半段,别显示空白
        name: s.name || s.service_id.replace(/^[^:]+:/, "") || s.service_id,
        proto: s.proto,
        directHint: s.direct_hint === "lan" ? "lan" : "relay",
        lan: s.lan ?? "",
        source: s.source,
        via: s.via ?? "",
      }));
    } catch (e) {
      this.error = friendlyServiceError(e);
    } finally {
      this.servicesLoading = false;
    }
  }

  /** 我/群里的会话(授权到群时选目标用)。 */
  get groups(): UiConv[] {
    return this.convs.filter((c) => c.kind === "grp");
  }

  /** 发口令:只保留内存,关对话框即清(明文只出现一次)。 */
  async issueCode(ttlSeconds: number): Promise<void> {
    if (!this.svc) {
      this.error = "演示模式下没有后端,发不了口令。";
      return;
    }
    try {
      this.pair = await this.svc.issuePairCode(ttlSeconds);
    } catch (e) {
      this.error = friendlyServiceError(e);
    }
  }

  clearPairCode(): void {
    this.pair = null;
  }

  async loadGrants(): Promise<void> {
    if (!this.svc) return;
    try {
      this.grants = await this.svc.listGrants();
    } catch (e) {
      this.error = friendlyServiceError(e);
    }
  }

  /** 服务控制面的一次性刷新(挂载/解绑后调):服务清单 + 目录 + 授权。 */
  async loadServiceData(): Promise<void> {
    if (!this.svc) return;
    // loadAccount() 内部会刷 grants(设备/目录/授权同批取),不再重复请求
    await Promise.all([this.loadServices(), this.loadAccount()]);
  }

  /** 分享服务:principal 不含冒号时按人处理(服务端也会补 `user:`)。
   *  到人 → 2 小时(服务端夹 ≤7200);到群 → 长期(exp_seconds=0)。 */
  async shareService(target: string, kind: "user" | "conv"): Promise<void> {
    const svcRow = this.grantFor;
    if (!this.svc || !svcRow) return;
    try {
      await this.svc.shareService({
        serviceId: svcRow.serviceId,
        principal: kind === "conv" ? `conv:${target}` : target,
        expSeconds: kind === "conv" ? 0 : 7200,
      });
      await this.loadGrants();
      this.dialog = null;
      this.grantFor = null;
    } catch (e) {
      this.error = friendlyServiceError(e);
    }
  }

  async revokeGrant(id: string): Promise<void> {
    if (!this.svc) return;
    try {
      const ok = await this.svc.revokeGrant(id);
      this.grants = {
        held: this.grants.held,
        issued: this.grants.issued.map((g) => (g.id === id ? { ...g, revoked: true } : g)),
      };
      if (!ok) this.error = "这条授权已经不在了(可能已撤销)。";
    } catch (e) {
      this.error = friendlyServiceError(e);
    }
  }

  async loadAccount(): Promise<void> {
    if (!this.svc) return;
    try {
      const [devices, shares] = await Promise.all([this.svc.listDevices(), this.svc.listShares()]);
      // 同一 device_id 可能出现多行(多枚凭证/重复登记):按 id 合并,取最近一次活跃,
      // 任一行标了 current 就是本机 —— 否则 Svelte 的 keyed each 会直接抛 each_key_duplicate。
      const byId = new Map();
      for (const d of devices) {
        const id = d.device_id;
        const prev = byId.get(id);
        const next = {
          id,
          ua: d.ua || prev?.ua || "",
          lastSeen: Math.max(Number(d.last_seen ?? 0), prev?.lastSeen ?? 0),
          current: Boolean((d as { current?: boolean }).current) || Boolean(prev?.current),
        };
        byId.set(id, next);
      }
      this.devices = [...byId.values()].sort(
        (a, b) => Number(b.current) - Number(a.current) || b.lastSeen - a.lastSeen,
      );
      this.shares = shares.map((s) => ({
        id: s.id,
        nodeId: s.node_id,
        node: s.node ?? s.node_id,
        name: s.name || s.id.replace(/^share:[^:]*:/, ""),
        path: s.path ?? "",
        bindConv: s.bind_conv ?? "",
        online: Boolean(s.online),
        reason: (s.visible_reason ?? (s.bind_conv ? "bind_conv" : "public")) as "public" | "bind_conv" | "grant" | "owner",
        via: s.via ?? "",
      }));
      await this.loadGrants();
    } catch (e) {
      this.error = friendlyServiceError(e);
    }
  }

  async revokeDevice(id: string): Promise<void> {
    if (!this.svc) return;
    try {
      await this.svc.revokeDevice(id);
      this.devices = this.devices.filter((d) => d.id !== id);
    } catch (e) {
      this.error = friendlyServiceError(e);
    }
  }

  async changePassword(oldPwd: string, newPwd: string): Promise<boolean> {
    if (!this.svc) return false;
    try {
      await this.svc.changePassword(oldPwd, newPwd);
      return true;
    } catch (e) {
      this.error = friendlyServiceError(e);
      return false;
    }
  }

  async logout(): Promise<void> {
    // 顺序不能换:先断图(在途加载作废)→ 再登出(服务门面清自己的分区)→ 再关库删库。
    blobUrls.clear();
    blobUrls.use(null);
    if (this.svc) {
      await this.svc.logout();
      this.svc = null;
    }
    this.activeKv?.close();
    this.activeKv = null;
    if (this.activeDbName) {
      await IdbKv.deleteDatabase(this.activeDbName);
      this.activeDbName = "";
    }
    // 早期版本用固定库名 `imtree`:一并清掉,免得残留上一个账号的数据
    await IdbKv.deleteDatabase("imtree");
    this.activeEndpoint = "";
    // 本地偏好全部作废(服务器地址、命名空间映射、设备 id 都随账号走)
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith("imtree.")) localStorage.removeItem(key);
    }
    this.releaseLeader?.();
    this.releaseLeader = null;
    this.convs = [];
    this.activeId = null;
    this.deletedFiles = {};
    this.convRes = { convId: "", services: [], shares: [], loading: false };
    this.meName = "我";
    this.error = null;
    this.notice = "";
    this.searchResults = [];
    this.grantFor = null;
    this.dialog = null;
    this.services = [];
    this.grants = { held: [], issued: [] };
    this.shares = [];
    this.devices = [];
    this.pair = null;
    this.role = "member";
    this.adminUsers = [];
    this.adminInvites = [];
    this.adminConvSeq++; // 作废在途的会话列表请求,避免登出后回写
    this.adminConvs = [];
    this.adminUserDetail = null;
    this.adminConvType = "all";
    this.adminConvCursor = "";
    this.adminConvHasMore = false;
    this.adminAudit = null;
    this.adminAuditAction = "";
    this.inviteCode = null;
    this.resetPwd = null;
    this.cloud = [];
    this.engineCloud = "";
    this.logicalServer = "";
    this.filesTab = "cloud";
    this.servicesTab = "services";
    this.download = null;
    this.uploading = null;
    this.connection = "relogin";
  }

  /** 群主解散(不可逆):成员关系清空、历史保留但此后一律 404。 */
  async dissolveGroup(): Promise<void> {
    const conv = this.active;
    if (!conv || !this.svc) return;
    try {
      const revoked = await this.svc.dissolveGroup(conv.id);
      this.convs = this.convs.filter((c) => c.id !== conv.id);
      this.activeId = this.convs[0]?.id ?? null;
      this.dialog = null;
      this.notice = revoked > 0 ? `群已解散,同时撤销了 ${revoked} 条授权。` : "群已解散。";
    } catch (e) {
      this.error = friendlyGroupError(e);
    }
  }

  /** 拉本会话资源(抽屉打开 / 切会话时调)。 */
  async loadConvResources(convId: string): Promise<void> {
    if (!this.svc) return;
    this.convRes = { ...this.convRes, convId, loading: true };
    try {
      const r = await this.svc.convResources(convId);
      this.convRes = {
        convId,
        loading: false,
        services: r.services.map((x) => ({
          id: x.service_id,
          name: x.name || x.service_id.replace(/^[^:]+:/, ""),
          proto: x.proto,
          nodeId: x.node_id,
          hint: x.direct_hint,
          via: x.via ?? (x.bind_conv ? `conv:${x.bind_conv}` : ""),
        })),
        shares: r.shares.map((x) => ({
          id: x.id,
          name: x.name || x.id.replace(/^share:[^:]*:/, ""),
          node: x.node ?? x.node_id,
          path: x.path ?? "",
          online: Boolean(x.online),
          reason: x.visible_reason ?? "",
          via: x.via ?? "",
        })),
      };
    } catch (e) {
      this.convRes = { convId, services: [], shares: [], loading: false };
      this.error = friendlyServiceError(e);
    }
  }

  /** 把目录挂到会话 / 解绑(仅属主或管理员;失败信息由后端给)。 */
  async bindShareToConv(shareId: string, convId: string): Promise<void> {
    if (!this.svc) return;
    try {
      await this.svc.bindShare(shareId, convId);
      await this.loadServiceData();
      if (this.activeId === convId) await this.loadConvResources(convId);
      this.notice = "已挂到会话。";
    } catch (e) {
      this.error = friendlyServiceError(e);
    }
  }

  async unbindShare(shareId: string): Promise<void> {
    if (!this.svc) return;
    try {
      await this.svc.unbindShare(shareId);
      await this.loadServiceData();
      if (this.activeId) await this.loadConvResources(this.activeId);
      this.notice = "已解绑(此后只按授权行可见)。";
    } catch (e) {
      this.error = friendlyServiceError(e);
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

function friendlyAdminError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  const code = (e as { code?: string }).code ?? "";
  if (code === "ERR_CONFLICT" || /已存在|CONFLICT/.test(msg)) return "这个用户名已经被占用了。";
  if (code === "ERR_SCOPE_DENIED" || /最后一个管理员|自己/.test(msg)) return msg;
  if (/已核销|已使用|redeemed/.test(msg)) return "这枚邀请已经用掉了,撤不回来。";
  if (code === "ERR_RATE_LIMITED" || /429/.test(msg)) return "操作太频繁了,稍后再试(邀请有每周配额)。";
  if (code === "ERR_NOT_FOUND") return "目标不存在(可能已被删除)。";
  return msg;
}

function friendlyServiceError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (/ERR_SCOPE_DENIED/.test(msg)) return "没有权限:只有资源属主或管理员能执行此操作。";
  if (/ERR_QUOTA|429/.test(msg)) return "操作太频繁了,稍等一会儿再试。";
  if (/ERR_NOT_FOUND|404/.test(msg)) return "没找到对象(可能已被删除)。";
  if (/ERR_NOT_AUTHENTICATED|401/.test(msg)) return "登录状态失效了,请重新登录。";
  if (/ERR_METHOD_NOT_ALLOWED/.test(msg)) return "客户端与服务端版本不匹配,刷新页面试试。";
  return msg;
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
    peerReadSeq?: number;
    lastMessage?: StoredMessage;
  },
  svc: ChatService | null,
  names: Record<string, string>,
): UiConv {
  const last = item.lastMessage;
  const selfId = (svc?.self?.userId ?? "").replace(/^user:/, "");
  const peer = item.members.find((m) => m !== svc?.self?.userId);
  const title = item.name || (peer ? (names[peer] ?? peer) : item.convId);
  const msgs: UiMessage[] = last
    ? [
        {
          id: `${item.convId}-${last.seq}`,
          seq: last.seq,
          senderId: last.sender_id ?? "",
          mine: Boolean(selfId) && (last.sender_id ?? "").replace(/^user:/, "") === selfId,
          body: last.tombstone ? "这条消息已撤回" : preview(last.body),
          ts: last.msg_ts ?? 0,
          state: "sent",
          tombstone: Boolean(last.tombstone),
          kind: last.kind,
          attachments: attachmentsOf(last),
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
    peerReadSeq: item.peerReadSeq,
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
