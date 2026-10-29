/**
 * sha256.ts:增量 SHA-256(纯 TS,零依赖)。
 *
 * 为什么自己写:WebCrypto 的 `crypto.subtle.digest` **不支持增量**(要整个 buffer),
 * 而上传要边读边算(100MiB 全塞内存不划算,云盘上限就是 100MiB)。
 * 契约只要 sha256 一个算法、只用于上传前的内容指纹(不是签名/口令),自己实现足够;
 * 正确性用 Node 的 `crypto.createHash("sha256")` 对拍(见 test/files.test.ts)。
 */

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export class Sha256 {
  private h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  private buf = new Uint8Array(64);
  private bufLen = 0;
  private total = 0;
  private w = new Uint32Array(64);
  private done = false;

  /** 喂入任意长度字节(内部按 64B 分块)。 */
  update(data: Uint8Array): this {
    if (this.done) throw new Error("sha256:digest 之后不能再 update");
    this.total += data.length;
    let offset = 0;
    // 先把上次剩下的补齐
    if (this.bufLen > 0) {
      const need = 64 - this.bufLen;
      const take = Math.min(need, data.length);
      this.buf.set(data.subarray(0, take), this.bufLen);
      this.bufLen += take;
      offset = take;
      if (this.bufLen === 64) {
        this.compress(this.buf, 0);
        this.bufLen = 0;
      }
    }
    // 整块直压
    while (offset + 64 <= data.length) {
      this.compress(data, offset);
      offset += 64;
    }
    // 余量留到下次
    if (offset < data.length) {
      this.buf.set(data.subarray(offset), 0);
      this.bufLen = data.length - offset;
    }
    return this;
  }

  /** 收尾并返回 64 位小写 hex。调一次即终结。 */
  digestHex(): string {
    if (this.done) throw new Error("sha256:只能 digest 一次");
    this.done = true;
    const bits = this.total * 8;
    // 0x80 + 0 填充 + 8 字节大端长度
    const padLen = this.bufLen < 56 ? 56 - this.bufLen : 120 - this.bufLen;
    const tail = new Uint8Array(padLen + 8);
    tail[0] = 0x80;
    const hi = Math.floor(bits / 0x100000000);
    const lo = bits >>> 0;
    tail[padLen] = (hi >>> 24) & 0xff;
    tail[padLen + 1] = (hi >>> 16) & 0xff;
    tail[padLen + 2] = (hi >>> 8) & 0xff;
    tail[padLen + 3] = hi & 0xff;
    tail[padLen + 4] = (lo >>> 24) & 0xff;
    tail[padLen + 5] = (lo >>> 16) & 0xff;
    tail[padLen + 6] = (lo >>> 8) & 0xff;
    tail[padLen + 7] = lo & 0xff;
    // 注意:update 会改 total,这里用内部直接压,不经过 update
    const savedTotal = this.total;
    this.total = 0;
    this.updateTail(tail);
    this.total = savedTotal;
    let out = "";
    for (let i = 0; i < 8; i++) out += (this.h[i]! >>> 0).toString(16).padStart(8, "0");
    return out;
  }

  private updateTail(tail: Uint8Array): void {
    let offset = 0;
    if (this.bufLen > 0) {
      const take = Math.min(64 - this.bufLen, tail.length);
      this.buf.set(tail.subarray(0, take), this.bufLen);
      this.bufLen += take;
      offset = take;
      if (this.bufLen === 64) {
        this.compress(this.buf, 0);
        this.bufLen = 0;
      }
    }
    while (offset + 64 <= tail.length) {
      this.compress(tail, offset);
      offset += 64;
    }
    if (offset < tail.length) {
      this.buf.set(tail.subarray(offset), 0);
      this.bufLen = tail.length - offset;
    }
  }

  private compress(block: Uint8Array, off: number): void {
    const w = this.w;
    for (let i = 0; i < 16; i++) {
      const j = off + i * 4;
      w[i] = ((block[j]! << 24) | (block[j + 1]! << 16) | (block[j + 2]! << 8) | block[j + 3]!) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15]!;
      const y = w[i - 2]!;
      const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    const h = this.h;
    let a = h[0]!, b = h[1]!, c = h[2]!, d = h[3]!, e = h[4]!, f = h[5]!, g = h[6]!, hh = h[7]!;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + S1 + ch + K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h[0] = (h[0]! + a) >>> 0;
    h[1] = (h[1]! + b) >>> 0;
    h[2] = (h[2]! + c) >>> 0;
    h[3] = (h[3]! + d) >>> 0;
    h[4] = (h[4]! + e) >>> 0;
    h[5] = (h[5]! + f) >>> 0;
    h[6] = (h[6]! + g) >>> 0;
    h[7] = (h[7]! + hh) >>> 0;
  }
}

/** 便捷:一次性算一段字节。 */
export function sha256Hex(data: Uint8Array): string {
  return new Sha256().update(data).digestHex();
}

/**
 * 流式计算 Blob 的 sha256,**不把整个文件读进内存**。
 * 边读边报进度(上传界面唯一的"准备中"来源)。
 */
export async function sha256Blob(
  blob: Blob,
  onProgress?: (done: number, total: number) => void,
): Promise<string> {
  const total = blob.size;
  const hasher = new Sha256();
  const stream = blob.stream() as ReadableStream<Uint8Array> | undefined;
  if (stream && typeof stream.getReader === "function") {
    const reader = stream.getReader();
    let done = 0;
    for (;;) {
      const { done: end, value } = await reader.read();
      if (end) break;
      if (value) {
        hasher.update(value);
        done += value.byteLength;
        onProgress?.(done, total);
      }
    }
    return hasher.digestHex();
  }
  // 退化:没有 stream(极老的宿主)才整读
  const buf = new Uint8Array(await blob.arrayBuffer());
  hasher.update(buf);
  onProgress?.(total, total);
  return hasher.digestHex();
}
