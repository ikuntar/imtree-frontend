/**
 * http.ts:HTTP 客户端(/v1/*、/files/*)。
 *
 * 硬规矩(API §0.2/§0.3、ERRORS.md):
 *  - 只认 `Authorization: Bearer <access>`;不带 Cookie、不走 query(浏览器带不了头的场景
 *    一律 fetch 成 Blob,见 DESIGN §3-4);
 *  - 错误信封 `{ "error": { code, message, retryable, ...附加字段 } }`,附加字段平铺在
 *    error 内(不是嵌套 extra);
 *  - 两层 retryable 互不约束:**HTTP 层看信封的 `retryable` + `Retry-After`**,
 *    不得因 5xx 自动重试(信封缺失/非 JSON 一律 fail_human);
 *  - 401 = access 过期/无效:交给 onUnauthorized 续期一次并重试,再失败即抛出
 *    (调用方按 errors.ts 的 action 决定 refresh / relogin)。
 *
 * 表驱动的重试策略来自 errors.ts(与 conformance/errors.json 对拍)。
 */

import { HTTP_ERRORS, policyFor } from "./errors.ts";
import type { ErrPolicy } from "./errors.ts";

/** 将秒或毫秒数值统一归一为 epoch 毫秒（0/非法返回 0）。 */
export function secToMs(v: number | undefined): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return 0;
  return v < 1e12 ? Math.round(v * 1000) : Math.round(v);
}

