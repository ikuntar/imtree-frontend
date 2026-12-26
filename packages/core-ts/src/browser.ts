/**
 * browser.ts:浏览器侧入口(界面只从这里 import)。
 *
 * 刻意**不导出** `NodeTcpTransport`(依赖 node:tls)与 `store-node`(依赖 node:fs):
 * 浏览器走 WebSocketTransport + IdbKv,打包时不需要 Node 内置模块。
 */

export {
  FRAME_VERSION,
  MAX_FRAME_BYTES,
  TRANSPORT_ID,
  Type,
  FrameError,
  FrameReader,
  encodeFrame,
  encodeJson,
  decodeJson,
  toHex,
  fromHex,
} from "./frame.ts";
export type { Frame, FrameHeader } from "./frame.ts";

export { policyFor, FRAME_ERRORS, HTTP_ERRORS } from "./errors.ts";
export type { ErrAction, ErrPolicy } from "./errors.ts";

export { MemoryStore } from "./store.ts";
export type { ConvMeta, ConvState, Store, StoredMessage } from "./store.ts";

export { ImtreeHttp, HttpError, secToMs, toEpochMs } from "./http.ts";
export { Sha256, sha256Hex, sha256Blob } from "./sha256.ts";
export type {
  FetchLike,
  HttpOptions,
  GrantRow,
  TempShareRow,
  TempShareCreated,
  NodeApiRow,
  NodeRow,
  NodeEnrollRequest,
  NodeRenewRequest,
  NodeCertResponse,
  NodeRevokeResponse,
  AdminUserRow,
  AdminUserDetail,
  AdminOverview,
  PushSubscriptionRow,
  AdminInviteRow,
  AdminConvRow,
  AdminAuditEntry,
  AdminAuditResp,
  AdminMailConfig,
  AdminMailPut,
  AdminMailTestResult,
  AdminMailUsage,
} from "./http.ts";

export { ConvDirectory } from "./convs.ts";
export type { ConvListItem } from "./convs.ts";

export { ChatService } from "./service.ts";
export type { ChatServiceOptions, SelfIdentity, ServiceEvent, StorageInfo } from "./service.ts";

export { IdbKv, MemoryKv, KV_STORES } from "./kv.ts";
export type { KvBackend } from "./kv.ts";

export { PersistentStore } from "./store-persist.ts";
export { KvCredentials, MemoryCredentials } from "./credentials.ts";
export type { CredentialState, CredentialStore } from "./credentials.ts";
export { OutboxPersistence } from "./outbox-persist.ts";
export { Outbox } from "./outbox.ts";
export type { PersistedOutboxEntry, SendOutcome } from "./outbox.ts";

export { WebSocketTransport } from "./ws.ts";
export type { WsTransportOptions } from "./ws.ts";
export type { Transport } from "./transport.ts";

export { ImtreeClient, ErrResponse, SeqGapError, NoCredentialsError, RefreshReplayedError } from "./client.ts";
export type { AuthOk, ClientEvent, ClientState, PullResult, SendResult } from "./client.ts";

export { bareUserId, asPrincipal, sameUser, isReservedUserIdName } from "./user.ts";
