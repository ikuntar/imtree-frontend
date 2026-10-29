/**
 * blobs.ts:带 Bearer 的二进制内容 → 可显示的 object URL(LRU)。
 *
 * 为什么必须这样:`<img src="/files/...">` 和 `<a href>` 带不了 Authorization 头,
 * 服务端只认 Bearer(DESIGN §3-4),所以一律 fetch 成 Blob 再挂 URL。
 * 缓存上限防内存爆掉:缩略图一屏几十张、切会话就换一批。
 */

export interface AttachmentRef {
  file_id: string;
  kind?: string;
  name?: string;
  mime?: string;
  size?: number;
  sha256?: string;
}

type Loader = (fileId: string, size: 256 | 1024) => Promise<Blob | null>;

const MAX_URLS = 40;

class BlobUrls {
  private urls = new Map<string, string>();
  private inflight = new Map<string, Promise<string | null>>();
  private loader: Loader | null = null;

  /** 装一次即可(AppState 在登录后调用)。 */
  use(loader: Loader): void {
    this.loader = loader;
  }

  /** 缩略图 URL;拿不到(thumb_status != ready)返回 null → 界面出占位。 */
  thumb(fileId: string, size: 256 | 1024 = 256): Promise<string | null> {
    const key = `t${size}:${fileId}`;
    const hit = this.urls.get(key);
    if (hit) {
      this.touch(key, hit);
      return Promise.resolve(hit);
    }
    return this.load(key, () => this.loader?.(fileId, size) ?? Promise.resolve(null));
  }

  private load(key: string, fn: () => Promise<Blob | null>): Promise<string | null> {
    const running = this.inflight.get(key);
    if (running) return running;
    const p = fn()
      .then((blob) => {
        if (!blob) return null;
        const url = URL.createObjectURL(blob);
        this.urls.set(key, url);
        this.evict();
        return url;
      })
      .catch(() => null)
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  private touch(key: string, url: string): void {
    this.urls.delete(key);
    this.urls.set(key, url);
  }

  private evict(): void {
    while (this.urls.size > MAX_URLS) {
      const first = this.urls.keys().next().value as string | undefined;
      if (first === undefined) return;
      const url = this.urls.get(first);
      this.urls.delete(first);
      if (url) URL.revokeObjectURL(url);
    }
  }

  /** 登出/切账号时全清。 */
  clear(): void {
    for (const url of this.urls.values()) URL.revokeObjectURL(url);
    this.urls.clear();
  }
}

export const blobUrls = new BlobUrls();
