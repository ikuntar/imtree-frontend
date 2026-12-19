/**
 * stores/files.svelte.ts:云盘/附件领域 store(上传、下载、已删标记)。
 *
 * 从 state.svelte.ts 拆出;AppState 门面保持 app.cloud / app.uploading / app.attachFile() 等 API 不变。
 */
import { Sha256, sha256Blob } from "@imtree/core/browser";
import type { AppState } from "../state.svelte.ts";
import { friendlyFileError } from "./errors.ts";
import { imageMeta } from "./mappers.ts";
import { androidSaver, saveStreamAndroid } from "../android-save.ts";

export class FilesStore {
  private app: AppState;

  constructor(app: AppState) {
    this.app = app;
  }

  /** 云盘页当前页签(别处可直接跳转)。 */
  filesTab = $state<"cloud" | "shared">("cloud");
  /** 正在上传的文件(界面只显示一条进度,不做多任务排队)。 */
  uploading = $state<null | { name: string; phase: string; done: number; total: number }>(null);
  /** 云盘页的文件列表(真链才有;演示模式为空)。 */
  cloud = $state<Array<{
    id: string;
    name: string;
    size: number;
    mime: string;
    status: string;
    thumbStatus?: string;
    createdAt?: number;
  }>>([]);
  cloudLoading = $state(false);
  /** 已知被删的附件(file_id → true):消息里显示"文件已删除",不再给下载按钮。 */
  deletedFiles = $state<Record<string, true>>({});
  /** 大文件下载进度(流式写盘时才出现)。 */
  download = $state<null | { name: string; done: number; total: number }>(null);
  // ---------------------------------------------------------------- 云盘

  /** 发附件:上传 → 以附件消息发出。演示模式只提示,不假装成功。 */
  async attachFile(file: File): Promise<void> {
    const conv = this.app.active;
    if (!conv) return;
    if (!this.app.svc) {
      this.app.error = "演示模式下不能上传文件：请先退出离线演示并登录服务器。";
      return;
    }
    if (conv.frozen) {
      this.app.error = "这个群被冻结了,不能发文件。";
      return;
    }
    this.uploading = { name: file.name, phase: "hash", done: 0, total: file.size };
    try {
      const meta = await imageMeta(file);
      await this.app.svc.sendAttachment(
        conv.id,
        { name: file.name, size: file.size, mime: file.type, blob: file },
        {
          meta,
          onProgress: (p) => {
            this.uploading = { name: file.name, phase: p.phase, done: p.done, total: p.total };
          },
        },
      );
      this.uploading = null;
      await this.app.reloadActive();
      if (this.app.screen === "files") void this.loadFiles();
    } catch (e) {
      this.uploading = null;
      this.app.error = friendlyFileError(e);
    }
  }

  async loadFiles(): Promise<void> {
    if (!this.app.svc) {
      this.cloud = [];
      return;
    }
    this.cloudLoading = true;
    try {
      const rows = await this.app.svc.listFiles({ limit: 100 });
      this.cloud = rows
        .filter((r) => String((r as Record<string, unknown>).status ?? "") !== "deleted")
        .map((r) => ({
        id: String((r as Record<string, unknown>).file_id ?? (r as Record<string, unknown>).id ?? ""),
        name: String((r as Record<string, unknown>).name ?? "未命名"),
        size: Number((r as Record<string, unknown>).size ?? 0),
        mime: String((r as Record<string, unknown>).mime ?? ""),
        status: String((r as Record<string, unknown>).status ?? ""),
        thumbStatus:
          (r as Record<string, unknown>).thumb_status === undefined
            ? undefined
            : String((r as Record<string, unknown>).thumb_status),
        createdAt: Number((r as Record<string, unknown>).created_at ?? 0) || undefined,
      }));
    } catch (e) {
      this.app.error = friendlyFileError(e);
    } finally {
      this.cloudLoading = false;
    }
  }

