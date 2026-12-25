/**
 * frame.ts:帧编解码(PROTOCOL §2)。
 *
 * 不变量(逐条对应协议):
 *  - 首字节 transport ID = 0x49('I'),由传输层负责,不在本文件;
 *  - 每帧 = u32 大端长度前缀 + 8B 帧头 + 载荷;前缀值 = 帧头+载荷,不含前缀本身;
 *  - 帧头 ver(1) type(1) flags(2 BE) rid(4 BE);
 *  - 单帧(含头)≤ 16MiB;
 *  - JSON 帧 = 0x01-0x3F ∪ {0x90,0x91,0xF0,0xF1};二进制 = 0x80(0x81-0x8F 预留);
 *  - 解析器必须吃半包/粘包:长度前缀是唯一帧边界权威。
 *
 * 注意:Node 的类型剥离不认 TS 的参数属性/枚举,故此处只用可擦除语法。
 */

export const FRAME_VERSION = 1;
export const TRANSPORT_ID = 0x49;
export const MAX_FRAME_BYTES = 16 * 1024 * 1024;
export const HEADER_BYTES = 8;

/** 帧类型(PROTOCOL §2.2)。 */
export const Type = {
  AUTH: 0x01,
  AUTH_OK: 0x02,
  ERR: 0x03,
  MSG: 0x10,
  MSG_ACK: 0x11,
  PULL: 0x12,
  PULL_RESP: 0x13,
  NOTE: 0x20,
  GRP_ADD: 0x21,
  GRP_KICK: 0x22,
  GRP_LEAVE: 0x23,
  STREAM_OPEN: 0x30,
  CLOSE: 0x31,
  ACK: 0x32,
  DATA: 0x80,
  SVC_REG: 0x90,
  SVC_LIST: 0x91,
  LAN_AUTH_REQ: 0x92,
  LAN_AUTH_RESP: 0x93,
  PING: 0xf0,
  PONG: 0xf1,
} as const;

export type FrameType = (typeof Type)[keyof typeof Type];

export interface FrameHeader {
  ver: number;
  type: number;
  flags: number;
  rid: number;
}

export interface Frame {
  header: FrameHeader;
  payload: Uint8Array;
}

export type FrameErrorCode = "BAD_FRAME" | "FRAME_TOO_LARGE" | "VERSION_MISMATCH";

export class FrameError extends Error {
  code: FrameErrorCode;

  constructor(code: FrameErrorCode, message: string) {
    super(message);
    this.name = "FrameError";
    this.code = code;
  }
}

/** JSON 帧类型判定(0x90-0x93 与 0xF0/0xF1 虽在高段,载荷仍是 JSON)。 */
export function isJsonType(t: number): boolean {
  return (
    (t >= 0x01 && t <= 0x3f) ||
    t === 0x90 ||
    t === 0x91 ||
    t === 0x92 ||
    t === 0x93 ||
    t === 0xf0 ||
    t === 0xf1
  );
}

/** 二进制帧:仅 0x80 已启用,0x81-0x8F 预留。 */
export function isBinaryType(t: number): boolean {
  return t === 0x80 || (t >= 0x81 && t <= 0x8f);
}

/** 组帧:返回含长度前缀的完整字节。payload 为 JSON 时请用 encodeJson。 */
export function encodeFrame(header: FrameHeader, payload: Uint8Array = new Uint8Array(0)): Uint8Array {
  const total = HEADER_BYTES + payload.length;
  if (total > MAX_FRAME_BYTES) {
    throw new FrameError("FRAME_TOO_LARGE", `帧长 ${total} 超上限 ${MAX_FRAME_BYTES}`);
  }
  if (header.ver !== FRAME_VERSION) {
    throw new FrameError("VERSION_MISMATCH", `ver 必须为 ${FRAME_VERSION},收到 ${header.ver}`);
  }
  const out = new Uint8Array(4 + total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, total, false);
  out[4] = header.ver;
  out[5] = header.type;
  dv.setUint16(6, header.flags, false);
  dv.setUint32(8, header.rid >>> 0, false);
  out.set(payload, 12);
  return out;
}

