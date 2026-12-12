/**
 * Android 原生保存桥。
 *
 * WebView 没有 DownloadListener,Blob URL + <a download> 在 Android 上不会落盘;
 * 由 Kotlin ShellBridge 提供 saveStart/saveChunk/saveFinish/saveAbort,分片写入
 * MediaStore(Downloads/imtree)或应用外部目录。返回 null 表示当前不是 Android
 * 壳(桌面/浏览器继续走原有的 showSaveFilePicker / a[download] 路径)。
 */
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

const CHUNK = 512 * 1024;

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

/** 把 Blob 分片交给 Android 壳保存;非 Android 返回 null。失败抛错。 */
export async function saveBlobAndroid(blob: Blob, name: string, mime?: string): Promise<string | null> {
  const saver = androidSaver();
  if (!saver) return null;
  const id = saver.saveStart(name || "file", mime || blob.type || "application/octet-stream");
  if (!id) throw new Error("Android 保存失败:无法创建目标文件");
  try {
    for (let off = 0; off < blob.size; off += CHUNK) {
      const buf = new Uint8Array(await blob.slice(off, off + CHUNK).arrayBuffer());
      if (!saver.saveChunk(id, toBase64(buf))) throw new Error("Android 保存失败:写入分片失败");
    }
    return saver.saveFinish(id);
  } catch (e) {
    saver.saveAbort(id);
    throw e;
  }
}