/** 将秒/毫秒/RFC3339 时间统一归一为 epoch 毫秒（非法返回 0）。 */
export function toEpochMs(v: number | string | undefined): number {
  if (typeof v === "number") return secToMs(v);
  if (typeof v === "string" && v.trim()) {
    const parsed = Date.parse(v);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

export interface HttpErrorInit {
  code: string;
  message: string;
  status: number;
  retryable: boolean;
  afterMs?: number;
  /** 信封内的附加字段(bad_chunks/expected_sha256/…)。 */
  extra?: Record<string, unknown>;
}

export class HttpError extends Error {
  code: string;
  status: number;
  retryable: boolean;
  afterMs?: number;
  extra: Record<string, unknown>;

  constructor(init: HttpErrorInit) {
    super(init.message);
    this.name = "HttpError";
    this.code = init.code;
    this.status = init.status;
    this.retryable = init.retryable;
    if (init.afterMs !== undefined) this.afterMs = init.afterMs;
    this.extra = init.extra ?? {};
  }

  /** 该错误应对应的客户端动作(表驱动)。 */
  get policy(): ErrPolicy {
    return policyFor(this.code, "http");
  }
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface GrantRow {
  /** token=短时凭证(有 exp);acl=长期策略行(exp=0,不自动过期,只能显式撤销)。 */
  kind?: "token" | "acl";
  /** 撤销原因:`conv_dissolved` / `owner_revoke`;未撤销时缺省。 */
  revoked_reason?: string;
  id: string;
  principal: string;
  resource: string;
  perm: string;
  /** unix 秒。 */
  exp: number;
  jti?: string;
  revoked: boolean;
  cnf_pubkey?: string;
  issued_by?: string;
  created_at?: number;
}


export interface TempShareRow {
  id: string;
  issuer_user_id: string;
  service_owner_user_id: string;
  service_id: string;
  mode: "browser" | "app" | "both";
  forward_grant_id?: string;
  expires_at: number;
  max_uses: number;
  used_count: number;
  revoked: boolean;
  revoked_by?: string;
  revoked_reason?: string;
  created_at: number;
  last_used_at?: number;
}

export interface TempShareCreated {
  id: string;
  ticket: string;
  url: string;
  expires_at: number;
  mode: "browser" | "app" | "both";
  service_id: string;
  service_name?: string;
  server?: string;
}

/** GET /v1/nodes 原始条目(后端返回 unix 秒 + RFC3339 到期时间)。 */
export interface NodeApiRow {
  id: string;
  name: string;
  owner: string;
  online: boolean;
  tunnel_status: string;
  last_seen: number;
  cert_expires_at: string;
  lan_cert_expires_at?: string;
  created_at: number;
}

/** 经 ChatService 归一后的自助节点条目(所有时间字段统一为 epoch 毫秒)。 */
export interface NodeRow {
  id: string;
  name: string;
  owner: string;
  online: boolean;
  tunnel_status: string;
  last_seen: number;
  cert_expires_at: number;
  lan_cert_expires_at?: number;
  created_at: number;
}

export interface NodeEnrollRequest {
  name?: string;
  csr_pem: string;
  lan_csr_pem?: string;
}

export interface NodeRenewRequest {
  csr_pem: string;
  lan_csr_pem?: string;
}

export interface NodeCertResponse {
  node_id: string;
  name?: string;
  owner: string;
  cert_pem: string;
  ca_pem: string;
  cert_serial: string;
  cert_expires_at: string;
  lan_cert_pem?: string;
  lan_cert_serial?: string;
  lan_cert_expires_at?: string;
}

export interface NodeRevokeResponse {
  id: string;
  revoked: boolean;
  kicked: boolean;
}

/** GET /v1/convs/{id}/files 的一行(附件索引;`msg_ts` 为 epoch 毫秒)。 */
export interface ConvFileItem {
  file_id: string;
  name: string;
  mime: string;
  size: number;
  /** `image` | `file`。 */
  kind: string;
  thumb_status: string;
  /** 所在消息的 seq(游标分页按它倒序)。 */
  seq: number;
  sender_id: string;
  msg_ts: number;
}

export interface ConvFilesParams {
  kind?: "all" | "image" | "file";
  /** 文件名子串(服务端过滤,不是模糊全文)。 */
  q?: string;
  limit?: number;
  /** 上一页返回的 `next_cursor`(最后一条消息 seq 的十进制字符串)。 */
  cursor?: string;
}

export interface AdminUserRow {
  id: string;
  name: string;
  role: "admin" | "member";
  email?: string;
  disabled: boolean;
  created_at: number;
  last_seen: number;
  device_count: number;
}

export interface AdminUsersResp {
  items: AdminUserRow[];
  next_cursor: string;
  meta?: { admin_count: number };
}

export interface AdminUserDetail extends AdminUserRow {
  disabled_at: number;
  devices: Array<{ id: string; ua: string; last_seen: number; revoked: boolean }>;
  conv_count: number;
  storage?: {
    used_bytes: number;
    quota_bytes: number;
    quota_is_custom?: boolean;
    default_quota_bytes?: number;
    effective_quota_bytes?: number;
  };
}

export interface PushSubscriptionRow {
  id: string;
  device_id: string;
  kind: "webpush" | "unifiedpush" | "webhook";
  endpoint: string;
  fail_count: number;
  disabled: boolean;
  has_secret: boolean;
  created_at: number;
  updated_at: number;
  last_ok_at: number;
}

export interface AdminOverview {
  counts: {
    users_total: number;
    users_disabled: number;
    convs_total: number;
    messages_total: number;
    files_ready: number;
    files_pinned: number;
    blob_bytes: number;
    push_subs_active: number;
    temp_shares_active: number;
    audit_last_24h: number;
    schema_version: number;
  };
  online: { users: number; agents: number; nodes: number };
  disk?: { level?: string; used_pct?: number; free_bytes?: number; total_bytes?: number } | null;
  backup?: { snapshots?: number; missing_manifests?: number; latest_snapshot_unix?: number; latest_size_bytes?: number } | null;
  mail?: { enabled?: boolean; sent_today?: number; failed_today?: number; daily_limit?: number; remaining_today?: number } | null;
  push: { enabled: boolean; active_subscriptions: number };
  uptime_secs: number;
  schema_version: number;
}

export interface AdminInviteRow {
  id: string;
  note: string;
  status: "pending" | "redeemed" | "expired" | "revoked";
  issuer: string;
  created_at: number;
  expires_at: number;
  redeemed_by?: string;
  redeemed_at?: number;
}

export interface AdminConvRow {
  conv_id: string;
  type: string;
  name: string;
  owner: string;
  member_count: number;
  max_seq: number;
  updated_ts: number;
  frozen?: boolean;
  /** 毫秒;0/缺省=未解散。 */
  dissolved_at?: number;
}

export interface AdminAuditEntry {
  seq: number;
  ts: number;
  actor: string;
  action: string;
  target: string;
  is_security_event: boolean;
}

export interface AdminAuditResp {
  entries: AdminAuditEntry[];
  chain_ok: boolean;
  chain_broken_at: number;
  chain_reason: string;
  since_ts: number;
  limit: number;
}

/** 邮件发送用量(当日 UTC;remaining_today=-1 表示 daily_limit=0 不限)。 */
export interface AdminMailUsage {
  day_utc: string;
  sent_today: number;
  failed_today: number;
  daily_limit: number;
  remaining_today: number;
  soft_degraded: boolean;
}

/** GET /v1/admin/mail(永不回传明文密码)。 */
export interface AdminMailConfig {
  /** 生效配置来源:db > env > config > default。 */
  source: string;
  enabled: boolean;
  provider: string;
  host: string;
  port: number;
  tls_mode: string;
  username: string;
  password_set: boolean;
  /** true = settings.key 丢失/损坏,旧密文解不开,需要重新保存密码。 */
  password_decrypt_error: boolean;
  from: string;
  from_name: string;
  timeout_secs: number;
  daily_limit: number;
  daily_soft_ratio_pct: number;
  per_email_daily_limit: number;
  per_invite_send_limit: number;
  mx_check: boolean;
  login_code_enabled: boolean;
  updated_by?: string;
  updated_at?: number;
  usage?: AdminMailUsage;
}

/** PUT /v1/admin/mail 请求体。`password` 留空=保留当前生效密码;`clear_password` 与非空 password 互斥。 */
export interface AdminMailPut {
  provider: string;
  host?: string;
  port?: number;
  tls_mode?: string;
  username?: string;
  password?: string;
  clear_password?: boolean;
  from?: string;
  from_name?: string;
  timeout_secs?: number;
  daily_limit?: number;
  daily_soft_ratio_pct?: number;
  per_email_daily_limit?: number;
  per_invite_send_limit?: number;
  mx_check?: boolean;
  login_code_enabled?: boolean;
}

/** POST /v1/admin/mail/test 诊断结果(stage 取值 connect|tls|auth|mail_from|rcpt_to|data|quit|config|unknown)。 */
export interface AdminMailTestResult {
  ok: boolean;
  to: string;
  provider: string;
  elapsed_ms: number;
  stage?: string;
  error?: string;
}

export interface HttpOptions {
  /** 形如 `https://host:8443`(不带尾斜杠)。 */
  baseUrl: string;
  /** 取当前 access;401 时先尝试续期再重取。 */
  accessToken: () => string | undefined;
  /** 401 时调用一次:续期 + 返回新 access(失败返回 undefined → 直接抛出)。 */
  onUnauthorized?: () => Promise<string | undefined>;
  /** 注入 fetch(测试用;浏览器/Node 默认 globalThis.fetch)。 */
  fetchImpl?: FetchLike;
  /** 单请求最大尝试次数(含首次),默认 3;仅对 retryable 生效。 */
  maxAttempts?: number;
  /** 退避上限(毫秒),默认 8000。 */
  maxBackoffMs?: number;
  /** 默认超时(毫秒),默认 30000。 */
  timeoutMs?: number;
}

export interface RequestOptions {
  /** 超时覆盖(毫秒);下载/上传用。 */
  timeoutMs?: number;
  /** 期望响应是二进制(下载/缩略图)时传 true:返回 Response 由调用方读取。 */
  raw?: boolean;
  /** 放弃内置重试(调用方自己编排,如分片上传)。 */
  noRetry?: boolean;
  /** 额外请求头(分片上传要按片声明 Content-Type;信封错误时仍按码表处理)。 */
  headers?: Record<string, string>;
  /** 外部取消信号(上传取消等)。 */
  signal?: AbortSignal;
}

export class ImtreeHttp {
  private opts: HttpOptions;
  private fetchImpl: FetchLike;

  constructor(opts: HttpOptions) {
    this.opts = opts;
    this.fetchImpl = opts.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  }

  get baseUrl(): string {
    return this.opts.baseUrl.replace(/\/+$/, "");
  }

  /** JSON 请求:成功返回解析后的对象(204/空体返回 undefined)。 */
  async request<T = Record<string, unknown>>(
    method: string,
    path: string,
    body?: unknown,
    opts: RequestOptions = {},
  ): Promise<T> {
    const res = await this.send(method, path, body, opts);
    if (opts.raw) return res as unknown as T;
    const text = await res.text();
    if (!text) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new HttpError({
        code: "ERR_BAD_REQUEST",
        message: `响应不是合法 JSON:${text.slice(0, 120)}`,
        status: res.status,
        retryable: false,
      });
    }
  }

  /** 二进制请求(下载/缩略图):返回 Response,调用方读 stream/arrayBuffer。 */
  async rawRequest(method: string, path: string, body?: unknown, opts: RequestOptions = {}): Promise<Response> {
    return (await this.send(method, path, body, { ...opts, raw: true })) as Response;
  }

  get<T = Record<string, unknown>>(path: string, opts: RequestOptions = {}): Promise<T> {
    return this.request<T>("GET", path, undefined, opts);
  }

  post<T = Record<string, unknown>>(path: string, body?: unknown, opts: RequestOptions = {}): Promise<T> {
    return this.request<T>("POST", path, body ?? {}, opts);
  }

  put<T = Record<string, unknown>>(path: string, body?: unknown, opts: RequestOptions = {}): Promise<T> {
    return this.request<T>("PUT", path, body ?? {}, opts);
  }

  del<T = Record<string, unknown>>(path: string, opts: RequestOptions = {}): Promise<T> {
    return this.request<T>("DELETE", path, undefined, opts);
  }

  // ---------------------------------------------------------------- 端点便捷封装

  /** GET /v1/me(当前身份;device_id = access 所属设备)。 */
  me(): Promise<{
    user_id: string;
    name: string;
    role: string;
    device_id: string;
    email?: string;
    storage?: {
      used_bytes: number;
      quota_bytes: number;
      max_file_bytes: number;
      hard_cap_bytes: number;
    };
  }> {
    return this.get("/v1/me");
  }

  /** GET /v1/convs(服务端分页序 = updated_ts DESC;本地排序另算,见 store.convOrder)。 */
  convs(limit = 100, offset = 0): Promise<{
    convs: Array<{
      conv_id: string;
      type: string;
      name: string;
      members: string[];
      members_roles?: Record<string, string>;
      members_read: Record<string, number>;
      max_seq: number;
      last_read_seq: number;
      updated_ts: number;
    }>;
    has_more: boolean;
  }> {
    return this.get(`/v1/convs?limit=${limit}&offset=${offset}`);
  }

  /** POST /v1/convs(p2p 同两人幂等)。 */
  createConv(
    type: "p2p" | "grp",
    members: string[],
  ): Promise<{ conv_id: string; type: string; created: boolean }> {
    return this.post("/v1/convs", { type, members });
  }

  /** POST /v1/convs/{id}/name(仅群 owner/群 admin)。 */
  renameConv(convId: string, name: string): Promise<{ status?: string }> {
    return this.post(`/v1/convs/${encodeURIComponent(convId)}/name`, { name });
  }

  /** POST /v1/convs/{id}/members/{uid}/role(仅群主可设/取消管理员)。 */
  setMemberRole(convId: string, userId: string, role: "admin" | "member"): Promise<{ conv_id: string; user_id: string; role: string }> {
    return this.post(`/v1/convs/${encodeURIComponent(convId)}/members/${encodeURIComponent(userId)}/role`, { role });
  }

  /** POST /v1/convs/{id}/transfer(群主转让群主)。 */
  transferOwnership(convId: string, toUserId: string): Promise<{ conv_id: string; new_owner: string; old_owner: string }> {
    return this.post(`/v1/convs/${encodeURIComponent(convId)}/transfer`, { to_user_id: toUserId });
  }

  // ---------------------------------------------------------------- 扫码临时登录

  startQrLogin(body: { device_id?: string; device_name?: string; ua?: string } = {}): Promise<{
    request_id: string;
    poll_secret: string;
    qr_url: string;
    expires_at: number;
    expires_in: number;
  }> {
    return this.post("/v1/qr/login/start", body, { noRetry: true });
  }

  pollQrLoginStatus(requestId: string, pollSecret: string): Promise<{
    request_id: string;
    status: "pending" | "approved" | "rejected" | "expired" | "consumed";
    expires_at: number;
  }> {
    return this.get(`/v1/qr/login/${encodeURIComponent(requestId)}/status`, {
      noRetry: true,
      headers: { "X-QR-Poll-Secret": pollSecret },
    });
  }

  redeemQrLogin(requestId: string, pollSecret: string): Promise<{
    user_id: string;
    device_id: string;
    access_token: string;
    refresh_token: string;
    expires_at: string;
    session_max_exp: number;
  }> {
    return this.post(
      `/v1/qr/login/${encodeURIComponent(requestId)}/redeem`,
      {},
      { noRetry: true, headers: { "X-QR-Poll-Secret": pollSecret } },
    );
  }

  inspectQrLogin(requestId: string): Promise<{
    request_id: string;
    device_name: string;
    ua: string;
    ip: string;
    status: "pending" | "approved" | "rejected" | "expired" | "consumed";
    expires_at: number;
  }> {
    return this.get(`/v1/qr/login/${encodeURIComponent(requestId)}`, { noRetry: true });
  }

  approveQrLogin(requestId: string, sessionTtlSecs = 7200): Promise<{
    request_id: string;
    status: string;
    session_ttl_secs: number;
  }> {
    return this.post(
      `/v1/qr/login/${encodeURIComponent(requestId)}/approve`,
      { session_ttl_secs: sessionTtlSecs },
      { noRetry: true },
    );
  }

  rejectQrLogin(requestId: string): Promise<{ request_id: string; status: string }> {
    return this.post(`/v1/qr/login/${encodeURIComponent(requestId)}/reject`, {}, { noRetry: true });
  }

  // ---------------------------------------------------------------- 离线唤醒推送

  getPushVapidKey(): Promise<{ enabled: boolean; public_key: string }> {
    return this.get("/v1/push/vapid-key", { noRetry: true });
  }

  listPushSubscriptions(): Promise<{ subscriptions: PushSubscriptionRow[] }> {
    return this.get("/v1/push/subscriptions", { noRetry: true });
  }

  upsertPushSubscription(body: {
    kind: "webpush" | "unifiedpush" | "webhook";
    endpoint: string;
    p256dh?: string;
    auth_secret?: string;
    secret_token?: string;
  }): Promise<{ id: string; device_id: string; kind: string; endpoint: string }> {
    return this.post("/v1/push/subscriptions", body, { noRetry: true });
  }

  deletePushSubscription(id: string): Promise<{ id: string; deleted: boolean }> {
    return this.del(`/v1/push/subscriptions/${encodeURIComponent(id)}`, { noRetry: true });
  }

  testPushNotification(id?: string): Promise<{ ok: boolean; status: number; error?: string }> {
    return this.post("/v1/push/test", id ? { id } : {}, { noRetry: true });
  }

  // ---------------------------------------------------------------- 管理台概览 / 配额

  adminOverview(): Promise<AdminOverview> {
    return this.get("/v1/admin/overview", { noRetry: true });
  }

  adminSetUserQuota(id: string, quotaBytes: number | null): Promise<{
    user_id: string;
    quota_bytes: number;
    quota_is_custom: boolean;
    default_quota_bytes: number;
    effective_quota_bytes: number;
  }> {
    return this.put(`/v1/admin/users/${encodeURIComponent(id)}/quota`, { quota_bytes: quotaBytes }, { noRetry: true });
  }

  /** GET /v1/users(二选一:q 模糊 或 ids 批量)。 */
  users(query: { q: string } | { ids: string[] }): Promise<{ users: Array<{ user_id: string; name: string }> }> {
    const qs =
      "q" in query
        ? `q=${encodeURIComponent(query.q)}`
        : `ids=${encodeURIComponent(query.ids.join(","))}`;
    return this.get(`/v1/users?${qs}`);
  }

  /** GET /v1/devices(注意 last_seen 是**秒**)。 */
  devices(): Promise<{ devices: Array<{ device_id: string; ua: string; last_seen: number; created_at?: number }> }> {
    return this.get("/v1/devices");
  }

  revokeDevice(deviceId: string): Promise<Record<string, unknown>> {
    return this.del(`/v1/devices/${encodeURIComponent(deviceId)}`);
  }

  /**
   * POST /v1/token/refresh —— **HTTP 面续期**(2026-10-29 契约新增,长开标签首选)。
   *
   * 与"新开连接 + refresh 做 AUTH"的区别(后端 PROTOCOL §3.1 明写):后者会登记设备、
   * 把同 device_id 的旧连接踢掉;本端点只轮换凭证,**在线 WS 不受影响**。
   * refresh 一次性:调用方必须"先落盘新值再使用",且同一个值绝不重发。
   */
  refreshAccess(
    refreshToken: string,
    deviceId?: string,
  ): Promise<{ access_token: string; refresh_token: string; expires_at: string }> {
    return this.request(
      "POST",
      "/v1/token/refresh",
      deviceId ? { refresh_token: refreshToken, device_id: deviceId } : { refresh_token: refreshToken },
      { noRetry: true },
    );
  }

  /** GET /files —— 我的文件列表(只列本人;进行中的上传不出现)。 */
  files(params: { status?: "ready" | "linked" | "deleted"; limit?: number; cursor?: string } = {}): Promise<{
    files: Array<{
      id: string;
      file_id?: string;
      name: string;
      size: number;
      mime: string;
      status: string;
      conv_id?: string;
      created_at: number;
      hold_until?: number;
      pinned?: boolean;
      thumb_status?: string;
    }>;
    next_cursor?: string;
  }> {
    const qs = new URLSearchParams();
    if (params.status) qs.set("status", params.status);
    if (params.limit) qs.set("limit", String(params.limit));
    if (params.cursor) qs.set("cursor", params.cursor);
    const q = qs.toString();
    return this.get(`/files${q ? `?${q}` : ""}`);
  }

  /** POST /files/{id}/pin —— 设置/取消云盘常驻(豁免 48h GC)。 */
  pinFile(fileId: string, pinned = true): Promise<{ file_id: string; pinned: boolean }> {
    return this.post(`/files/${encodeURIComponent(fileId)}/pin`, { pinned }, { noRetry: true });
  }

  /** POST /files/{id}/copy —— 复制本人已有文件出独立 ready 副本(零上传转发到会话)。 */
  copyFile(fileId: string): Promise<{
    file_id: string;
    name: string;
    size: number;
    mime: string;
    sha256: string;
    status: string;
  }> {
    return this.post(`/files/${encodeURIComponent(fileId)}/copy`, {}, { noRetry: true });
  }

  /** POST /files —— initiate(未知字段被忽略;`chunks` 恒空 → 续传账在客户端,见 files.ts)。 */
  initiateUpload(body: {
    name: string;
    size: number;
    sha256: string;
    chunk_size?: number;
    mime?: string;
    expect_message?: boolean;
    pinned?: boolean;
  }): Promise<{ file_id: string; upload_url: string; chunk_size: number; chunk_total: number; chunks: unknown[] }> {
    // 429 KindUpload(10/分钟)不该被自动重放:重试只会更慢,交给界面提示
    return this.post("/files", body, { noRetry: true });
  }

  /** PUT /files/{id}/chunks/{idx} —— 裸字节(不是 multipart);同 idx 重传=断点续传。 */
  uploadChunk(
    fileId: string,
    idx: number,
    bytes: Uint8Array,
    mime?: string,
    signal?: AbortSignal,
  ): Promise<{ file_id: string; idx: number; size: number; received: boolean }> {
    const headers: Record<string, string> = {};
    if (mime) headers["Content-Type"] = mime;
    return this.request("PUT", `/files/${encodeURIComponent(fileId)}/chunks/${idx}`, bytes, {
      timeoutMs: 120000,
      headers,
      signal,
    });
  }

  /** POST /files/{id}/complete —— 不声明分片 hash(服务端自己算);422 带 bad_chunks。 */
  completeUpload(
    fileId: string,
    body: { sha256?: string; chunks?: Array<{ idx: number; hash: string }> } = {},
    signal?: AbortSignal,
  ): Promise<{ file_id: string; status: string; size?: number; thumb_status?: string }> {
    return this.post(`/files/${encodeURIComponent(fileId)}/complete`, body, {
      noRetry: true,
      timeoutMs: 120000,
      signal,
    });
  }

  /** DELETE /files/{id} —— 删自己的文件(释放配额;历史消息里留"已删除"墓碑)。 */
  deleteFile(fileId: string): Promise<{ id: string; status: string; freed_bytes: number }> {
    return this.del(`/files/${encodeURIComponent(fileId)}`);
  }

  /** POST /v1/convs/{id}/dissolve —— 群主解散群(不可逆;p2p 不可解散)。 */
  dissolveConv(convId: string): Promise<{
    conv_id: string;
    dissolved: boolean;
    already: boolean;
    /** 本次一并撤销的授权条数(旧后端没有这个字段)。 */
    revoked_grants?: number;
  }> {
    return this.post(`/v1/convs/${encodeURIComponent(convId)}/dissolve`, {});
  }

  /** GET /v1/convs/{id}/changes —— 原地变更同步(离线期间的撤回靠它拿回来;消息不可编辑)。 */
  convChanges(
    convId: string,
    sinceRev: number,
    limit = 200,
  ): Promise<{
    conv_id: string;
    rev: number;
    has_more: boolean;
    changes: Array<Record<string, unknown>>;
  }> {
    return this.get(`/v1/convs/${encodeURIComponent(convId)}/changes?since_rev=${sinceRev}&limit=${limit}`);
  }

  /**
   * GET /v1/convs/{id}/files —— 按会话列附件(服务端索引;seq 按消息倒序)。
   * `next_cursor` 为空串表示没有下一页;非成员/已解散 404;已删文件与已撤回消息不返回。
   * 旧后端没有这个端点(404/405),调用方自行降级到本地扫描。
   */
  convFiles(
    convId: string,
    params: ConvFilesParams = {},
  ): Promise<{ files: ConvFileItem[]; next_cursor: string }> {
    const qs = new URLSearchParams();
    if (params.kind) qs.set("kind", params.kind);
    if (params.q) qs.set("q", params.q);
    if (params.limit !== undefined) qs.set("limit", String(params.limit));
    if (params.cursor) qs.set("cursor", params.cursor);
    const tail = qs.toString();
    return this.get(`/v1/convs/${encodeURIComponent(convId)}/files${tail ? `?${tail}` : ""}`);
  }

  /** GET /v1/services —— 我能用的服务(只返回有权使用的;来源 owner>grant>conv_share>share_acl)。 */
  services(): Promise<{
    services: Array<{
      service_id: string;
      node_id: string;
      node_online: boolean;
      name: string;
      proto: string;
      direct_hint: "lan" | "relay";
      lan: string;
      source: "owner" | "grant" | "conv_share" | "share_acl";
      via: string;
    }>;
  }> {
    return this.get("/v1/services");
  }

  /**
   * POST /v1/auth/l1 —— 签发一次性配对口令。
   * **明文只在这一个响应里出现**(服务端只存 hash),调用方显示一次后必须从内存抹掉。
   * `ttl_secs` 会被服务端夹进 [15min, 2h]。
   */
  issueL1(opts: { ttl_secs?: number; user_id?: string } = {}): Promise<{ code: string; expires_at: string }> {
    return this.post("/v1/auth/l1", opts, { noRetry: true });
  }

  /** GET /v1/grants —— `grants`=我持有的,`issued`=我签发的(含 conv: 型)。 */
  grants(): Promise<{ grants: GrantRow[]; issued: GrantRow[] }> {
    return this.get("/v1/grants");
  }

  /** POST /v1/grants —— 签发(仅资源属主);`principal` 不含 `:` 时补 `user:`。 */
  createGrant(body: {
    resource: string;
    principal: string;
    perm?: "svc:connect" | "svc:forward" | "dav:mount" | "file:read";
    /** acl=长期策略(exp 恒 0);缺省 token。share: 资源缺省按 acl。 */
    kind?: "token" | "acl";
    exp_seconds?: number;
    device_pubkey?: string;
  }): Promise<{ id: string; exp: number; principal: string; kind?: "token" | "acl"; cnf_pubkey?: string }> {
    return this.post("/v1/grants", body, { noRetry: true });
  }

  /** DELETE /v1/grants/{id} —— 撤销(幂等:不存在/非签发者回 `revoked:false`)。 */
  revokeGrant(id: string): Promise<{ id: string; revoked: boolean }> {
    return this.del(`/v1/grants/${encodeURIComponent(id)}`);
  }

  /** GET /v1/temp-shares —— mine=自己发出的;managed=服务属主看该服务全部。 */
  tempShares(params: { view?: "mine" | "managed"; serviceId?: string } = {}): Promise<{
    shares: TempShareRow[];
    view?: string;
  }> {
    const qs = new URLSearchParams();
    if (params.view) qs.set("view", params.view);
    if (params.serviceId) qs.set("service_id", params.serviceId);
    const q = qs.toString();
    return this.get(`/v1/temp-shares${q ? `?${q}` : ""}`);
  }

  /** POST /v1/temp-shares —— 生成一次性临时分享链接/二维码(属主或有 svc:forward)。 */
  createTempShare(serviceId: string, ttlSecs = 600): Promise<TempShareCreated> {
    return this.post("/v1/temp-shares", { service_id: serviceId, ttl_secs: ttlSecs }, { noRetry: true });
  }

  /** DELETE /v1/temp-shares/{id} —— 撤销(属主或签发者)。 */
  revokeTempShare(id: string): Promise<{ id: string; revoked: boolean }> {
    return this.del(`/v1/temp-shares/${encodeURIComponent(id)}`);
  }

  /** GET /v1/shares —— 可挂载共享目录(只做发现,挂载动作属桌面端)。 */
  shares(): Promise<{
    shares: Array<{
      id: string;
      node_id: string;
      node: string;
      name: string;
      path: string;
      mode: string;
      bind_conv?: string;
      online: boolean;
      /** `public` | `bind_conv` | `grant` | `owner` —— 为什么我能看见它。 */
      visible_reason?: "public" | "bind_conv" | "grant" | "owner";
      /** `conv:<id>` / `grant:<id>` / 空串。 */
      via?: string;
    }>;
  }> {
    return this.get("/v1/shares");
  }

  /** GET /v1/nodes —— 本人自助节点列表(admin 可传 all=true 查看全部)。 */
  nodes(opts: { all?: boolean } = {}): Promise<{ nodes: NodeApiRow[] }> {
    const qs = opts.all ? "?all=1" : "";
    return this.get(`/v1/nodes${qs}`);
  }

  /** POST /v1/nodes/enroll —— 提交 Ed25519 CSR 签发自助节点叶证书(可选 LAN ServerAuth 叶)。 */
  enrollNode(body: NodeEnrollRequest): Promise<NodeCertResponse> {
    return this.post("/v1/nodes/enroll", body, { noRetry: true });
  }

  /** POST /v1/nodes/{id}/renew —— 续期自助节点叶证书(旧证书序列号立即失效)。 */
  renewNode(id: string, body: NodeRenewRequest): Promise<NodeCertResponse> {
    return this.post(`/v1/nodes/${encodeURIComponent(id)}/renew`, body, { noRetry: true });
  }

  /** DELETE /v1/nodes/{id} —— 软吊销自助节点并级联清理服务/共享/授权。 */
  revokeNode(id: string): Promise<NodeRevokeResponse> {
    return this.del(`/v1/nodes/${encodeURIComponent(id)}`);
  }

  /** GET /v1/convs/{id}/resources —— 本会话的服务与目录(服务端求并集,前端不再自己拼)。 */
  convResources(convId: string): Promise<{
    services: Array<{
      service_id: string;
      node_id: string;
      name: string;
      proto: string;
      direct_hint: "lan" | "relay";
      bind_conv?: string;
      via?: string;
      node_online?: boolean;
    }>;
    shares: Array<{
      id: string;
      name: string;
      node_id: string;
      node?: string;
      path?: string;
      online: boolean;
      bind_conv?: string;
      visible_reason?: "public" | "bind_conv" | "grant";
      via?: string;
    }>;
  }> {
    return this.get(`/v1/convs/${encodeURIComponent(convId)}/resources`);
  }

  /** POST /v1/shares/{id}/bind —— 把目录挂到某个会话(属主/管理员,且必须是目标会话成员)。 */
  bindShare(shareId: string, convId: string): Promise<{ id: string; bind_conv: string }> {
    return this.post(`/v1/shares/${encodeURIComponent(shareId)}/bind`, { conv_id: convId }, { noRetry: true });
  }

  /** DELETE /v1/shares/{id}/bind —— 解绑(幂等)。 */
  unbindShare(shareId: string): Promise<{ id: string; bind_conv: string }> {
    return this.del(`/v1/shares/${encodeURIComponent(shareId)}/bind`);
  }

  /** POST /v1/password —— 改密(副作用:除当前设备外全部凭证吊销)。 */
  changePassword(oldPassword: string, newPassword: string): Promise<{ user_id: string; status: string }> {
    return this.post("/v1/password", { old_password: oldPassword, new_password: newPassword }, { noRetry: true });
  }

  /** POST /v1/password —— 邮箱验证码改密(双方式之一;除当前设备外全部凭证吊销)。 */
  changePasswordByEmailCode(emailCode: string, newPassword: string): Promise<{ user_id: string; status: string }> {
    return this.post("/v1/password", { email_code: emailCode.trim(), new_password: newPassword }, { noRetry: true });
  }

  /** POST /v1/email —— 修改/绑定邮箱(密码或旧邮箱验证码二选一)。 */
  changeEmail(body: {
    new_email: string;
    new_email_code: string;
    password?: string;
    old_email_code?: string;
  }): Promise<{ user_id: string; email: string; status: "bound" | "changed"; revoked_others: boolean }> {
    return this.post("/v1/email", body, { noRetry: true });
  }

  /** GET /v1/auth/capabilities —— 登录能力开关(只读)。 */
  authCapabilities(): Promise<{ email_code_enabled: boolean; email_login_enabled?: boolean }> {
    return this.get("/v1/auth/capabilities");
  }

  /** POST /v1/auth/email-code —— 发送登录邮箱验证码。 */
  sendLoginEmailCode(email: string): Promise<{ status: string; cooldown_secs: number }> {
    return this.post(
      "/v1/auth/email-code",
      { email: email.trim().toLowerCase(), purpose: "login" },
      { noRetry: true },
    );
  }

  /** POST /v1/auth/email-code —— 发送注册邮箱验证码(需携带邀请码)。 */
  sendRegisterEmailCode(email: string, inviteCode: string): Promise<{ status: string; cooldown_secs: number }> {
    return this.post(
      "/v1/auth/email-code",
      { email: email.trim().toLowerCase(), purpose: "register", invite_code: inviteCode },
      { noRetry: true },
    );
  }

  /** POST /v1/auth/email-code —— 发送忘记密码邮箱验证码。 */
  sendResetPasswordEmailCode(email: string): Promise<{ status: string; cooldown_secs: number }> {
    return this.post(
      "/v1/auth/email-code",
      { email: email.trim().toLowerCase(), purpose: "reset_password" },
      { noRetry: true },
    );
  }

  /** POST /v1/auth/password-reset —— 凭邮箱验证码重设口令(未登录)。 */
  resetPasswordByEmailCode(
    email: string,
    code: string,
    newPassword: string,
  ): Promise<{ status: string }> {
    return this.post(
      "/v1/auth/password-reset",
      { email: email.trim().toLowerCase(), code: code.trim(), new_password: newPassword },
      { noRetry: true },
    );
  }

  /** POST /v1/account/email-code —— 已登录账号改密/改邮箱/绑定邮箱验证码。 */
  sendAccountEmailCode(
    purpose: "change_password" | "change_email_old" | "change_email_new" | "bind_email",
    newEmail?: string,
  ): Promise<{ status: string; cooldown_secs: number }> {
    const body: Record<string, unknown> = { purpose };
    if ((purpose === "bind_email" || purpose === "change_email_new") && newEmail !== undefined) {
      body.new_email = newEmail;
    }
    return this.post("/v1/account/email-code", body, { noRetry: true });
  }

  // ---------------------------------------------------------------- 管理端(M5)

  /** GET /v1/admin/users —— 用户列表;`meta.admin_count` 用来置灰"停用/降级最后一个管理员"。 */
  adminUsers(params: { q?: string; role?: "admin" | "member"; status?: "active" | "disabled"; limit?: number; cursor?: string } = {}) {
    const qs = new URLSearchParams();
    if (params.q) qs.set("q", params.q);
    if (params.role) qs.set("role", params.role);
    if (params.status) qs.set("status", params.status);
    if (params.limit) qs.set("limit", String(params.limit));
    if (params.cursor) qs.set("cursor", params.cursor);
    const tail = qs.toString();
    return this.get<AdminUsersResp>(`/v1/admin/users${tail ? `?${tail}` : ""}`);
  }

  adminUser(id: string): Promise<AdminUserDetail> {
    return this.get(`/v1/admin/users/${encodeURIComponent(id)}`);
  }

  /** 建号:重名 → 409 ERR_CONFLICT(不建出同名账号)。 */
  adminCreateUser(body: {
    name: string;
    password: string;
    role?: "admin" | "member";
    email?: string;
  }): Promise<{ user_id: string }> {
    return this.post("/v1/admin/users", body, { noRetry: true });
  }

  /** 停用:四处同时生效(库标记 + 凭证吊销 + 设备撤销 + 立即断线)。不能停用自己/最后一个管理员。 */
  adminDisableUser(id: string, reason?: string) {
    return this.post<{ id: string; disabled: boolean; revoked_devices: number; revoked_tokens: number; kicked: number }>(
      `/v1/admin/users/${encodeURIComponent(id)}/disable`,
      reason ? { reason } : {},
      { noRetry: true },
    );
  }

  adminEnableUser(id: string): Promise<{ id: string; disabled: boolean }> {
    return this.post(`/v1/admin/users/${encodeURIComponent(id)}/enable`, {}, { noRetry: true });
  }

  /** 重置口令:不传 password 由服务端生成 16 位临时口令;**明文只在响应里出现一次**。 */
  adminResetPassword(id: string, password?: string) {
    return this.post<{ id: string; password: string; generated: boolean }>(
      `/v1/admin/users/${encodeURIComponent(id)}/password`,
      password === undefined ? {} : { password },
      { noRetry: true },
    );
  }

  adminSetRole(id: string, role: "admin" | "member"): Promise<{ id: string; role: string }> {
    return this.post(`/v1/admin/users/${encodeURIComponent(id)}/role`, { role }, { noRetry: true });
  }

  /** 踢线:只断在线连接,凭证仍有效(排障用;彻底止血用停用)。 */
  adminKick(id: string): Promise<{ id: string; kicked: number }> {
    return this.post(`/v1/admin/users/${encodeURIComponent(id)}/kick`, {}, { noRetry: true });
  }

  adminCreateInvite(note = ""): Promise<{ code: string; id: string }> {
    // 注意:请求体必须是合法 JSON 对象(空体 400);字段只认 note
    return this.post("/v1/admin/invites", { note }, { noRetry: true });
  }

  adminInvites(status?: "pending" | "redeemed" | "expired" | "revoked") {
    const qs = status ? `?status=${status}` : "";
    return this.get<{ items: AdminInviteRow[]; next_cursor: string }>(`/v1/admin/invites${qs}`);
  }

  adminRevokeInvite(id: string): Promise<{ id: string; status: string }> {
    return this.del(`/v1/admin/invites/${encodeURIComponent(id)}`);
  }

  /** 会话列表:`type` 可省(全部);`next_cursor` 为空串表示没有下一页。 */
  adminConvs(params: { type?: "p2p" | "grp"; limit?: number; cursor?: string } = {}) {
    const qs = new URLSearchParams();
    if (params.type) qs.set("type", params.type);
    if (params.limit) qs.set("limit", String(params.limit));
    if (params.cursor) qs.set("cursor", params.cursor);
    const tail = qs.toString();
    return this.get<{ items: AdminConvRow[]; next_cursor: string }>(`/v1/admin/convs${tail ? `?${tail}` : ""}`);
  }

  /** 审计:链校验是整条链重算,不受 since_ts 影响(否则窗口能掩盖断链)。 */
  adminAudit(params: { since_ts?: number; limit?: number; action?: string } = {}) {
    const qs = new URLSearchParams();
    if (params.since_ts !== undefined) qs.set("since_ts", String(params.since_ts));
    if (params.limit) qs.set("limit", String(params.limit));
    if (params.action) qs.set("action", params.action);
    const tail = qs.toString();
    return this.get<AdminAuditResp>(`/v1/admin/audit${tail ? `?${tail}` : ""}`);
  }

  /** 冻结/解冻会话(只读;管理员冻结、群主解散,授权轴刻意分开)。 */
  adminFreezeConv(convId: string, freeze: boolean): Promise<{ conv_id: string; frozen: boolean; changed: boolean }> {
    return this.post(
      `/v1/admin/convs/${encodeURIComponent(convId)}/${freeze ? "freeze" : "unfreeze"}`,
      {},
      { noRetry: true },
    );
  }

  /** GET /v1/admin/mail —— 邮件服务配置与当日用量(永不回传明文密码)。 */
  adminMail(): Promise<AdminMailConfig> {
    return this.get("/v1/admin/mail");
  }

  /** PUT /v1/admin/mail —— 保存动态配置并热生效(无需重启)。 */
  adminPutMail(body: AdminMailPut): Promise<AdminMailConfig> {
    return this.put("/v1/admin/mail", body, { noRetry: true });
  }

  /** DELETE /v1/admin/mail —— 删除 DB 动态配置,回落到 env/config/默认值。 */
  adminResetMail(): Promise<AdminMailConfig> {
    return this.del("/v1/admin/mail", { noRetry: true });
  }

  /** POST /v1/admin/mail/test —— 同步发测试信并返回阶段诊断(失败也回 200 JSON)。 */
  adminTestMail(to?: string): Promise<AdminMailTestResult> {
    return this.post("/v1/admin/mail/test", to ? { to } : {}, { noRetry: true, timeoutMs: 60_000 });
  }

  /** POST /v1/logout(只作废当前会话)。 */
  logout(): Promise<{ status: string }> {
    return this.post("/v1/logout");
  }

  /**
   * POST /v1/invites/redeem(免鉴权;只有"建号+核销"一种模式,必须带用户名口令)。
   * 字段名是 `invite_code`(API §1.1),不是 `code` —— 写错会被后端按 400 拒。
   */
  redeemInvite(
    inviteCode: string,
    username: string,
    password: string,
    opts?: { email?: string; emailCode?: string },
  ): Promise<{ status: string; user_id?: string; login_hint?: string }> {
    const body: Record<string, unknown> = { invite_code: inviteCode, username, password };
    if (opts?.email && opts?.emailCode) {
      body.email = opts.email;
      body.email_code = opts.emailCode;
    }
    return this.request("POST", "/v1/invites/redeem", body, { noRetry: true });
  }

  // ---------------------------------------------------------------- 内部

  private async send(
    method: string,
    path: string,
    body: unknown,
    opts: RequestOptions,
  ): Promise<Response> {
    const maxAttempts = opts.noRetry ? 1 : this.opts.maxAttempts ?? 3;
    const timeoutMs = opts.timeoutMs ?? this.opts.timeoutMs ?? 30000;
    let renewed = false;
    let attempt = 0;

    for (;;) {
      attempt++;
      const token = this.opts.accessToken();
      const headers: Record<string, string> = { ...(opts.headers ?? {}) };
      if (token) headers.Authorization = `Bearer ${token}`;
      let payload: string | undefined;
      let bodyInit: BodyInit | undefined;
      if (body instanceof Uint8Array || body instanceof Blob) {
        bodyInit = body as unknown as BodyInit; // 分片上传直接传字节
      } else if (body !== undefined) {
        payload = JSON.stringify(body);
        bodyInit = payload;
        headers["Content-Type"] = "application/json; charset=utf-8";
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const extSignal = opts.signal;
      const onExtAbort = () => controller.abort(extSignal?.reason);
      if (extSignal) {
        if (extSignal.aborted) {
          clearTimeout(timer);
          throw extSignal.reason instanceof Error ? extSignal.reason : new DOMException("已取消", "AbortError");
        }
        extSignal.addEventListener("abort", onExtAbort, { once: true });
      }
      let res: Response;
      try {
        res = await this.fetchImpl(this.baseUrl + path, {
          method,
          headers,
          body: bodyInit,
          signal: controller.signal,
        });
      } catch (e) {
        clearTimeout(timer);
        if (extSignal) extSignal.removeEventListener("abort", onExtAbort);
        if (extSignal?.aborted) {
          throw extSignal.reason instanceof Error ? extSignal.reason : new DOMException("已取消", "AbortError");
        }
        // 网络层错误:不算 5xx,按可重试处理(断网/超时)
        if (attempt >= maxAttempts) throw new Error(`HTTP 请求失败(${method} ${path}):${(e as Error).message}`);
        await sleep(backoffMs(attempt, undefined, this.opts.maxBackoffMs));
        continue;
      }
      clearTimeout(timer);
      if (extSignal) extSignal.removeEventListener("abort", onExtAbort);

      if (res.ok) return res;

      const err = await this.toHttpError(res);
      // 401:续期一次(access 2h 到期是常态,不是错误);/v1/token/refresh 本身回 401 时绝不重入续期,否则会自锁死等
      if (res.status === 401 && !renewed && path !== "/v1/token/refresh" && this.opts.onUnauthorized) {
        renewed = true;
        const fresh = await this.opts.onUnauthorized();
        // 续期没拿到新值(或还是同一个)就不要再发:用同一枚过期 access 重放只会再吃一次 401
        if (fresh && fresh !== token) continue;
      }
      const retryable = err.retryable && attempt < maxAttempts;
      if (!retryable) throw err;
      await sleep(backoffMs(attempt, err, this.opts.maxBackoffMs));
    }
  }

  /** 解析错误信封;非信封响应(5xx 纯文本等)按 fail_human 处理。 */
  private async toHttpError(res: Response): Promise<HttpError> {
    const status = res.status;
    const retryAfter = parseRetryAfter(res.headers.get("Retry-After"));
    let text = "";
    try {
      text = await res.text();
    } catch {
      /* 空体 */
    }
    let envelope: Record<string, unknown> | undefined;
    if (text) {
      try {
        const parsed = JSON.parse(text) as { error?: Record<string, unknown> };
        if (parsed && typeof parsed === "object") envelope = parsed.error;
      } catch {
        /* 非 JSON:见下 */
      }
    }
    if (!envelope || typeof envelope.code !== "string") {
      return new HttpError({
        code: status === 401 ? "ERR_NOT_AUTHENTICATED" : "ERR_INTERNAL",
        message: `HTTP ${status}${text ? `:${text.slice(0, 160)}` : ""}`,
        status,
        // 5xx/非信封一律不自动重试(ERRORS.md 硬规矩)
        retryable: false,
        afterMs: retryAfter,
      });
    }
    const { code, message, retryable, ...extra } = envelope;
    const policy = HTTP_ERRORS[String(code)];
    return new HttpError({
      code: String(code),
      message: String(message ?? code),
      status,
      // 信封声明优先;信封没写时按码表兜底
      retryable: typeof retryable === "boolean" ? retryable : Boolean(policy?.retryable),
      afterMs: retryAfter,
      extra,
    });
  }
}

/** Retry-After 支持秒数(HTTP 规范)与 HTTP 日期。 */
export function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const secs = Number(value);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const at = Date.parse(value);
  if (!Number.isNaN(at)) return Math.max(0, at - Date.now());
  return undefined;
}

function backoffMs(attempt: number, err: HttpError | undefined, capMs = 8000): number {
  if (err?.afterMs !== undefined) return Math.max(0, err.afterMs);
  return Math.min(capMs, 300 * 2 ** Math.max(0, attempt - 1));
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
