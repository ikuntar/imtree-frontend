/**
 * stores/errors.ts:环境探测(端点/设备/本地库名/壳 API)与错误人话翻译。
 *
 * 从 state.svelte.ts 拆出:这些是领域无关的纯函数,各领域 store 与界面共用。
 */

/**
 * 端点解析。
 *  - `server=dev`:同源,由 Vite 开发服务器反代到本机 imtreed(免自签证书、免后端 CORS);
 *  - 其他值:直连(生产形态,需要可信 HTTPS 与 allowed_origins)。
 */
export function endpoints(server: string): { http: string; ws: string } {
  if (server === "dev") {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    return { http: location.origin, ws: `${proto}//${location.host}/ws` };
  }
  const base = server.replace(/\/+$/, "");
  return { http: base, ws: base.replace(/^http/, "ws") + "/ws" };
}

export function deviceId(): string {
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
export function simpleHash(s: string): string {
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

export type LocalNodeServiceCfg = {
  key: string;
  name: string;
  proto: string;
  localAddr: string;
  bindConv?: string;
};

export type LocalNodeShareCfg = {
  name: string;
  path: string;
  bindConv?: string;
  readOnly: boolean;
};

export type LocalNodeLanRelayCfg = {
  enabled: boolean;
  listen: string;
  advertise: string;
};

export type LocalNodeStatus = {
  enrolled: boolean;
  running: boolean;
  connected: boolean;
  autoStart: boolean;
  hasLanCert: boolean;
  needsRenew: boolean;
  nodeId: string;
  name: string;
  owner: string;
  cloudAddr: string;
  certSerial: string;
  certExpiresAt: string;
  lanCertExpiresAt: string;
  lastErr: string;
  suggestedLanIp: string;
  services: LocalNodeServiceCfg[];
  shares: LocalNodeShareCfg[];
  lanRelay: LocalNodeLanRelayCfg;
};

export type LocalNodeCSRBundle = {
  csrPem: string;
  lanCsrPem?: string;
};

export type LocalNodeEnrollResult = {
  nodeId: string;
  name?: string;
  owner: string;
  certPem: string;
  caPem?: string;
  certSerial: string;
  certExpiresAt: string;
  lanCertPem?: string;
  lanCertSerial?: string;
  lanCertExpiresAt?: string;
};

export type LocalNodeConfigUpdate = {
  cloudAddr: string;
  autoStart: boolean;
  services: LocalNodeServiceCfg[];
  shares: LocalNodeShareCfg[];
  lanRelay: LocalNodeLanRelayCfg;
};

/** 桌面/Android 壳通过 Wails 注入的 API(浏览器里没有)。 */
export type ShellApi = {
  StartProxy: (backend: string, caMode: string, caPath: string) => Promise<string>;
  PickCAFile?: () => Promise<string>;
  LogoutCleanup?: () => Promise<unknown>;
  StopEngine?: () => Promise<void>;
  StopMount?: () => Promise<void>;
  UnmountDrive?: (drive: string) => Promise<void>;
  MountToken?: () => Promise<string>;
  EngineStatus?: () => Promise<{ running: boolean }>;
  StartEngine?: (
    cloud: string,
    caMode: string,
    caPath: string,
    code: string,
    mappings: Record<string, string>,
  ) => Promise<unknown>;
  DefaultNodeCloud?: (host: string) => Promise<string>;
  NodeStatus?: () => Promise<LocalNodeStatus>;
  NodePrepareCSR?: (wantLan: boolean) => Promise<LocalNodeCSRBundle>;
  NodeCompleteEnroll?: (res: LocalNodeEnrollResult, cloudAddr: string) => Promise<LocalNodeStatus>;
  NodeCompleteRenew?: (res: LocalNodeEnrollResult) => Promise<LocalNodeStatus>;
  NodeSaveConfig?: (cfg: LocalNodeConfigUpdate) => Promise<LocalNodeStatus>;
  NodeStart?: (cloudAddr: string) => Promise<LocalNodeStatus>;
  NodeStop?: () => Promise<void>;
  NodeReset?: () => Promise<void>;
  PickDirectory?: () => Promise<string>;
  QuitApp?: () => Promise<void>;
  GetCloseToTray?: () => Promise<boolean>;
  SetCloseToTray?: (v: boolean) => Promise<void>;
  GetAutoStart?: () => Promise<boolean>;
  SetAutoStart?: (enable: boolean) => Promise<void>;
  Notify?: (title: string, body: string, convId: string) => Promise<void>;
  /** 桌面壳冷启动（Toast 点击/`--conv=`）带来的初始会话 id，取一次即清。 */
  TakeInitialConv?: () => Promise<string>;
  FocusConv?: (convId: string) => Promise<void>;
};

/** 从服务器 URL 推导默认云端帧地址(支持 IPv4/域名/IPv6 字面量)。 */
export function deriveCloudAddr(server: string, framePort = "8444"): string {
  const s = server.trim();
  if (!s || s === "dev") return "";
  try {
    const u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
    const host = u.hostname;
    if (!host) return "";
    const formatted = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
    return `${formatted}:${framePort}`;
  } catch {
    return "";
  }
}

/**
 * 组装聚合挂载 specs: 同名共享目录在不同节点下自动加节点前缀去重，
 * 优先匹配 pkg/nodecore 的独立目录服务(`share:<nodeId>:<name>`)，
 * 再回退旧节点的单 WebDAV 服务(`<nodeId>:webdav`)，并去重同一服务的 MapService 调用。
 */
export async function buildMountSpecs(
  shares: Array<{ id?: string; nodeId: string; name: string }>,
  services: Array<{ serviceId: string }>,
  mapFn: (serviceId: string) => Promise<string>,
): Promise<{ specs: Array<{ prefix: string; upstream: string }>; missing: string[]; mappedServiceIds: string[] }> {
  const nameCounts = new Map<string, number>();
  for (const sh of shares) {
    nameCounts.set(sh.name, (nameCounts.get(sh.name) ?? 0) + 1);
  }
  const addrBySvc = new Map<string, string>();
  const usedPrefix = new Set<string>();
  const specs: Array<{ prefix: string; upstream: string }> = [];
  const missing: string[] = [];

  for (const sh of shares) {
    const shareSvcId = sh.id || `share:${sh.nodeId}:${sh.name}`;
    const svc =
      services.find((x) => x.serviceId === shareSvcId || x.serviceId === `share:${sh.nodeId}:${sh.name}`) ??
      services.find((x) => x.serviceId === `${sh.nodeId}:webdav`);
    if (!svc) {
      missing.push(sh.name);
      continue;
    }
    let addr = addrBySvc.get(svc.serviceId);
    if (!addr) {
      addr = await mapFn(svc.serviceId);
      addrBySvc.set(svc.serviceId, addr);
    }
    const cleanName = sh.name.replace(/\//g, "_").trim() || "share";
    const base = (nameCounts.get(sh.name) ?? 0) > 1 ? `${sh.nodeId.replace(/\//g, "_")}-${cleanName}` : cleanName;
    let prefix = base;
    for (let i = 2; usedPrefix.has(prefix); i++) {
      prefix = `${base}-${i}`;
    }
    usedPrefix.add(prefix);
    specs.push({ prefix, upstream: addr });
  }
  return { specs, missing, mappedServiceIds: [...addrBySvc.keys()] };
}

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

export function friendlyAdminError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  const code = (e as { code?: string }).code ?? "";
  if (code === "ERR_CONFLICT" || /已存在|CONFLICT/.test(msg)) return "这个用户名已经被占用了。";
  if (code === "ERR_SCOPE_DENIED" || /最后一个管理员|自己/.test(msg)) return msg;
  if (/已核销|已使用|redeemed/.test(msg)) return "这枚邀请已经用掉了,撤不回来。";
  if (code === "ERR_MAIL_UNAVAILABLE" || /ERR_MAIL_UNAVAILABLE/.test(msg))
    return "邮件通道未启用或当前不可用:先保存可用的 SMTP 配置,或检查当日配额与邮箱验证码登录开关。";
  if (code === "ERR_RATE_LIMITED" || /\b429\b/.test(msg)) return "操作太频繁了,稍后再试(邀请有每周配额)。";
  if (code === "ERR_NOT_FOUND") return "目标不存在(可能已被删除)。";
  return msg;
}

export function friendlyServiceError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (/节点数已达上限/.test(msg)) return "你注册的自助节点已达上限(最多 8 个)，请先吊销不再使用的节点。";
  if (/节点已吊销/.test(msg)) return "这个节点已经被吊销，请重新注册本机节点。";
  if (/ERR_CONFLICT|节点 ID 冲突/.test(msg)) return "节点标识冲突，请重试。";
  if (/ERR_SCOPE_DENIED/.test(msg)) return "没有权限:只有资源属主或管理员能执行此操作。";
  if (/ERR_QUOTA|429/.test(msg)) return "操作太频繁了,稍等一会儿再试。";
  if (/ERR_NOT_FOUND|404/.test(msg)) return "没找到对象(可能已被删除)。";
  if (/ERR_NOT_AUTHENTICATED|401/.test(msg)) return "登录状态失效了,请重新登录。";
  if (/ERR_METHOD_NOT_ALLOWED/.test(msg)) return "客户端与服务端版本不匹配,刷新页面试试。";
  return msg;
}

export function friendlyFileError(e: unknown): string {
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

export function friendlyGroupError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (msg.includes("ERR_SCOPE_DENIED")) return "没有权限执行此群操作（仅群主或管理员可操作，且不能操作同级或群主）。";
  if (msg.includes("ERR_CONV_NOT_FOUND")) return "这个群已经被解散了。";
  if (msg.includes("ERR_NOT_MEMBER")) return "你已不在这个群里。";
  if (msg.includes("ERR_CONV_FROZEN")) return "这个群被管理员冻结了,只能看和撤回自己的消息。";
  if (msg.includes("ERR_ACCOUNT_DISABLED")) return "账号已被管理员停用,请联系管理员。";
  if (msg.includes("ERR_METHOD_NOT_ALLOWED")) return "客户端与服务端版本不匹配(接口方法变了),请刷新页面。";
  if (msg.includes("ERR_FILE_DELETED") || msg.includes("ERR_FILE_RECYCLED")) return "这个文件已被删除。";
  return msg;
}
