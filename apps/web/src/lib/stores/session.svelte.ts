/**
 * stores/session.svelte.ts:会话生命周期 store(模式装配/登录/连接状态/单实例锁/登出)。
 *
 * 从 state.svelte.ts 拆出。AppState 门面保持 app.boot() / app.login() /
 * app.connection / app.error 等 API 不变;领域数据通过 app.chat / app.admin 等访问。
 * 登出清理顺序与拆分前逐字一致(先断图 → 登出门面 → 关库删库 → 清内存)。
 */
import { ChatService, IdbKv, ImtreeClient, ImtreeHttp, MemoryCredentials, WebSocketTransport } from "@imtree/core/browser";
import type { AuthOk, ServiceEvent, StorageInfo } from "@imtree/core/browser";
import { demoConvs } from "../demo.ts";
import { demoEnabled, demoOnly } from "../demoFlag.ts";
import { blobUrls } from "../blobs.ts";
import type { AppState, Connection, Screen } from "../state.svelte.ts";
import { endpoints, deviceId, deviceName, kvDbName, simpleHash, shellApp, deriveCloudAddr } from "./errors.ts";
import { toUiConv, toUiMessage } from "./mappers.ts";

function sortUiMessages<T extends { seq: number; ts: number }>(list: T[]): T[] {
  return list.sort((a, b) => {
    const aConf = a.seq > 0;
    const bConf = b.seq > 0;
    if (aConf && bConf) return a.seq - b.seq;
    if (aConf !== bConf) return aConf ? -1 : 1;
    return a.ts - b.ts;
  });
}

export class SessionStore {
  private app: AppState;

  constructor(app: AppState) {
    this.app = app;
  }

  demo = $state(false);
  screen = $state<Screen>("chats");
  connection = $state<Connection>("offline");
  /** 进入 offline 的时刻:短暂抖动(引擎/WS 1 秒级重连)不该被渲染成"连接已断开"。 */
  offlineAt = $state<number | null>(null);
  private offlineTicker: ReturnType<typeof setInterval> | null = null;
  meName = $state("我");
  meEmail = $state("");
  storage = $state<StorageInfo | null>(null);
  error = $state<string | null>(null);
  /** 真实模式下的服务门面。 */
  svc: ChatService | null = null;
  /** 是否已完成真实登录(在线或已认证掉线重连中);未登录时界面必须停在 Login。 */
  authed = $state(false);
  /** 当前门面占用的 IndexedDB 句柄与库名(切账号/登出要关掉并删库)。 */
  private activeKv: IdbKv | null = null;
  private activeDbName = "";
  /** 门面对应的 HTTP 端点(换服务器时必须重建门面)。 */
  private activeEndpoint = "";
  /** 逻辑后端服务器(桌面壳里是真实云端地址,不是 127.0.0.1 反代端口)。 */
  private logicalServer = "";
  /** 开发期事件流水(见文件末尾的 DEV 块);生产构建里是空函数。 */
  devLog: (brief: string) => void = () => {};
  /** 当前打开的对话框。 */
  dialog = $state<null | "new" | "group" | "pair" | "grant" | "temp" | "share" | "qr-scan" | "qr-approve">(null);
  /** 待审批的扫码登录 request_id。 */
  qrApproveId = $state<string>("");
  private listenersInstalled = false;
  /** 壳内 `--conv=`/Toast 冷启动带来的初始会话只取一次。 */
  private initialConvChecked = false;
  private notifyLastAt = new Map<string, number>();
  /** 一次性提示(解散撤销了几条授权之类),5 秒后自动消失。 */
  private _notice = $state("");
  private noticeTimer: ReturnType<typeof setTimeout> | null = null;
  get notice(): string {
    return this._notice;
  }
  set notice(v: string) {
    if (this.noticeTimer !== null) {
      clearTimeout(this.noticeTimer);
      this.noticeTimer = null;
    }
    this._notice = v;
    if (v) {
      this.noticeTimer = setTimeout(() => {
        this._notice = "";
        this.noticeTimer = null;
      }, 5000);
    }
  }
  /** 是否运行在桌面壳里(Wails 注入了 window.go)。 */
  shellMode = $state(false);
  /** 我的角色(admin 才渲染管理台入口)。 */
  role = $state<string>("member");
  get isAdmin(): boolean {
    return this.role === "admin";
  }
  /** 另一个标签页已持有连接(同 device_id 会互相顶号,所以这里主动让位)。 */
  leaderBlocked = $state(false);
  private releaseLeader: (() => void) | null = null;
  private tabId =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `tab-${Math.random().toString(36).slice(2)}`;
  private bc: BroadcastChannel | null = null;
  private yieldWaiters = new Map<string, () => void>();

