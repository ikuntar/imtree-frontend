/**
 * ws.ts:WebSocket 传输(浏览器 + Node 通用,PROTOCOL §2.1)。
 *
 * 线上约定(与后端 internal/transport/ws.go 对齐):
 *  - 路径 `GET /ws`(wss),TLS 由 HTTPS 口提供;
 *  - **首条二进制消息 = 握手字节 0x49**,服务端也必须回一条 0x49;
 *  - 此后**每条二进制消息恰好一帧**(含 4B 长度前缀)。服务端一次 Write = 一条
 *    消息;我们这侧一条消息发一帧。为兼容代理/实现对消息的重组,读侧仍走
 *    FrameReader(消息内多帧/半帧都能吃下)。
 *  - 文本消息一律忽略(非协议数据,服务端同样宽容)。
 *
 * 证书:浏览器无法设置 CA(走系统信任库);Node 端测试用 `NODE_EXTRA_CA_CERTS`
 * 指向根 CA 即可,无需在此实现 pinning。
 */

import { FrameError, FrameReader, TRANSPORT_ID } from "./frame.ts";
import type { Frame } from "./frame.ts";
import type { Transport } from "./transport.ts";

export interface WsTransportOptions {
  /** 完整 ws 地址,如 `wss://127.0.0.1:28080/ws`。 */
  url: string;
  /** 握手超时(毫秒),默认 5000。 */
  handshakeTimeoutMs?: number;
}

export class WebSocketTransport implements Transport {
  readonly endpoint: string;
  private opts: WsTransportOptions;
  private ws: WebSocket | null = null;
  private reader = new FrameReader();
  private dataHandler: (f: Frame) => void = () => {};
  private fatalHandler: (e: Error) => void = () => {};
  private closeHandler: (r: string) => void = () => {};
  private handshakeDone = false;
  private closedByUs = false;

  constructor(opts: WsTransportOptions) {
    this.opts = opts;
    this.endpoint = opts.url;
  }

  static async create(opts: WsTransportOptions): Promise<WebSocketTransport> {
    return new WebSocketTransport(opts);
  }

  connect(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timeoutMs = this.opts.handshakeTimeoutMs ?? 5000;
      let settled = false;
      const ws = new WebSocket(this.opts.url);
      ws.binaryType = "arraybuffer";
      this.ws = ws;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.fail(new Error(`transport 协商超时(ws 未回 0x49,${timeoutMs}ms)`), reject);
      }, timeoutMs);

      ws.onopen = () => {
        // 首条二进制消息 = 握手字节
        ws.send(new Uint8Array([TRANSPORT_ID]));
      };

      ws.onmessage = (ev: MessageEvent) => {
        const data = ev.data;
        if (!(data instanceof ArrayBuffer)) return; // 文本消息:非协议数据
        const bytes = new Uint8Array(data);

        if (!this.handshakeDone) {
          if (bytes.length === 0) return; // 空消息忽略,继续等
          if (bytes[0] !== TRANSPORT_ID) {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            this.fail(new Error(`transport ID 不匹配(收到 0x${bytes[0].toString(16)})`), reject);
            return;
          }
          this.handshakeDone = true;
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve();
          }
          const rest = bytes.subarray(1);
          if (rest.length > 0) this.feed(rest);
          return;
        }
        this.feed(bytes);
      };

      ws.onerror = () => {
        // 浏览器不暴露错误细节;握手期算连接失败,之后算致命
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`ws 连接失败:${this.opts.url}`));
          return;
        }
        this.fatalHandler(new Error("ws 传输错误"));
      };

      ws.onclose = (ev: CloseEvent) => {
        clearTimeout(timer);
        this.ws = null;
        if (!settled) {
          settled = true;
          reject(new Error(`ws 连接在握手前关闭(code=${ev.code})`));
          return;
        }
        if (this.closedByUs) return;
        this.closeHandler(`ws closed(code=${ev.code})`);
      };
    });
  }

  private feed(bytes: Uint8Array): void {
    try {
      for (const f of this.reader.push(bytes)) this.dataHandler(f);
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      this.fatalHandler(err instanceof FrameError ? err : new Error(`帧解析失败:${err.message}`));
      this.close();
    }
  }

  /** 握手失败:通知致命错误并拆链(不让 Promise 悬挂)。 */
  private fail(err: Error, reject?: (e: Error) => void): void {
    if (reject) reject(err);
    else this.fatalHandler(err);
    this.close();
  }

  onData(handler: (frame: Frame) => void): void {
    this.dataHandler = handler;
  }

  onFatal(handler: (err: Error) => void): void {
    this.fatalHandler = handler;
  }

  onClose(handler: (reason: string) => void): void {
    this.closeHandler = handler;
  }

  async send(bytes: Uint8Array): Promise<void> {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1) throw new Error("ws 传输未连接");
    ws.send(bytes); // 一条消息一帧(服务端据此对齐帧边界)
  }

  close(): void {
    this.closedByUs = true;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        ws.close();
      } catch {
        /* 已断开 */
      }
    }
  }
}
