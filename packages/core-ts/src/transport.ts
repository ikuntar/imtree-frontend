/**
 * transport.ts:传输抽象 + Node 侧实现(WS 版本后续补,接口不变)。
 *
 * 连接序(PROTOCOL §2.1):先做首字节协商(客户端发 0x49,服务端回 0x49),
 * 之后才按帧读写。协商失败 = 该传输不支持,直接断连,不发 ERR。
 *
 * 证书策略:按"pinning 根 CA"验证链(ca=根证书),但**不校验主机名**——
 * 服务端证书可能只带 IP SAN,而设计上信任来自配对时拿到的根 CA 指纹(TOFU),
 * 不是域名体系。HTTP 面同理。
 */

import { FrameError, FrameReader, TRANSPORT_ID } from "./frame.ts";
import type { Frame } from "./frame.ts";

export interface Transport {
  connect(): Promise<void>;
  send(bytes: Uint8Array): Promise<void>;
  onData(handler: (frame: Frame) => void): void;
  onFatal(handler: (err: Error) => void): void;
  onClose(handler: (reason: string) => void): void;
  close(): void;
  readonly endpoint: string;
}

export interface TcpTransportOptions {
  host: string;
  port: number;
  /** 根 CA(PEM 字节)。给了就按自签根校验链;不给时默认走系统根证书池严格校验。 */
  caPem?: Uint8Array;
  /** false = 明文 TCP(仅测试用)。 */
  tls?: boolean;
  /** 显式跳过主机名/IP SAN 校验(默认 false;仅在显式 TOFU 根 CA 且叶证书无 SAN 时按需启用)。 */
  skipHostnameVerify?: boolean;
  /** 显式跳过 TLS 校验(默认 false，仅本地调试用)。 */
  insecureSkipVerify?: boolean;
}

export class NodeTcpTransport implements Transport {
  readonly endpoint: string;
  private opts: TcpTransportOptions;
  private socket: any = null;
  private reader = new FrameReader();
  private dataHandler: (f: Frame) => void = () => {};
  private fatalHandler: (e: Error) => void = () => {};
  private closeHandler: (r: string) => void = () => {};
  private handshakeDone = false;
  private handshakeResolve: (() => void) | null = null;
  private handshakeReject: ((e: Error) => void) | null = null;

  constructor(opts: TcpTransportOptions) {
    this.opts = opts;
    this.endpoint = `${opts.host}:${opts.port}`;
  }

  static async create(opts: TcpTransportOptions): Promise<NodeTcpTransport> {
    return new NodeTcpTransport(opts);
  }

  async connect(): Promise<void> {
    const useTls = this.opts.tls !== false;
    let sock: any;
    if (useTls) {
      const tls = await import("node:tls");
      const net = await import("node:net");
      const ca = this.opts.caPem ? Buffer.from(this.opts.caPem) : undefined;
      const tlsOpts: Record<string, unknown> = {
        host: this.opts.host,
        port: this.opts.port,
        rejectUnauthorized: this.opts.insecureSkipVerify === true ? false : true,
      };
      if (net.isIP(this.opts.host) === 0) {
        tlsOpts.servername = this.opts.host;
      }
      if (ca) {
        tlsOpts.ca = ca;
        if (this.opts.skipHostnameVerify === true) {
          tlsOpts.checkServerIdentity = () => undefined;
        }
      }
      sock = tls.connect(tlsOpts);
    } else {
      const net = await import("node:net");
      sock = net.connect({ host: this.opts.host, port: this.opts.port });
    }
    sock.setNoDelay(true);
    this.attach(sock);
    await new Promise<void>((resolve, reject) => {
      const onReady = () => {
        sock.removeListener("error", onErr);
        resolve();
      };
      const onErr = (e: Error) => {
        sock.removeListener(useTls ? "secureConnect" : "connect", onReady);
        reject(e);
      };
      sock.once(useTls ? "secureConnect" : "connect", onReady);
      sock.once("error", onErr);
    });
    // 首字节协商:客户端先发 0x49,服务端必须回 0x49
    const hs = new Promise<void>((resolve, reject) => {
      this.handshakeResolve = resolve;
      this.handshakeReject = reject;
    });
    sock.write(Buffer.from([TRANSPORT_ID]));
    await Promise.race([
      hs,
      new Promise<void>((_, rej) =>
        setTimeout(() => rej(new Error("transport 协商超时(未收到 0x49)")), 5000),
      ),
    ]);
  }

  private attach(socket: any): void {
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => {
      if (!this.handshakeDone) {
        const first = chunk[0];
        if (first !== TRANSPORT_ID) {
          this.handshakeReject?.(new Error(`transport ID 不匹配(收到 0x${(first ?? 0).toString(16)})`));
          socket.destroy();
          return;
        }
        this.handshakeDone = true;
        this.handshakeResolve?.();
        chunk = chunk.subarray(1);
        if (chunk.length === 0) return;
      }
      try {
        for (const f of this.reader.push(new Uint8Array(chunk))) this.dataHandler(f);
      } catch (e) {
        this.fatalHandler(e instanceof FrameError ? e : new Error(String(e)));
        this.close();
      }
    });
    socket.on("close", () => this.closeHandler("socket closed"));
    socket.on("error", (e: Error) => this.fatalHandler(e));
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
    if (!this.socket) throw new Error("传输未连接");
    await new Promise<void>((resolve, reject) => {
      this.socket.write(Buffer.from(bytes), (err?: Error) => (err ? reject(err) : resolve()));
    });
  }

  close(): void {
    try {
      this.socket?.destroy();
    } catch {
      /* 已断开 */
    }
  }
}