  /** 只上传(不进会话):云盘页的"上传到云盘"。 */
  async uploadToCloud(file: File): Promise<void> {
    if (!this.app.svc) {
      this.app.error = "演示模式下不能上传文件：请先退出离线演示并登录服务器。";
      return;
    }
    this.uploading = { name: file.name, phase: "hash", done: 0, total: file.size };
    try {
      await this.app.svc.uploadFile(
        { name: file.name, size: file.size, mime: file.type, blob: file },
        (p) => (this.uploading = { name: file.name, phase: p.phase, done: p.done, total: p.total }),
      );
      this.uploading = null;
      await this.loadFiles();
    } catch (e) {
      this.uploading = null;
      this.app.error = friendlyFileError(e);
    }
  }

  async removeFile(fileId: string): Promise<void> {
    if (!this.app.svc) return;
    try {
      await this.app.svc.deleteFile(fileId);
      this.cloud = this.cloud.filter((f) => f.id !== fileId);
      // 会话里引用它的附件立刻显示"文件已删除"
      this.deletedFiles = { ...this.deletedFiles, [fileId]: true };
    } catch (e) {
      this.app.error = friendlyFileError(e);
    }
  }

  /**
   * 下载:带 Bearer。
   * - 支持 File System Access 且文件 >50MiB → 让用户选位置,边读边写(不整包进内存);
   * - 否则整包 Blob 交给浏览器(单文件上限 100MiB,内存扛得住)。
   * - 410(已删/已回收)→ 记下来,消息里改成"文件已删除",不再给下载。
   */
  async saveAttachment(fileId: string, name: string, expectedSha256?: string): Promise<void> {
    if (!this.app.svc) {
      this.app.error = "演示模式下没有真实文件。";
      return;
    }
    try {
      const res = await this.app.svc.openFileStream(fileId);
      const total = Number(res.headers.get("content-length") ?? 0);
      // Android 壳: 直接流式消费 Response，绝不整包缓冲 100MiB Blob
      if (androidSaver()) {
        this.download = { name: name || "file", done: 0, total };
        const saved = await saveStreamAndroid(res, name || "file", {
          expectedSha256,
          onProgress: (done, t) => {
            this.download = { name: name || "file", done, total: t || total };
          },
        });
        this.download = null;
        if (saved !== null) {
          this.app.notice = `已保存到 ${saved}`;
          return;
        }
      }
      const picker = (globalThis as { showSaveFilePicker?: (o: unknown) => Promise<FileSystemFileHandle> })
        .showSaveFilePicker;
      if (picker && total > 50 * 1024 * 1024 && res.body) {
        const handle = await picker({ suggestedName: name || "file" });
        const writable = await handle.createWritable();
        const reader = res.body.getReader();
        const hasher = expectedSha256 ? new Sha256() : null;
        let done = 0;
        this.download = { name: name || "file", done: 0, total };
        try {
          for (;;) {
            const { done: end, value } = await reader.read();
            if (end) break;
            if (value) {
              if (hasher) hasher.update(value);
              await writable.write(value);
              done += value.byteLength;
              this.download = { name: name || "file", done, total };
            }
          }
          if (hasher && expectedSha256 && hasher.digestHex().toLowerCase() !== expectedSha256.trim().toLowerCase()) {
            await writable.abort();
            throw new Error("文件完整性校验失败（SHA-256 不匹配），已中止保存。");
          }
          await writable.close();
        } catch (err) {
          try {
            await writable.abort();
          } catch {
            /* ignore */
          }
          throw err;
        }
        this.download = null;
        return;
      }
      const blob = await res.blob();
      if (expectedSha256) {
        const actual = await sha256Blob(blob);
        if (actual.toLowerCase() !== expectedSha256.trim().toLowerCase()) {
          throw new Error("文件完整性校验失败（SHA-256 不匹配），已中止下载。");
        }
      }
      const safeBlob = new Blob([blob], { type: "application/octet-stream" });
      const url = URL.createObjectURL(safeBlob);
      const a = document.createElement("a");
      a.href = url;
      a.download = name || "file";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch (e) {
      this.download = null;
      if (/ERR_FILE_DELETED|ERR_FILE_RECYCLED/.test(e instanceof Error ? e.message : String(e))) {
        this.deletedFiles = { ...this.deletedFiles, [fileId]: true };
      }
      this.app.error = friendlyFileError(e);
    }
  }

}
