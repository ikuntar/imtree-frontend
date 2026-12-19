/**
 * Android 原生保存桥。
 *
 * WebView 没有 DownloadListener,Blob URL + <a download> 在 Android 上不会落盘;
 * 由 Kotlin ShellBridge 提供 saveStart/saveChunk/saveFinish/saveAbort,分片写入
 * MediaStore(Downloads/imtree)或应用外部目录。返回 null 表示当前不是 Android
 * 壳(桌面/浏览器继续走原有的 showSaveFilePicker / a[download] 路径)。
 */
import { Sha256 } from "@imtree/core/browser";

export interface AndroidSaver {
  saveStart(name: string, mime: string): string;
  saveChunk(id: string, base64: string): boolean;
  saveFinish(id: string): string;
  saveAbort(id: string): void;
}

export function androidSaver(): AndroidSaver | null {
  const b = (globalThis as { __imtreeSave?: Partial<AndroidSaver> }).__imtreeSave;
  return b && typeof b.saveStart === "function" && typeof b.saveChunk === "function" && typeof b.saveFinish === "function"
    ? (b as AndroidSaver)
    : null;
}

const STREAM_CHUNK = 256 * 1024;

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function yieldTick(): Promise<void> {
  return new Promise((r) => setTimeout(r, 0));
}

/**
 * 流式消费 Response 并分片写入 Android 壳（避免整包 100MiB Blob OOM 与主线程卡顿）。
 * 若提供 expectedSha256，则在 saveFinish 前校验摘要，不匹配自动 abort 并抛错。
 */
export async function saveStreamAndroid(
  res: Response,
  name: string,
  opts: { mime?: string; expectedSha256?: string; onProgress?: (done: number, total: number) => void } = {},
): Promise<string | null> {
  const saver = androidSaver();
  if (!saver) return null;
  if (!res.body || typeof res.body.getReader !== "function") {
    const blob = await res.blob();
    return saveBlobAndroid(blob, name, opts.mime, opts.expectedSha256);
  }
  const total = Number(res.headers.get("content-length") ?? 0);
  const id = saver.saveStart(name || "file", opts.mime || "application/octet-stream");
  if (!id) throw new Error("Android 保存失败:无法创建目标文件");
  const hasher = opts.expectedSha256 ? new Sha256() : null;
  const reader = res.body.getReader();
  let done = 0;
  try {
    for (;;) {
      const { done: end, value } = await reader.read();
      if (end) break;
      if (!value || value.byteLength === 0) continue;
      if (hasher) hasher.update(value);
      for (let off = 0; off < value.byteLength; off += STREAM_CHUNK) {
        const slice = value.subarray(off, Math.min(off + STREAM_CHUNK, value.byteLength));
        if (!saver.saveChunk(id, toBase64(slice))) {
          throw new Error("Android 保存失败:写入分片失败");
        }
        await yieldTick();
      }
      done += value.byteLength;
      opts.onProgress?.(done, total);
    }
    if (hasher && opts.expectedSha256) {
      const actual = hasher.digestHex().toLowerCase();
      if (actual !== opts.expectedSha256.trim().toLowerCase()) {
        throw new Error("文件完整性校验失败（SHA-256 不匹配），已中止保存。");
      }
    }
    const saved = saver.saveFinish(id);
    if (!saved) throw new Error("Android 保存失败:完成落盘失败");
    return saved;
  } catch (e) {
    saver.saveAbort(id);
    throw e;
  }
}

/** 把 Blob 分片交给 Android 壳保存;非 Android 返回 null。失败抛错。 */
export async function saveBlobAndroid(
  blob: Blob,
  name: string,
  mime?: string,
  expectedSha256?: string,
): Promise<string | null> {
  const saver = androidSaver();
  if (!saver) return null;
  const id = saver.saveStart(name || "file", mime || "application/octet-stream");
  if (!id) throw new Error("Android 保存失败:无法创建目标文件");
  const hasher = expectedSha256 ? new Sha256() : null;
  try {
    for (let off = 0; off < blob.size; off += STREAM_CHUNK) {
      const buf = new Uint8Array(await blob.slice(off, off + STREAM_CHUNK).arrayBuffer());
      if (hasher) hasher.update(buf);
      if (!saver.saveChunk(id, toBase64(buf))) throw new Error("Android 保存失败:写入分片失败");
      await yieldTick();
    }
    if (hasher && expectedSha256) {
      const actual = hasher.digestHex().toLowerCase();
      if (actual !== expectedSha256.trim().toLowerCase()) {
        throw new Error("文件完整性校验失败（SHA-256 不匹配），已中止保存。");
      }
    }
    const saved = saver.saveFinish(id);
    if (!saved) throw new Error("Android 保存失败:完成落盘失败");
    return saved;
  } catch (e) {
    saver.saveAbort(id);
    throw e;
  }
}