  private ensureLeaderChannel(): BroadcastChannel | null {
    if (typeof BroadcastChannel === "undefined") return null;
    if (!this.bc) {
      this.bc = new BroadcastChannel("imtree:leader");
      this.bc.onmessage = (ev) => {
        const msg = ev.data as { type?: string; from?: string; to?: string } | null;
        if (!msg || msg.from === this.tabId) return;
        if (msg.type === "takeover" && (this.releaseLeader || this.svc)) {
          void this.yieldLeadership(msg.from ?? "");
        } else if (msg.type === "yielded" && msg.to === this.tabId) {
          const w = this.yieldWaiters.get(this.tabId);
          if (w) {
            this.yieldWaiters.delete(this.tabId);
            w();
          }
        }
      };
    }
    return this.bc;
  }

  private async yieldLeadership(requester: string): Promise<void> {
    if (this.svc) {
      try {
        await this.svc.dispose();
      } catch {
        /* ignore */
      }
      this.svc = null;
    }
    this.activeKv?.close();
    this.activeKv = null;
    blobUrls.clear();
    this.authed = false;
    this.connection = "offline";
    this.leaderBlocked = true;
    const rel = this.releaseLeader;
    this.releaseLeader = null;
    rel?.();
    try {
      this.bc?.postMessage({ type: "yielded", from: this.tabId, to: requester });
    } catch {
      /* ignore */
    }
  }

  /** 我的裸用户 id(界面判断"这条是不是我"、授权列表里的"我自己")。 */
  get meId(): string {
    return (this.svc?.self?.userId ?? "").replace(/^user:/, "");
  }


  // ---------------------------------------------------------------- 模式装配

  /** 启动:默认登录页;带 `?server=` 则连真链;桌面/手机壳里没有 query → 登录页(让用户填服务器)。
   *  离线演示默认关闭；只有配置/设置显式开启（VITE_ENABLE_DEMO=1、localStorage imtree.demoEnabled=1）后
   *  登录页才显示入口；`?demo=1` 仍作为显式开关直接进入演示。 */
  async boot(forceLeader = false): Promise<void> {
    const params = new URLSearchParams(location.search);
    const server = params.get("server");
    const wantDemo = (demoOnly() || params.get("demo") === "1") && demoEnabled();
    // 壳里(有 window.go)拿不到 ?server=:不能让用户卡在演示数据里,直接进登录页填地址
    const inShell = Boolean(shellApp());
    this.shellMode = inShell;
    this.installDeepLinkListeners();
    if (wantDemo) {
      this.enterDemo();
      return;
    }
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
            const cloud = deriveCloudAddr(last.backend);
            if (cloud) this.app.engineCloud = cloud;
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
    if (!server) {
      this.demo = false;
      // 普通浏览器裸访根路径 `/`: 默认进登录页（如有上次登录过的服务器则尝试自动续上，无凭证自然留在登录页）。
      const raw = localStorage.getItem("imtree.lastServer");
      if (raw) {
        try {
          const last = JSON.parse(raw) as { backend?: string };
          if (last.backend) {
            if (!(await this.claimLeadership(forceLeader))) return;
            await this.connectReal(last.backend);
            return;
          }
        } catch {
          /* ignore */
        }
      }
      this.connection = "relogin";
      return;
    }
    this.demo = false;
    if (!(await this.claimLeadership(forceLeader))) return;
    await this.connectReal(server);
  }

  /** 进入离线演示:不连后端、不写真实账号库;壳里也允许。
   *  纯演示站(VITE_DEMO_ONLY)直接落在「服务」页:演示重点是用户/群关系转发资源,
   *  聊天只是载体;普通演示入口(?demo=1 / 设置开启)仍落在对话页。 */
  enterDemo(): void {
    this.authed = false;
    this.demo = true;
    this.screen = demoOnly() ? "services" : "chats";
    if (demoOnly()) this.app.servicesTab = "services";
    this.connection = "offline";
    this.offlineAt = null;
    this.error = null;
    this.role = "member";
    this.form();
  }

