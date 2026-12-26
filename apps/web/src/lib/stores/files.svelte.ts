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

export type CloudFileItem = {
  id: string;
  name: string;
  size: number;
  mime: string;
  status: string;
  pinned?: boolean;
  thumbStatus?: string;
  createdAt?: number;
};

export class FilesStore {
  private app: AppState;

  constructor(app: AppState) {
    this.app = app;
  }

  /** 云盘页当前页签(别处可直接跳转)。 */
  filesTab = $state<"cloud" | "shared">("cloud");
  /** 正在上传的文件(界面只显示一条进度,支持取消)。 */
  uploading = $state<null | { name: string; phase: string; done: number; total: number }>(null);
  private uploadAbort: AbortController | null = null;
  /** 云盘页的文件列表(真链才有;演示模式为空)。 */
  cloud = $state<CloudFileItem[]>([]);
  cloudLoading = $state(false);
  cloudCursor = $state("");
  cloudHasMore = $state(false);
  /** 已知被删的附件(file_id → true):消息里显示"文件已删除",不再给下载按钮。 */
  deletedFiles = $state<Record<string, true>>({});
  /** 大文件下载进度(流式写盘时才出现)。 */
  download = $state<null | { name: string; done: number; total: number }>(null);
  // ---------------------------------------------------------------- 云盘

  cancelUpload(): void {
    if (!this.uploadAbort) return;
    this.uploadAbort.abort();
    this.uploadAbort = null;
    this.uploading = null;
    this.app.notice = "已取消上传（已传分片已保留，重选同文件可续传）。";
  }

  /** 发附件(单文件):委托给 attachFiles。 */
  async attachFile(file: File, head?: Record<string, unknown>): Promise<void> {
    await this.attachFiles([file], head);
  }

  /** 发多个附件(最多 8 个):上传 → 合并为一条消息发出，支持取消并保留续传账本。 */
  async attachFiles(files: File[], head?: Record<string, unknown>): Promise<void> {
    const conv = this.app.active;
    if (!conv || files.length === 0) return;
    if (!this.app.svc) {
      this.app.error = "演示模式下不能上传文件：请先退出离线演示并登录服务器。";
      return;
    }
    if (conv.frozen) {
      this.app.error = "这个群被冻结了,不能发文件。";
      return;
    }
    const batch = files.slice(0, 8);
    if (files.length > 8) {
      this.app.notice = "单条消息最多发送 8 个附件，已自动选取前 8 个。";
    }
    this.uploadAbort?.abort();
    const ac = new AbortController();
    this.uploadAbort = ac;
    this.uploading = { name: batch.length === 1 ? batch[0].name : `${batch[0].name} 等 ${batch.length} 个文件`, phase: "hash", done: 0, total: batch[0].size };
    try {
      if (batch.length === 1) {
        const file = batch[0];
        const meta = await imageMeta(file);
        await this.app.svc.sendAttachment(
          conv.id,
          { name: file.name, size: file.size, mime: file.type, blob: file },
          {
            meta,
            head,
            signal: ac.signal,
            onProgress: (p) => {
              this.uploading = { name: file.name, phase: p.phase, done: p.done, total: p.total };
            },
          },
        );
      } else {
        const sources = await Promise.all(
          batch.map(async (f) => ({
            src: { name: f.name, size: f.size, mime: f.type, blob: f },
            meta: await imageMeta(f),
          })),
        );
        await this.app.svc.sendAttachments(conv.id, sources, {
          head,
          signal: ac.signal,
          onProgress: (idx, totalFiles, p) => {
            this.uploading = {
              name: `[${idx + 1}/${totalFiles}] ${batch[idx].name}`,
              phase: p.phase,
              done: p.done,
              total: p.total,
            };
          },
        });
      }
      this.uploading = null;
      this.uploadAbort = null;
      await this.app.reloadActive();
      if (this.app.screen === "files") void this.loadFiles();
    } catch (e) {
      const aborted = ac.signal.aborted || (e instanceof Error && e.name === "AbortError");
      this.uploading = null;
      if (this.uploadAbort === ac) this.uploadAbort = null;
      if (!aborted) this.app.error = friendlyFileError(e);
    }
  }