/** 组 JSON 帧(字段名 snake_case 由调用方负责;此处只保证 UTF-8 无 BOM)。 */
export function encodeJson(type: number, rid: number, obj: unknown, flags = 0): Uint8Array {
  const payload = new TextEncoder().encode(JSON.stringify(obj ?? {}));
  return encodeFrame({ ver: FRAME_VERSION, type, flags, rid }, payload);
}

/** 解 JSON 载荷。禁止 BOM;非对象/语法非法 → BAD_FRAME。 */
export function decodeJson(frame: Frame): Record<string, unknown> {
  const bytes = frame.payload;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    throw new FrameError("BAD_FRAME", "JSON 载荷带 BOM");
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new FrameError("BAD_FRAME", "JSON 载荷不是合法 UTF-8");
  }
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new FrameError("BAD_FRAME", `JSON 载荷语法非法: ${text.slice(0, 80)}`);
  }
  if (v === null || typeof v !== "object" || Array.isArray(v)) {
    throw new FrameError("BAD_FRAME", "JSON 载荷必须是 object");
  }
  return v as Record<string, unknown>;
}

/**
 * 增量帧解析器:push(chunk) 返回本次能完整解出的帧。
 * 半包留在内部缓冲;长度前缀非法/超限/ver 不符抛 FrameError(调用方应按"断连重连"处理)。
 */
export class FrameReader {
  private buf: Uint8Array = new Uint8Array(0);
  private head = 0;
  private tail = 0;

  push(chunk: Uint8Array): Frame[] {
    if (chunk.length > 0) {
      const unread = this.tail - this.head;
      if (this.buf.length - this.tail >= chunk.length) {
        this.buf.set(chunk, this.tail);
        this.tail += chunk.length;
      } else if (this.buf.length >= unread + chunk.length) {
        if (unread > 0) this.buf.copyWithin(0, this.head, this.tail);
        this.head = 0;
        this.buf.set(chunk, unread);
        this.tail = unread + chunk.length;
      } else {
        const needed = unread + chunk.length;
        const cap = Math.max(4096, this.buf.length * 2, needed);
        const next = new Uint8Array(cap);
        if (unread > 0) next.set(this.buf.subarray(this.head, this.tail), 0);
        next.set(chunk, unread);
        this.buf = next;
        this.head = 0;
        this.tail = needed;
      }
    }
    const frames: Frame[] = [];
    for (;;) {
      const avail = this.tail - this.head;
      if (avail < 4) break;
      const dv = new DataView(this.buf.buffer, this.buf.byteOffset + this.head, avail);
      const total = dv.getUint32(0, false);
      if (total > MAX_FRAME_BYTES) {
        throw new FrameError("FRAME_TOO_LARGE", `长度前缀声明 ${total} 超上限`);
      }
      if (total < HEADER_BYTES) {
        throw new FrameError("BAD_FRAME", `长度前缀声明 ${total} 小于帧头 ${HEADER_BYTES}`);
      }
      if (avail < 4 + total) break;
      const ver = this.buf[this.head + 4]!;
      if (ver !== FRAME_VERSION) {
        throw new FrameError("VERSION_MISMATCH", `帧头 ver=${ver},期望 ${FRAME_VERSION}`);
      }
      const header: FrameHeader = {
        ver,
        type: this.buf[this.head + 5]!,
        flags: dv.getUint16(6, false),
        rid: dv.getUint32(8, false),
      };
      const payload = this.buf.slice(this.head + 4 + HEADER_BYTES, this.head + 4 + total);
      frames.push({ header, payload });
      this.head += 4 + total;
    }
    if (this.head === this.tail) {
      this.head = 0;
      this.tail = 0;
      if (this.buf.length > 65536) this.buf = new Uint8Array(0);
    }
    return frames;
  }
}

/** 十六进制工具(测试与日志用)。 */
export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
}

export function fromHex(hex: string): Uint8Array {
  const clean = hex.replace(/\s+/g, "");
  if (clean.length % 2 !== 0) throw new Error("hex 长度必须为偶数");
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}
