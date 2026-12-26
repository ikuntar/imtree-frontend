/**
 * files.ts:云盘上传(流式哈希 → 分片 → 断点续传 → complete)。
 *
 * 设计依据 DESIGN-FRONTEND §10(契约面 docs/API.md §2):
 *  - initiate 返回的 `chunks` **恒为空**,所以"哪些片传过了"只能客户端记账 → 本地 ledger;
 *  - complete 不声明分片 hash,让服务端自己算(否则两本账混在一起,出错更难定位);
 *  - `422 ERR_HASH_MISMATCH` 带 `bad_chunks` → 只重传这些 idx,最多 2 轮;
 *  - `410 ERR_UPLOAD_EXPIRED`(上传会话 24h 过期)→ 丢账、重新 initiate(新 file_id);
 *  - 超限**在上传前就拦住**(4GiB 硬顶 / 100MiB 单文件 / 片长必须落在服务端区间)。
 */

import { Sha256 } from "./sha256.ts";
import type { ImtreeHttp } from "./http.ts";
import { HttpError } from "./http.ts";
import type { KvBackend } from "./kv.ts";

/** 服务端默认片长(API §2.1:省略 = 配置默认 8MiB,且不得超过它)。 */
export const DEFAULT_CHUNK_SIZE = 8 * 1024 * 1024;
/** 单文件上限 / 硬顶(PARAMS:max_file_size 100MiB,hard_cap 4GiB)。 */
export const MAX_FILE_SIZE = 100 * 1024 * 1024;
export const HARD_CAP = 4 * 1024 * 1024 * 1024;
/** 服务端上传会话有效期(过期回 410 ERR_UPLOAD_EXPIRED)。 */
const LEDGER_TTL_MS = 24 * 60 * 60 * 1000;
const LEDGER_STORE = "kv";
const LEDGER_PREFIX = "upload:";

export interface ChunkPlan {
  idx: number;
  start: number;
  end: number; // 不含
  length: number;
}

/** 分片计划:末片长度 = size - (total-1)*chunkSize。 */
export function planChunks(size: number, chunkSize: number = DEFAULT_CHUNK_SIZE): ChunkPlan[] {
  if (!Number.isInteger(size) || size <= 0) throw new Error("planChunks:size 必须是正整数");
  if (!Number.isInteger(chunkSize) || chunkSize <= 0) throw new Error("planChunks:chunkSize 必须是正整数");
  const out: ChunkPlan[] = [];
  for (let start = 0, idx = 0; start < size; idx++) {
    const end = Math.min(start + chunkSize, size);
    out.push({ idx, start, end, length: end - start });
    start = end;
  }
  return out;
}

export interface UploadLedger {
  fileId: string;
  name: string;
  size: number;
  sha256: string;
  chunkSize: number;
  chunkTotal: number;
  /** 已确认成功的分片下标。 */
  done: number[];
  createdAt: number;
  /** 首次 initiate 时的上传意图：复用账本前必须核对，否则会把云盘常驻/会话附件语义串用。 */
  expectMessage?: boolean;
  pinned?: boolean;
}

export class UploadError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "UploadError";
    this.code = code;
  }
}

export interface UploadProgress {
  /** hash = 准备(边读边算指纹);chunk = 传片;complete = 服务端校验。 */
  phase: "hash" | "chunk" | "complete";
  /** 已完成量 / 总量(单位随 phase:hash 是字节,chunk 是片数)。 */
  done: number;
  total: number;
  fileId?: string;
}

export interface UploadSource {
  name: string;
  size: number;
  mime?: string;
  blob: Blob;
  /** 是否作为聊天附件发出（纯云盘上传传 false；默认 true 兼容旧调用方）。 */
  expectMessage?: boolean;
  /** 是否作为个人云盘常驻文件保存（豁免 48h GC）。 */
  pinned?: boolean;
}

export interface UploadResult {
  fileId: string;
  status: string;
  thumbStatus?: string;
  name: string;
  size: number;
  mime: string;
  sha256: string;
}

export interface FileUploaderOptions {
  http: ImtreeHttp;
  kv: KvBackend;
  chunkSize?: number;
  /** 并发片数(默认 3:后端 KindUpload 10/分钟 initiate,带宽与内存折中)。 */
  concurrency?: number;
  maxFileSize?: number;
  hardCap?: number;
  now?: () => number;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error ? signal.reason : new DOMException("上传已取消", "AbortError");
}

function isAbortError(e: unknown): boolean {
  return e instanceof Error && (e.name === "AbortError" || e.message === "上传已取消");
}

export class FileUploader {
  private http: ImtreeHttp;
  private kv: KvBackend;
  private chunkSize: number;
  private concurrency: number;
  private maxFileSize: number;
  private hardCap: number;
  private now: () => number;

  constructor(opts: FileUploaderOptions) {
    this.http = opts.http;
    this.kv = opts.kv;
    this.chunkSize = opts.chunkSize ?? DEFAULT_CHUNK_SIZE;
    this.concurrency = Math.max(1, opts.concurrency ?? 3);
    this.maxFileSize = opts.maxFileSize ?? MAX_FILE_SIZE;
    this.hardCap = opts.hardCap ?? HARD_CAP;
    this.now = opts.now ?? (() => Date.now());
  }