  async loadFiles(reset = true): Promise<void> {
    if (!this.app.svc) {
      this.cloud = [];
      this.cloudCursor = "";
      this.cloudHasMore = false;
      return;
    }
    this.cloudLoading = true;
    try {
      const cursor = reset ? undefined : (this.cloudCursor || undefined);
      const { files: rows, nextCursor } = await this.app.svc.listFilesPage({ limit: 50, cursor });
      const mapped: CloudFileItem[] = rows
        .filter((r) => String((r as Record<string, unknown>).status ?? "") !== "deleted")
        .map((r) => {
          const rec = r as Record<string, unknown>;
          return {
            id: String(rec.file_id ?? rec.id ?? ""),
            name: String(rec.name ?? "未命名"),
            size: Number(rec.size ?? 0),
            mime: String(rec.mime ?? ""),
            status: String(rec.status ?? ""),
            pinned: Boolean(rec.pinned),
            thumbStatus: rec.thumb_status === undefined ? undefined : String(rec.thumb_status),
            createdAt: Number(rec.created_at ?? 0) || undefined,
          };
        });
      if (reset) {
        this.cloud = mapped;
      } else {
        const seen = new Set(this.cloud.map((x) => x.id));
        this.cloud = [...this.cloud, ...mapped.filter((x) => !seen.has(x.id))];
      }
      this.cloudCursor = nextCursor;
      this.cloudHasMore = Boolean(nextCursor);
      if (reset) void this.app.session.refreshStorage();
    } catch (e) {
      this.app.error = friendlyFileError(e);
    } finally {
      this.cloudLoading = false;
    }
  }

  async loadMoreFiles(): Promise<void> {
    if (!this.cloudHasMore || this.cloudLoading) return;
    await this.loadFiles(false);
  }

  /** 只上传(不进会话):云盘页的"上传到云盘"（常驻 pinned=true）。 */
  async uploadToCloud(file: File): Promise<void> {
    if (!this.app.svc) {
      this.app.error = "演示模式下不能上传文件：请先退出离线演示并登录服务器。";
      return;
    }
    if (this.app.storage && this.app.storage.quotaBytes === 0) {
      this.app.error = "管理员已将你的云盘配额设为 0（禁止上传）。";
      return;
    }
    this.uploadAbort?.abort();
    const ac = new AbortController();
    this.uploadAbort = ac;
    this.uploading = { name: file.name, phase: "hash", done: 0, total: file.size };
    try {
      await this.app.svc.uploadFile(
        { name: file.name, size: file.size, mime: file.type, blob: file, expectMessage: false, pinned: true },
        (p) => (this.uploading = { name: file.name, phase: p.phase, done: p.done, total: p.total }),
        { signal: ac.signal },
      );
      this.uploading = null;
      this.uploadAbort = null;
      await this.loadFiles(true);
    } catch (e) {
      const aborted = ac.signal.aborted || (e instanceof Error && e.name === "AbortError");
      this.uploading = null;
      if (this.uploadAbort === ac) this.uploadAbort = null;
      if (!aborted) this.app.error = friendlyFileError(e);
    }
  }

  async pinCloudFile(fileId: string, pinned = true): Promise<void> {
    if (!this.app.svc) return;
    try {
      await this.app.svc.pinFile(fileId, pinned);
      this.cloud = this.cloud.map((f) => (f.id === fileId ? { ...f, pinned } : f));
      this.app.notice = pinned ? "已保留到云盘，不会被自动清理。" : "已取消常驻。";
    } catch (e) {
      this.app.error = friendlyFileError(e);
    }
  }

  async sendCloudFile(convId: string, file: CloudFileItem): Promise<boolean> {
    if (!this.app.svc) return false;
    try {
      await this.app.svc.sendCloudFileToConv(convId, file);
      const conv = this.app.convs.find((c) => c.id === convId);
      this.app.notice = `已发送「${file.name}」到${conv ? `「${conv.name}」` : "会话"}。`;
      await this.loadFiles(true);
      if (this.app.activeId === convId) void this.app.reloadActive();
      return true;
    } catch (e) {
      this.app.error = friendlyFileError(e);
      return false;
    }
  }

  async removeFile(fileId: string): Promise<void> {
    if (!this.app.svc) return;
    try {
      await this.app.svc.deleteFile(fileId);
      this.cloud = this.cloud.filter((f) => f.id !== fileId);
      // 会话里引用它的附件立刻显示"文件已删除"
      this.deletedFiles = { ...this.deletedFiles, [fileId]: true };
      void this.app.session.refreshStorage();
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
