/**
 * errors.ts:错误码 → 客户端动作(表驱动)。
 *
 * 规矩(ERRORS.md):
 *  - 未列码一律 retryable=false、action=fail_human,并透传 message;
 *  - 帧层与 HTTP 层的 retryable 口径互不约束(同码可不同);
 *  - 不得因 HTTP 5xx 自动重试。
 *
 * 表来源 = conformance/errors.json(测试会断言两边逐条相等,防漂移)。
 */

export type ErrAction =
  | "retry_backoff" // 按 after_ms/Retry-After 退避后重试(可重试类)
  | "retry_once" // 只重试一次(ERR_FILE_NOT_READY)
  | "retry_bad_chunks" // 只重传 bad_chunks(/files complete)
  | "reconnect" // 断连重连(BAD_FRAME / FRAME_TOO_LARGE / STREAM_TIMEOUT)
  | "reauth" // 重新 AUTH
  | "refresh" // 用 refresh 续期
  | "relogin" // 清凭证重新登录,禁止自动重试
  | "refresh_state" // 刷新会话/消息/资源
  | "stop" // 停止使用该会话(顶号)
  | "fail_human" // 交人工
  | "none";

export interface ErrPolicy {
  retryable: boolean;
  disconnect?: boolean;
  action: ErrAction;
  max_attempts?: number;
}

/** 帧层码表(ERR 帧)。 */
export const FRAME_ERRORS: Record<string, ErrPolicy> = {
  ERR_NOT_AUTHENTICATED: { retryable: false, disconnect: false, action: "reauth" },
  ERR_TOKEN_EXPIRED: { retryable: false, disconnect: false, action: "refresh" },
  ERR_TOKEN_REVOKED: { retryable: false, disconnect: false, action: "relogin" },
  ERR_DEVICE_MISMATCH: { retryable: false, disconnect: false, action: "fail_human" },
  ERR_SCOPE_DENIED: { retryable: false, disconnect: false, action: "fail_human" },
  ERR_SESSION_SUPERSEDED: { retryable: false, disconnect: true, action: "stop" },
  ERR_PROTOCOL_STATE: { retryable: false, disconnect: false, action: "fail_human" },
  ERR_VERSION_MISMATCH: { retryable: false, disconnect: true, action: "fail_human" },
  ERR_FRAME_TOO_LARGE: { retryable: false, disconnect: true, action: "reconnect" },
  ERR_BAD_FRAME: { retryable: false, disconnect: true, action: "reconnect" },
  ERR_MSG_TOO_LARGE: { retryable: false, disconnect: false, action: "fail_human" },
  ERR_CONV_NOT_FOUND: { retryable: false, disconnect: false, action: "refresh_state" },
  ERR_CONV_FROZEN: { retryable: false, disconnect: false, action: "fail_human" },
  ERR_ACCOUNT_DISABLED: { retryable: false, disconnect: false, action: "fail_human" },
  ERR_NOT_MEMBER: { retryable: false, disconnect: false, action: "refresh_state" },
  ERR_MSG_NOT_FOUND: { retryable: false, disconnect: false, action: "refresh_state" },
  ERR_STREAM_TIMEOUT: { retryable: false, disconnect: true, action: "reconnect" },
  ERR_BAD_REQUEST: { retryable: false, disconnect: false, action: "fail_human" },
  ERR_SEQ_GAP: { retryable: false, disconnect: false, action: "fail_human" },
  ERR_RATE_LIMITED: { retryable: true, disconnect: false, action: "retry_backoff" },
  ERR_QUEUE_FULL: { retryable: true, disconnect: false, action: "retry_backoff" },
  ERR_FILE_NOT_FOUND: { retryable: false, disconnect: false, action: "refresh_state" },
  ERR_FILE_NOT_READY: { retryable: true, disconnect: false, action: "retry_once" },
  ERR_FILE_RECYCLED: { retryable: false, disconnect: false, action: "fail_human" },
  ERR_FILE_DELETED: { retryable: false, disconnect: false, action: "fail_human" },
  ERR_UPLOAD_EXPIRED: { retryable: false, disconnect: false, action: "fail_human" }, // 已废弃(数据面统一 FILE_DELETED),保留兼容
  ERR_QUOTA_EXCEEDED: { retryable: false, disconnect: false, action: "fail_human" },
  ERR_SVC_NOT_FOUND: { retryable: false, disconnect: false, action: "refresh_state" },
  ERR_NODE_OFFLINE: { retryable: true, disconnect: false, action: "retry_backoff" },
  ERR_SVC_CONFLICT: { retryable: false, disconnect: false, action: "fail_human" },
  ERR_DIRECT_FAILED: { retryable: false, disconnect: false, action: "none" },
  ERR_INTERNAL: { retryable: true, disconnect: false, action: "retry_backoff", max_attempts: 3 },
};

/** HTTP 层码表(/v1、/files)。 */
export const HTTP_ERRORS: Record<string, ErrPolicy> = {
  ERR_NOT_AUTHENTICATED: { retryable: false, action: "refresh" },
  ERR_TOKEN_EXPIRED: { retryable: false, action: "refresh" },
  ERR_TOKEN_REVOKED: { retryable: false, action: "relogin" },
  ERR_RATE_LIMITED: { retryable: true, action: "retry_backoff" },
  ERR_BAD_REQUEST: { retryable: false, action: "fail_human" },
  ERR_METHOD_NOT_ALLOWED: { retryable: false, action: "fail_human" },
  ERR_QR_INVALID: { retryable: false, action: "fail_human" },
  ERR_CONV_FROZEN: { retryable: false, action: "fail_human" },
  ERR_ACCOUNT_DISABLED: { retryable: false, action: "fail_human" },
  ERR_NOT_FOUND: { retryable: false, action: "refresh_state" },
  ERR_CONFLICT: { retryable: false, action: "fail_human" },
  ERR_INTERNAL: { retryable: false, action: "fail_human" },
  ERR_FILE_NOT_FOUND: { retryable: false, action: "refresh_state" },
  ERR_FILE_NOT_READY: { retryable: true, action: "retry_once" },
  ERR_HASH_MISMATCH: { retryable: true, action: "retry_bad_chunks" },
  ERR_FILE_RECYCLED: { retryable: false, action: "fail_human" },
  ERR_FILE_DELETED: { retryable: false, action: "fail_human" },
  ERR_UPLOAD_EXPIRED: { retryable: false, action: "fail_human" },
  ERR_FILE_TOO_LARGE: { retryable: false, action: "fail_human" },
  ERR_STORAGE_FULL: { retryable: false, action: "fail_human" },
  ERR_QUOTA_EXCEEDED: { retryable: false, action: "fail_human" },
  ERR_MAIL_UNAVAILABLE: { retryable: false, action: "fail_human" },
};

const UNKNOWN: ErrPolicy = { retryable: false, action: "fail_human" };

/** 查表:未列码走通则(不重试、交人工、透传 message)。 */
export function policyFor(code: string, layer: "frame" | "http" = "frame"): ErrPolicy {
  const table = layer === "http" ? HTTP_ERRORS : FRAME_ERRORS;
  return table[code] ?? UNKNOWN;
}