  /**
   * 上传一个文件。可重复调用同一内容(命中本地账 → 只补未完成的片)。
   * 失败抛 HttpError(服务端错误)或 UploadError(本地前置检查/状态)。
   */
  async upload(
    src: UploadSource,
    onProgress?: (p: UploadProgress) => void,
    opts?: { signal?: AbortSignal },
  ): Promise<UploadResult> {
    const signal = opts?.signal;
    this.precheck(src.size);
    throwIfAborted(signal);

    onProgress?.({ phase: "hash", done: 0, total: src.size });
    const sha256 = await this.hashBlob(
      src.blob,
      src.size,
      (done) => onProgress?.({ phase: "hash", done, total: src.size }),
      signal,
    );
    const mime = src.mime || "application/octet-stream";

    throwIfAborted(signal);
    const expectMessage = src.expectMessage ?? true;
    const pinned = src.pinned ?? false;
    const intentSrc: UploadSource = { ...src, expectMessage, pinned };
    let ledger = await this.loadLedger(sha256, src.size, src.name);
    if (
      ledger &&
      (ledger.expectMessage !== undefined || ledger.pinned !== undefined) &&
      ((ledger.expectMessage ?? true) !== expectMessage || Boolean(ledger.pinned) !== pinned)
    ) {
      // 同一内容换了上传意图(如曾取消的云盘上传 → 当附件发送)：旧 file_id 的 flags 不对，丢弃账本重新 initiate。
      await this.dropLedger(sha256, src.size, src.name);
      ledger = null;
    }
    if (ledger) {
      onProgress?.({ phase: "chunk", done: ledger.done.length, total: ledger.chunkTotal, fileId: ledger.fileId });
    } else {
      ledger = await this.initiate(intentSrc, sha256, mime, signal);
    }

    try {
      await this.pushMissing(ledger, src.blob, onProgress, signal);
      const result = await this.complete(ledger, src.blob, onProgress, signal);
      await this.dropLedger(sha256, src.size, src.name);
      return { ...result, name: src.name, size: src.size, mime, sha256 };
    } catch (e) {
      // 主动取消时保留账本,下次选同文件可直接断点续传。
      if (signal?.aborted || isAbortError(e)) throw e;
      // 上传会话过期:服务端已经把这条 uploading 行清掉了 —— 丢账重开一次(仅一次)
      if (e instanceof HttpError && e.code === "ERR_UPLOAD_EXPIRED") {
        await this.dropLedger(sha256, src.size, src.name);
        const fresh = await this.initiate({ ...src, expectMessage, pinned }, sha256, mime, signal);
        await this.pushMissing(fresh, src.blob, onProgress, signal);
        const result = await this.complete(fresh, src.blob, onProgress, signal);
        await this.dropLedger(sha256, src.size, src.name);
        return { ...result, name: src.name, size: src.size, mime, sha256 };
      }
      throw e;
    }
  }

  /** 本地前置检查:能拦就拦,别让 100MiB 的字节先跑一趟网络。 */
  private precheck(size: number): void {
    if (!Number.isFinite(size) || size <= 0) throw new UploadError("ERR_EMPTY_FILE", "这个文件是空的,发不了。");
    if (size > this.hardCap)
      throw new UploadError("ERR_FILE_TOO_LARGE", "超过 4GiB 硬顶:请走共享目录,别用浏览器上传。");
    if (size > this.maxFileSize)
      throw new UploadError(
        "ERR_FILE_TOO_LARGE",
        `超过单文件上限(${fmtSize(this.maxFileSize)}):请走共享目录,或让管理员调高上限。`,
      );
  }

  private async hashBlob(blob: Blob, size: number, tick: (done: number) => void, signal?: AbortSignal): Promise<string> {
    const hasher = new Sha256();
    const stream = (blob.stream?.() ?? undefined) as ReadableStream<Uint8Array> | undefined;
    if (stream && typeof stream.getReader === "function") {
      const reader = stream.getReader();
      let done = 0;
      for (;;) {
        throwIfAborted(signal);
        const { done: end, value } = await reader.read();
        if (end) break;
        if (value) {
          hasher.update(value);
          done += value.byteLength;
          tick(done);
        }
      }
      return hasher.digestHex();
    }
    throwIfAborted(signal);
    hasher.update(new Uint8Array(await blob.arrayBuffer()));
    tick(size);
    return hasher.digestHex();
  }