  /** 从离线演示返回登录页(壳里可重新填服务器)。 */
  leaveDemo(): void {
    this.authed = false;
    this.demo = false;
    this.connection = "relogin";
    this.offlineAt = null;
    this.error = null;
    this.app.convs = [];
    this.app.activeId = "";
    this.screen = "chats";
  }

  private isNarrow(): boolean {
    return (
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(max-width: 760px)").matches
    );
  }

  private form(): void {
    this.app.convs = demoConvs();
    const first = this.app.convs[0]?.id;
    if (first && !this.isNarrow()) this.app.select(first);
  }

  /**
   * 单活动标签页(Web Locks)。同 device_id 的第二条连接会被服务端判为顶号,
   * 而两个标签页共用一份 refresh 还会因轮换竞争触发"重放"。
   * 拿不到锁就让位,由界面提示"已在别处打开",而不是两边都连。
   */
  async claimLeadership(force = false): Promise<boolean> {
    this.ensureLeaderChannel();
    if (this.releaseLeader) {
      this.leaderBlocked = false;
      return true;
    }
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

  /** 用户在"已在别处打开"的提示里选择在此接管:通过 BroadcastChannel 通知旧页释放锁后再正常抢锁。 */
  async forceTakeOver(): Promise<void> {
    this.error = null;
    const ch = this.ensureLeaderChannel();
    if (ch) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.yieldWaiters.delete(this.tabId);
          resolve();
        }, 1500);
        this.yieldWaiters.set(this.tabId, () => {
          clearTimeout(timer);
          resolve();
        });
        ch.postMessage({ type: "takeover", from: this.tabId });
      });
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      if (await this.claimLeadership(false)) {
        await this.boot(false);
        return;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    this.error = "另一个标签页未响应释放请求，请先关闭旧标签页后重试。";
  }

  /** 壳模式下上线后按配置自动启动/配对本机转发引擎(静默 best-effort，不阻断聊天)。 */
  private async tryAutoStartEngine(opts: { allowPair: boolean }): Promise<void> {
    if (!this.shellMode || !this.svc) return;
    if (localStorage.getItem("imtree.autoEngine") === "0") return;
    const api = shellApp();
    if (!api || typeof api.EngineStatus !== "function" || typeof api.StartEngine !== "function") return;
    try {
      const st = await api.EngineStatus();
      if (st?.running) return;
      let caMode = (globalThis as unknown as { __imtreeAndroid?: boolean }).__imtreeAndroid ? "self" : "public";
      let caPath = "";
      let cloud = localStorage.getItem("imtree.engineCloud") || this.app.engineCloud;
      const raw = localStorage.getItem("imtree.lastServer");
      if (raw) {
        try {
          const last = JSON.parse(raw) as { backend?: string; caMode?: string; caPath?: string };
          if (last.caMode === "public" || last.caMode === "self") caMode = last.caMode;
          if (typeof last.caPath === "string") caPath = last.caPath;
          if (!cloud && last.backend) cloud = deriveCloudAddr(last.backend);
        } catch {
          /* ignore */
        }
      }
      if (!cloud) return;
      try {
        await api.StartEngine(cloud, caMode, caPath, "", {});
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (opts.allowPair && msg.includes("缺少配对口令")) {
          const pair = await this.svc.issuePairCode(900);
          await api.StartEngine(cloud, caMode, caPath, pair.code, {});
        }
      }
    } catch {
      /* 引擎自动启动失败不阻断聊天主流程 */
    }
  }

  /** 壳模式下上线后按配置自动启动本机嵌入式资源节点(若临期则先静默续期;best-effort 不阻断聊天)。 */
  private async tryAutoStartLocalNode(): Promise<void> {
    if (!this.shellMode || !this.svc) return;
    const api = shellApp();
    if (
      !api ||
      typeof api.NodeStatus !== "function" ||
      typeof api.NodeStart !== "function"
    ) {
      return;
    }
    try {
      const st = await api.NodeStatus();
      if (!st?.enrolled || !st.autoStart || st.running) return;
      if ((st.services?.length ?? 0) === 0 && (st.shares?.length ?? 0) === 0) return;

      if (
        st.needsRenew &&
        typeof api.NodePrepareCSR === "function" &&
        typeof api.NodeCompleteRenew === "function"
      ) {
        try {
          const csr = await api.NodePrepareCSR(Boolean(st.hasLanCert));
          const res = await this.svc.renewNode(st.nodeId, {
            csr_pem: csr.csrPem,
            ...(csr.lanCsrPem ? { lan_csr_pem: csr.lanCsrPem } : {}),
          });
          await api.NodeCompleteRenew({
            nodeId: res.node_id,
            name: res.name,
            owner: res.owner,
            certPem: res.cert_pem,
            caPem: res.ca_pem,
            certSerial: res.cert_serial,
            certExpiresAt: res.cert_expires_at,
            lanCertPem: res.lan_cert_pem,
            lanCertSerial: res.lan_cert_serial,
            lanCertExpiresAt: res.lan_cert_expires_at,
          });
        } catch {
          /* 续期失败仍尝试启动,界面可见真实状态 */
        }
      }

      let cloud = st.cloudAddr || "";
      if (!cloud) {
        const raw = localStorage.getItem("imtree.lastServer");
        if (raw) {
          try {
            const last = JSON.parse(raw) as { backend?: string };
            if (last.backend) cloud = deriveCloudAddr(last.backend, "8445");
          } catch {
            /* ignore */
          }
        }
      }
      if (!cloud) return;
      await api.NodeStart(cloud);
    } catch {
      /* 自动启动本机节点失败不阻断聊天主流程 */
    }
  }

  /** 注册:邀请码建号(免鉴权 HTTP)+ 立刻按用户名口令登录(服务端注册只建号、不发凭证)。 */
  async register(
    server: string,
    inviteCode: string,
    username: string,
    password: string,
    logicalServer?: string,
    email?: string,
    emailCode?: string,
  ): Promise<void> {
    this.error = null;
    this.connection = "connecting";
    try {
      const ep = endpoints(server);
      const http = new ImtreeHttp({ baseUrl: ep.http, accessToken: () => undefined });
      const uname = username.trim();
      await http.redeemInvite(
        inviteCode,
        uname,
        password,
        email && emailCode ? { email, emailCode } : undefined,
      );
      await this.login(server, uname, password, logicalServer);
    } catch (e) {
      this.connection = "relogin";
      if (!this.error) this.error = e instanceof Error ? e.message : String(e);
      throw e;
    }
  }

  /**
   * 先在临时客户端上完成鉴权(拿到不可变 user_id + 凭证),再把凭证写入按 user_id 分段的
   * IndexedDB,最后打开正式 ChatService 走 refresh 续上。
   *
   * 为什么必须两步:口令登录时用户可能填用户名/用户 ID/邮箱,注册时甚至先只有用户名;
   * 若按输入值分库,同一个账号换种登录方式就会落到不同的库,历史消息凭空消失。
   */
  private async authenticateAndOpen(
    server: string,
    logicalServer: string | undefined,
    authFn: (client: ImtreeClient) => Promise<AuthOk>,
  ): Promise<void> {
    this.error = null;
    this.connection = "connecting";
    const ep = endpoints(server);
    const targetLogical = logicalServer || server;
    const tmp = new ImtreeClient({
      deviceId: deviceId(),
      deviceName: deviceName(),
      credentials: new MemoryCredentials(),
      transport: async () => WebSocketTransport.create({ url: ep.ws }),
    });
    let ok: AuthOk;
    try {
      await tmp.connect();
      ok = await authFn(tmp);
    } finally {
      // 临时连接只用来鉴权;必须在正式门面连接前关掉,避免同 device_id 互相顶号
      tmp.close();
    }
    const uid = ok.user_id.replace(/^user:/, "");
    const dbName = this.namespaceDb(targetLogical, uid);
    // 凭证格式与 KvCredentials 对齐(kv 分区, key=credentials),但不带旧 spentRefreshHash
    const kv = await IdbKv.open(dbName);
    try {
      await kv.put("kv", "credentials", {
        deviceId: deviceId(),
        accessToken: ok.access_token,
        refreshToken: ok.refresh_token,
        expiresAt: ok.expires_at,
      });
    } finally {
      kv.close();
    }
    // 旧门面(可能是上一个账号/失败态)必须关掉并清内存缓存,防止串库
    if (this.svc) {
      try {
        await this.svc.dispose();
      } catch {
        /* ignore */
      }
      this.svc = null;
    }
    this.activeKv?.close();
    this.activeKv = null;
    this.activeDbName = "";
    this.activeEndpoint = "";
    blobUrls.clear();
    await this.ensureService(server, targetLogical, uid);
    const svc = this.svc;
    if (!svc) throw new Error("服务启动失败");
    await svc.start();
    this.meName = svc.self?.name ?? this.meName;
    this.meEmail = svc.self?.email ?? "";
    this.storage = svc.self?.storage ?? null;
    this.demo = false;
    this.authed = true;
    this.connection = "online";
    await this.app.admin.loadRole();
    void this.tryAutoStartEngine({ allowPair: true });
    void this.tryAutoStartLocalNode();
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
      logicalServer: targetLogical === "dev" ? ep.http : targetLogical,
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
      logicalServer: targetLogical === "dev" ? ep.http : targetLogical,
      deviceId: deviceId(),
      deviceName: deviceName(),
      kv,
    });
    this.svc = svc;
    // 缩略图/下载都要 Bearer:统一交给 blob URL 缓存(带 LRU,切会话不炸内存)
    blobUrls.use((fileId, size) => svc.thumbnail(fileId, size));
    svc.subscribe((ev) => this.onServiceEvent(ev));
    // 离线冷启动：若本地已有凭证且能恢复 self_profile/user_names，先进入主界面展示本地缓存与待发队列；
    // 只有服务端明确拒绝凭证(auth_failed)时才退回登录页。
    const hasCreds = Boolean(await kv.get("kv", "credentials").catch(() => undefined));
    if (hasCreds && (await svc.restoreOfflineCache())) {
      this.meName = svc.self?.name ?? "我";
      this.meEmail = svc.self?.email ?? "";
      this.storage = svc.self?.storage ?? null;
      this.role = svc.self?.role ?? "member";
      this.authed = true;
      this.connection = "offline";
      this.markOffline(true);
    }
    // 有 refresh 就直接续上;没有(或已吊销)会转 auth_failed,界面据此切登录页
    void svc.start().catch(() => {});
  }

  private installDeepLinkListeners(): void {
    if (this.listenersInstalled || typeof window === "undefined") return;
    this.listenersInstalled = true;
    const w = window as unknown as {
      runtime?: { EventsOn?: (event: string, cb: (...args: unknown[]) => void) => () => void };
    };
    if (typeof w.runtime?.EventsOn === "function") {
      w.runtime.EventsOn("app:open-conv", (cid) => {
        if (typeof cid === "string" && cid) this.openConvById(cid);
      });
    }
    window.addEventListener("imtree:open-conv", (ev) => {
      const cid = (ev as CustomEvent<string>).detail;
      if (typeof cid === "string" && cid) this.openConvById(cid);
    });
    window.addEventListener("imtree:qr-link", (ev) => {
      const raw = (ev as CustomEvent<string>).detail;
      if (typeof raw === "string" && raw) this.handleQrLink(raw);
    });
    if (typeof navigator !== "undefined" && navigator.serviceWorker) {
      navigator.serviceWorker.addEventListener("message", (ev) => {
        const data = ev.data as { type?: string; convId?: string } | null;
        if (data?.type === "open-conv" && data.convId) this.openConvById(data.convId);
      });
    }
    const handleHash = () => {
      const h = location.hash || "";
      const convMatch = h.match(/^#conv=([^&]+)/);
      if (convMatch) {
        this.openConvById(decodeURIComponent(convMatch[1]));
        history.replaceState(null, "", location.pathname + location.search);
        return;
      }
      const qrMatch =
        h.match(/#\/?qr#([a-zA-Z0-9_-]+)/) ||
        h.match(/^#qr=([a-zA-Z0-9_-]+)/) ||
        (location.pathname === "/qr" ? h.match(/^#([a-zA-Z0-9_-]+)$/) : null);
      if (qrMatch && this.authed) {
        this.qrApproveId = qrMatch[1];
        this.dialog = "qr-approve";
        history.replaceState(null, "", location.pathname + location.search);
      }
    };
    handleHash();
    window.addEventListener("hashchange", handleHash);
  }

  openConvById(convId: string): void {
    const id = convId.trim();
    if (!id) return;
    this.screen = "chats";
    this.app.select(id);
  }

  /** 从扫码/深链文本里提取登录请求 id：兼容 `/qr#<id>`、`imtree://qr#<id>` 与落地页的 `imtree://qr?server=…&id=<id>`。 */
  private extractQrRequestId(raw: string): string {
    const s = raw.trim();
    if (!s) return "";
    const hashMatch = s.match(/\/qr#([A-Za-z0-9_-]+)/);
    if (hashMatch) return hashMatch[1];
    const schemeMatch = s.match(/^imtree:\/\/qr(?:[?#](.*))?$/i);
    if (schemeMatch) {
      const rest = schemeMatch[1] ?? "";
      const byQuery = rest.match(/(?:^|&)id=([A-Za-z0-9_-]+)/);
      if (byQuery) return byQuery[1];
      const byHash = rest.match(/^([A-Za-z0-9_-]+)/);
      if (byHash) return byHash[1];
    }
    const alt = s.match(/#\/?qr#([A-Za-z0-9_-]+)/) || s.match(/^#?qr=([A-Za-z0-9_-]+)/);
    return alt ? alt[1] : "";
  }

  handleQrLink(raw: string): void {
    const s = raw.trim();
    const qrId = this.extractQrRequestId(s);
    if (qrId) {
      this.qrApproveId = qrId;
      this.dialog = "qr-approve";
      return;
    }
    const shareMatch = s.match(/\/s#([a-zA-Z0-9_.-]+)/);
    if (shareMatch) {
      window.open(s, "_blank", "noopener,noreferrer");
      return;
    }
    this.error = "未识别的二维码内容（支持扫码登录 /qr# 与临时分享 /s# 链接）。";
  }

  private maybeNotifyIncoming(convId: string, convName: string, senderName: string, body: string): void {
    if (typeof document === "undefined") return;
    const isBg = document.hidden || this.screen !== "chats" || this.app.activeId !== convId;
    if (!isBg) return;
    const now = Date.now();
    const last = this.notifyLastAt.get(convId) ?? 0;
    if (now - last < 1500) return;
    this.notifyLastAt.set(convId, now);
    const title = convName || senderName || "imtree 新消息";
    const snippet = body ? `${senderName ? `${senderName}: ` : ""}${body.slice(0, 80)}` : "收到一条新消息";
    const shell = shellApp();
    if (typeof shell?.Notify === "function") {
      void shell.Notify(title, snippet, convId).catch(() => {});
      return;
    }
    if (typeof Notification !== "undefined" && Notification.permission === "granted") {
      try {
        const n = new Notification(title, { body: snippet, tag: `imtree-${convId}` });
        n.onclick = () => {
          window.focus();
          this.openConvById(convId);
          n.close();
        };
      } catch {
        /* ignore */
      }
    }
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
    // 曾经只用 connection==="relogin"：登录中/连接失败时 connection 是 connecting/offline，
    // App 会提前渲染聊天壳，看起来像"没连上就跳转了页面"。以 authed 为准：未认证必须停在 Login。
    return !this.demo && (!this.authed || this.connection === "relogin");
  }

  private onServiceEvent(ev: ServiceEvent): void {
    this.devLog(ev.kind === "error" ? `ERR ${ev.error.message}` : ev.kind === "convs" ? `convs ${ev.items.length}` : ev.kind);
    if (ev.kind === "state") {
      this.connection =
        ev.state === "online" ? "online" : ev.state === "auth_failed" ? "relogin" : ev.state === "connecting" ? "connecting" : "offline";
      this.markOffline(this.connection === "offline");
      if (ev.state === "online") {
        this.authed = true;
      } else if (ev.state === "auth_failed") {
        this.authed = false;
      }
      // 冷启动(缓存凭证直接续上)不会走 login(),角色要在这里补取一次,
      // 否则管理员刷新页面后"管理"入口凭空消失(实测踩到)。
      if (ev.state === "online" && this.svc) {
        const name = this.svc.self?.name;
        if (name) this.meName = name;
        this.meEmail = this.svc.self?.email ?? "";
        if (this.svc.self?.storage) this.storage = this.svc.self.storage;
        void this.app.admin.loadRole();
        void this.tryAutoStartEngine({ allowPair: false });
        void this.tryAutoStartLocalNode();
        if (!this.initialConvChecked) {
          this.initialConvChecked = true;
          const api = shellApp() as unknown as { TakeInitialConv?: () => Promise<string> } | undefined;
          if (typeof api?.TakeInitialConv === "function") {
            void api
              .TakeInitialConv()
              .then((cid) => {
                if (typeof cid === "string" && cid) this.openConvById(cid);
              })
              .catch(() => {});
          }
        }
      }
      return;
    }
    if (ev.kind === "error") {
      this.error = ev.error.message;
      return;
    }
    if (ev.kind === "convs") {
      this.app.convs = ev.items.map((item) => toUiConv(item, this.svc, ev.names));
      // 首屏没有选中项时自动打开第一条;已有选中项则重拉它的消息
      // (登录/重连后 convs 会再发一次,此时旧消息可能还没拉过)
      const first = this.app.convs[0];
      if (!this.app.activeId && first && this.screen === "chats" && !this.isNarrow()) this.app.select(first.id);
      else void this.app.reloadActive();
      return;
    }
    if (ev.kind === "message") {
      const conv = this.app.convs.find((c) => c.id === ev.convId);
      if (!conv) return;
      const m = toUiMessage(ev.message, this.svc?.self?.userId ?? "");
      const cid = ev.message.client_msg_id;
      const i = conv.messages.findIndex(
        (x) => (m.seq > 0 && x.seq === m.seq) || (Boolean(cid) && x.clientMsgId === cid),
      );
      if (i >= 0) conv.messages[i] = m;
      else {
        conv.messages.push(m);
        if (!m.mine && !m.tombstone && m.seq > conv.readSeq) {
          this.maybeNotifyIncoming(ev.convId, conv.name, this.app.displayName(m.senderId), m.body || (m.attachments?.length ? "[附件]" : ""));
        }
      }
      sortUiMessages(conv.messages);
      return;
    }
  }

  // ---------------------------------------------------------------- 命令

  async login(server: string, identifier: string, password: string, logicalServer?: string): Promise<void> {
    try {
      await this.authenticateAndOpen(server, logicalServer, (c) => c.authPassword(identifier, password));
    } catch (e) {
      this.connection = "relogin";
      if (!this.error) this.error = e instanceof Error ? e.message : String(e);
      throw e;
    }
  }

  async loginWithEmailCode(server: string, email: string, code: string, logicalServer?: string): Promise<void> {
    try {
      await this.authenticateAndOpen(server, logicalServer, (c) => c.authEmailCode(email, code));
    } catch (e) {
      this.connection = "relogin";
      if (!this.error) this.error = e instanceof Error ? e.message : String(e);
      throw e;
    }
  }

  /**
   * 扫码临时登录核销完成后的正式建链:
   * 必须先把 redeemed 的 device_id 写入 localStorage("imtree.device")，
   * 确保后续 ChatService/WebSocket 使用完全一致的设备 ID。
   */
  async completeQrLogin(
    server: string,
    res: { user_id: string; device_id: string; access_token: string; refresh_token: string; expires_at: string },
    logicalServer?: string,
  ): Promise<void> {
    this.error = null;
    this.connection = "connecting";
    try {
      localStorage.setItem("imtree.device", res.device_id);
      const targetLogical = logicalServer || server;
      const uid = res.user_id.replace(/^user:/, "");
      const dbName = this.namespaceDb(targetLogical, uid);
      const kv = await IdbKv.open(dbName);
      try {
        await kv.put("kv", "credentials", {
          deviceId: res.device_id,
          accessToken: res.access_token,
          refreshToken: res.refresh_token,
          expiresAt: res.expires_at,
        });
      } finally {
        kv.close();
      }
      if (this.svc) {
        try {
          await this.svc.dispose();
        } catch {
          /* ignore */
        }
        this.svc = null;
      }
      this.activeKv?.close();
      this.activeKv = null;
      this.activeDbName = "";
      this.activeEndpoint = "";
      blobUrls.clear();
      await this.ensureService(server, targetLogical, uid);
      const svc = this.svc;
      if (!svc) throw new Error("服务启动失败");
      await svc.start();
      this.meName = svc.self?.name ?? this.meName;
      this.meEmail = svc.self?.email ?? "";
      this.storage = svc.self?.storage ?? null;
      this.demo = false;
      this.authed = true;
      this.connection = "online";
      await this.app.admin.loadRole();
      void this.tryAutoStartEngine({ allowPair: true });
      void this.tryAutoStartLocalNode();
    } catch (e) {
      this.connection = "relogin";
      if (!this.error) this.error = e instanceof Error ? e.message : String(e);
      throw e;
    }
  }

  /** 免登录能力探测/发码(登录页用,不带任何 token)。 */
  fetchAuthCapabilities(server: string): Promise<{ email_code_enabled: boolean; email_login_enabled?: boolean }> {
    const http = new ImtreeHttp({ baseUrl: endpoints(server).http, accessToken: () => undefined });
    return http.authCapabilities();
  }

  sendLoginEmailCode(server: string, email: string): Promise<{ status: string; cooldown_secs: number }> {
    const http = new ImtreeHttp({ baseUrl: endpoints(server).http, accessToken: () => undefined });
    return http.sendLoginEmailCode(email);
  }

  sendRegisterEmailCode(server: string, email: string, inviteCode: string): Promise<{ status: string; cooldown_secs: number }> {
    const http = new ImtreeHttp({ baseUrl: endpoints(server).http, accessToken: () => undefined });
    return http.sendRegisterEmailCode(email, inviteCode);
  }

  sendResetPasswordEmailCode(server: string, email: string): Promise<{ status: string; cooldown_secs: number }> {
    const http = new ImtreeHttp({ baseUrl: endpoints(server).http, accessToken: () => undefined });
    return http.sendResetPasswordEmailCode(email);
  }

  resetPasswordByEmailCode(server: string, email: string, code: string, newPassword: string): Promise<{ status: string }> {
    const http = new ImtreeHttp({ baseUrl: endpoints(server).http, accessToken: () => undefined });
    return http.resetPasswordByEmailCode(email, code, newPassword);
  }

  async refreshStorage(): Promise<void> {
    if (!this.svc) return;
    try {
      const me = await this.svc.myProfile();
      if (me.storage) this.storage = me.storage;
    } catch {
      /* ignore */
    }
  }

  // ---------------------------------------------------------------- 账号 / 登出

  async logout(): Promise<void> {
    // 顺序不能换:先断图(在途加载作废)→ 清理壳侧引擎/反代/挂载与 engine.json → 再登出门面 → 关库删库。
    blobUrls.clear();
    blobUrls.use(null);
    const api = shellApp();
    if (api) {
      if (typeof api.LogoutCleanup === "function") {
        await api.LogoutCleanup().catch(() => {});
      } else {
        const drive = localStorage.getItem("imtree.mountDrive") || "W:";
        await api.UnmountDrive?.(drive).catch(() => {});
        await api.StopMount?.().catch(() => {});
        await api.StopEngine?.().catch(() => {});
      }
    }
    if (this.svc) {
      try {
        if (typeof navigator !== "undefined" && navigator.serviceWorker) {
          const reg = await Promise.race([
            navigator.serviceWorker.ready,
            new Promise<null>((r) => setTimeout(() => r(null), 500)),
          ]);
          const sub = reg ? await reg.pushManager?.getSubscription?.() : null;
          if (sub) {
            const ep = sub.endpoint;
            await sub.unsubscribe().catch(() => {});
            const listed = await this.svc.listPushSubscriptions().catch(() => ({ subscriptions: [] }));
            for (const row of listed.subscriptions ?? []) {
              if (row.endpoint === ep) await this.svc.deletePushSubscription(row.id).catch(() => {});
            }
          }
        }
      } catch {
        /* 推送退订尽力而为，不阻断登出 */
      }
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
    this.app.convs = [];
    this.app.activeId = null;
    this.app.deletedFiles = {};
    this.app.convRes = { convId: "", services: [], shares: [], loading: false };
    this.meName = "我";
    this.meEmail = "";
    this.storage = null;
    this.error = null;
    if (this.noticeTimer !== null) {
      clearTimeout(this.noticeTimer);
      this.noticeTimer = null;
    }
    this.notice = "";
    this.app.searchResults = [];
    this.app.grantFor = null;
    this.dialog = null;
    this.app.services = [];
    this.app.nodes = [];
    this.app.grants = { held: [], issued: [] };
    this.app.shares = [];
    this.app.devices = [];
    this.app.pair = null;
    this.role = "member";
    this.app.adminUsers = [];
    this.app.adminNodes = [];
    this.app.adminInvites = [];
    this.app.admin.bumpConvSeq(); // 作废在途的会话列表请求,避免登出后回写
    this.app.adminConvs = [];
    this.app.adminUserDetail = null;
    this.app.adminConvType = "all";
    this.app.adminConvCursor = "";
    this.app.adminConvHasMore = false;
    this.app.adminAudit = null;
    this.app.adminAuditAction = "";
    this.app.inviteCode = null;
    this.app.resetPwd = null;
    this.app.cloud = [];
    this.app.engineCloud = "";
    this.logicalServer = "";
    this.app.filesTab = "cloud";
    this.app.servicesTab = "services";
    this.app.download = null;
    this.app.uploading = null;
    this.authed = false;
    this.connection = "relogin";
  }


}
