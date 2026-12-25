/** index.ts:核心包出口(对外只暴露这几件东西)。 */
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
  isJsonType,
  isBinaryType,
  toHex,
  fromHex,
} from "./frame.ts";
export type { Frame, FrameHeader, FrameErrorCode, FrameType } from "./frame.ts";
export { policyFor, FRAME_ERRORS, HTTP_ERRORS } from "./errors.ts";
export type { ErrAction, ErrPolicy } from "./errors.ts";
export { MemoryStore } from "./store.ts";
export type { ConvMeta, ConvState, Store, StoredMessage } from "./store.ts";
export { ImtreeHttp, HttpError, parseRetryAfter } from "./http.ts";
export type { FetchLike, HttpOptions, RequestOptions } from "./http.ts";
export { ConvDirectory } from "./convs.ts";
export type { ConvDirectoryOptions, ConvListItem } from "./convs.ts";
export { ChatService } from "./service.ts";
export type { ChatServiceOptions, SelfIdentity, ServiceEvent } from "./service.ts";
export { MemoryKv, IdbKv, KV_STORES } from "./kv.ts";
export type { KvBackend, KvStoreName } from "./kv.ts";
export { PersistentStore, msgKey } from "./store-persist.ts";
export { KvCredentials } from "./credentials.ts";
export { OutboxPersistence } from "./outbox-persist.ts";
export type { PersistedOutboxEntry } from "./outbox.ts";
export type { Transport } from "./transport.ts";
export { ImtreeClient, ErrResponse, SeqGapError, NoCredentialsError, RefreshReplayedError } from "./client.ts";
export { Outbox } from "./outbox.ts";
export type { OutboxEntry, OutboxStatus, SendOutcome } from "./outbox.ts";
export { MemoryCredentials } from "./credentials.ts";
export type { CredentialState, CredentialStore } from "./credentials.ts";
export { NodeTcpTransport } from "./transport.ts";
export type { TcpTransportOptions } from "./transport.ts";
export { WebSocketTransport } from "./ws.ts";
export type { WsTransportOptions } from "./ws.ts";
export type { AuthOk, ClientEvent, ClientOptions, ClientState, PullResult, SendResult } from "./client.ts";
export { bareUserId, asPrincipal, sameUser, isReservedUserIdName } from "./user.ts";
export { FileUploader, planChunks, UploadError, fmtSize, DEFAULT_CHUNK_SIZE, MAX_FILE_SIZE, HARD_CAP } from "./files.ts";
export type { UploadSource, UploadResult, UploadProgress, UploadLedger, ChunkPlan } from "./files.ts";
export { Sha256, sha256Hex, sha256Blob } from "./sha256.ts";
export type {
  GrantRow,
  NodeApiRow,
  NodeRow,
  NodeEnrollRequest,
  NodeRenewRequest,
  NodeCertResponse,
  NodeRevokeResponse,
} from "./http.ts";
