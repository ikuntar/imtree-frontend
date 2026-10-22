/**
 * fake.ts:测试用的假服务端传输(实现 Transport 接口)。
 * 只用来验证客户端状态机(补拉/空洞/幂等/心跳),不模拟真实 TCP。
 */
import { FrameReader, Type, decodeJson, encodeJson } from "../src/frame.ts";
import type { Frame } from "../src/frame.ts";
import type { Transport } from "../src/transport.ts";

export type Handler = (frame: Frame, reply: (type: number, payload: object, rid?: number) => void) => void;

export class FakeServer implements Transport {
  readonly endpoint = "fake";
  private handler: Handler;
  private data: (f: Frame) => void = () => {};
  private fatal: (e: Error) => void = () => {};
  private closeH: (r: string) => void = () => {};
  private reader = new FrameReader();
  /** 记录客户端发来的每一帧(断言幂等重发用)。 */
  sent: Array<{ type: number; payload: Record<string, unknown>; rid: number }> = [];

  constructor(handler: Handler) {
    this.handler = handler;
  }

  async connect(): Promise<void> {}

  async send(bytes: Uint8Array): Promise<void> {
    for (const f of this.reader.push(bytes)) {
      const payload = f.header.type === Type.DATA ? {} : decodeJson(f);
      this.sent.push({ type: f.header.type, payload, rid: f.header.rid });
      this.handler(f, (type, obj, rid) => {
        const frame = encodeJson(type, rid ?? f.header.rid, obj);
        queueMicrotask(() => {
          for (const got of new FrameReader().push(frame)) this.data(got);
        });
      });
    }
  }

  onData(h: (f: Frame) => void): void {
    this.data = h;
  }

  onFatal(h: (e: Error) => void): void {
    this.fatal = h;
  }

  onClose(h: (r: string) => void): void {
    this.closeH = h;
  }

  close(): void {
    this.closeH("fake closed");
  }

  /** 模拟对端异常断开(不带 ERR,直接断链)。 */
  destroy(): void {
    this.closeH("fake destroyed");
  }

  /** 主动向客户端推一帧(模拟投递/心跳)。 */
  push(type: number, payload: object, rid = 0): void {
    const bytes = encodeJson(type, rid, payload);
    for (const f of new FrameReader().push(bytes)) this.data(f);
  }
}
