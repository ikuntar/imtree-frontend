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
export type { ConvState, Store, StoredMessage } from "./store.ts";
export type { Transport } from "./transport.ts";
export { ImtreeClient, ErrResponse, SeqGapError } from "./client.ts";
export type { AuthOk, ClientEvent, ClientOptions, PullResult, SendResult } from "./client.ts";
export { bareUserId, asPrincipal, sameUser } from "./user.ts";