  private async initiate(src: UploadSource, sha256: string, mime: string, signal?: AbortSignal): Promise<UploadLedger> {
    const res = await this.http.initiateUpload({
      name: src.name,
      size: src.size,
      sha256,
      chunk_size: this.chunkSize,
      mime,
      expect_message: src.expectMessage ?? true,
      ...(src.pinned !== undefined ? { pinned: src.pinned } : {}),
    });
    throwIfAborted(signal);
    const chunkSize = Number(res.chunk_size ?? this.chunkSize);
    const chunkTotal = Number(res.chunk_total ?? planChunks(src.size, chunkSize).length);
    const ledger: UploadLedger = {
      fileId: String(res.file_id),
      name: src.name,
      size: src.size,
      sha256,
      chunkSize,
      chunkTotal,
      done: [],
      createdAt: this.now(),
      expectMessage: src.expectMessage ?? true,
      pinned: src.pinned ?? false,
    };
    await this.saveLedger(ledger);
    return ledger;
  }

  /** 并发传缺片;每片成功即写穿账本(刷新/断网后能续)。 */
  private async pushMissing(
    ledger: UploadLedger,
    blob: Blob,
    onProgress?: (p: UploadProgress) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const plan = planChunks(ledger.size, ledger.chunkSize);
    const missing = plan.filter((c) => !ledger.done.includes(c.idx));
    let finished = ledger.done.length;
    onProgress?.({ phase: "chunk", done: finished, total: plan.length, fileId: ledger.fileId });

    const queue = [...missing];
    const worker = async (): Promise<void> => {
      for (;;) {
        throwIfAborted(signal);
        const item = queue.shift();
        if (!item) return;
        const bytes = new Uint8Array(await blob.slice(item.start, item.end).arrayBuffer());
        if (bytes.length !== item.length) {
          throw new UploadError(
            "ERR_CHUNK_SIZE",
            `分片长度不符:idx=${item.idx} 期望 ${item.length} 实际 ${bytes.length}`,
          );
        }
        await this.http.uploadChunk(ledger.fileId, item.idx, bytes, blob.type || undefined, signal);
        ledger.done.push(item.idx);
        finished++;
        await this.saveLedger(ledger);
        onProgress?.({ phase: "chunk", done: finished, total: plan.length, fileId: ledger.fileId });
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.concurrency, missing.length) }, worker));
  }

  /** 合并校验;422 只重传 bad_chunks(最多 2 轮)。 */
  private async complete(
    ledger: UploadLedger,
    blob: Blob,
    onProgress?: (p: UploadProgress) => void,
    signal?: AbortSignal,
  ): Promise<Omit<UploadResult, "name" | "size" | "mime" | "sha256">> {
    throwIfAborted(signal);
    onProgress?.({ phase: "complete", done: 0, total: 1, fileId: ledger.fileId });
    for (let round = 0; ; round++) {
      try {
        const res = await this.http.completeUpload(ledger.fileId, { sha256: ledger.sha256 }, signal);
        onProgress?.({ phase: "complete", done: 1, total: 1, fileId: ledger.fileId });
        return {
          fileId: ledger.fileId,
          status: String(res.status ?? "ready"),
          thumbStatus: res.thumb_status === undefined ? undefined : String(res.thumb_status),
        };
      } catch (e) {
        if (signal?.aborted || isAbortError(e)) throw e;
        if (!(e instanceof HttpError) || e.code !== "ERR_HASH_MISMATCH" || round >= 2) throw e;
        const bad = Array.isArray(e.extra.bad_chunks) ? (e.extra.bad_chunks as number[]) : [];
        if (bad.length === 0) throw e;
        ledger.done = ledger.done.filter((i) => !bad.includes(i));
        await this.saveLedger(ledger);
        const plan = planChunks(ledger.size, ledger.chunkSize).filter((c) => bad.includes(c.idx));
        let finished = ledger.done.length;
        for (const item of plan) {
          throwIfAborted(signal);
          const bytes = new Uint8Array(await blob.slice(item.start, item.end).arrayBuffer());
          await this.http.uploadChunk(ledger.fileId, item.idx, bytes, undefined, signal);
          ledger.done.push(item.idx);
          finished++;
          await this.saveLedger(ledger);
          onProgress?.({ phase: "chunk", done: finished, total: planChunks(ledger.size, ledger.chunkSize).length, fileId: ledger.fileId });
        }
      }
    }
  }

  // ---------------------------------------------------------------- 账本

  private ledgerKey(sha256: string, size: number, name: string): string {
    return `${LEDGER_PREFIX}${sha256}:${size}:${name}`;
  }

  private async loadLedger(sha256: string, size: number, name: string): Promise<UploadLedger | null> {
    const raw = (await this.kv.get(LEDGER_STORE, this.ledgerKey(sha256, size, name))) as UploadLedger | undefined;
    if (!raw) return null;
    if (this.now() - raw.createdAt > LEDGER_TTL_MS) {
      await this.dropLedger(sha256, size, name);
      return null;
    }
    return { ...raw, done: Array.isArray(raw.done) ? raw.done : [] };
  }

  private async saveLedger(ledger: UploadLedger): Promise<void> {
    await this.kv.put(LEDGER_STORE, this.ledgerKey(ledger.sha256, ledger.size, ledger.name), ledger);
  }

  private async dropLedger(sha256: string, size: number, name: string): Promise<void> {
    await this.kv.delete(LEDGER_STORE, this.ledgerKey(sha256, size, name));
  }
}

export function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}
