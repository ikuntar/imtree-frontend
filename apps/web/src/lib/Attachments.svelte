<script lang="ts">
  /**
   * Attachments.svelte:消息里的附件。
   *
   * - 图片:256 档缩略图带 Bearer fetch 成 Blob(带 LRU);有点击放大(1024 档)的浮层;
   *   发送方解出的 w/h 用来预留占位,历史加载时列表不跳。
   * - 文件:名称 + 扩展名 + 大小 + 下载。
   * - `thumb_status != ready` → 缩略图 404 → 显示首字占位(不显示破图);
   *   410 已删/已回收 → 「文件已删除」,不给下载按钮。
   */
  import { onDestroy } from "svelte";
  import { app } from "./state.svelte.ts";
  import { blobUrls } from "./blobs.ts";
  import { fileSize } from "./format.ts";

  export interface Att {
    file_id: string;
    kind?: string;
    name?: string;
    mime?: string;
    size?: number;
    sha256?: string;
    w?: number;
    h?: number;
  }

  let { items, onsave }: { items: Att[]; onsave: (id: string, name: string, sha256?: string) => void } = $props();

  let destroyed = false;
  onDestroy(() => (destroyed = true));
  const thumbs = $state<Record<string, string | null | undefined>>({});
  /** 大图预览:正在看的那张(1024 档,单独缓存,不进 256 的 LRU)。 */
  let preview = $state<Att | null>(null);
  let previewUrl = $state<string | null>(null);
  let previewEl: HTMLDialogElement | undefined = $state();

  // 缩略图可能是异步生成的(`thumb_status=generating` 时先回 404):失败后隔一会儿再试几次,
  // 否则刚发的图会一直停在占位,得刷新页面才出图。
  const THUMB_RETRY = [1200, 3000, 6000];

  $effect(() => {
    for (const a of items) {
      if (thumbs[a.file_id] === undefined) {
        thumbs[a.file_id] = null;
        if (isImage(a) && !app.deletedFiles[a.file_id]) void loadThumb(a.file_id);
      }
    }
  });

  async function loadThumb(fileId: string): Promise<void> {
    for (let attempt = 0; attempt <= THUMB_RETRY.length; attempt++) {
      if (destroyed || app.deletedFiles[fileId]) return;
      const url = await blobUrls.thumb(fileId, 256);
      if (url) {
        thumbs[fileId] = url;
        return;
      }
      const wait = THUMB_RETRY[attempt];
      if (wait === undefined) return;
      await new Promise((r) => setTimeout(r, wait));
      if (destroyed) return;
    }
  }

  $effect(() => {
    if (!preview) {
      previewUrl = null;
      return;
    }
    const id = preview.file_id;
    void blobUrls.thumb(id, 1024).then((u) => {
      if (!destroyed && preview?.file_id === id) previewUrl = u;
    });
  });

  function isImage(a: Att): boolean {
    return a.kind === "image" || Boolean(a.mime?.startsWith("image/"));
  }

  function deleted(a: Att): boolean {
    return Boolean(app.deletedFiles[a.file_id]);
  }

  function initial(a: Att): string {
    const n = a.name ?? "";
    const dot = n.lastIndexOf(".");
    const stem = dot > 0 ? n.slice(0, dot) : n;
    return (stem.trim()[0] ?? "文").toUpperCase();
  }

  function ext(a: Att): string {
    const n = a.name ?? "";
    const dot = n.lastIndexOf(".");
    return dot > 0 ? n.slice(dot + 1).toLowerCase() : "file";
  }

  /** 宽高比(有 w/h 才给,避免给"看起来有占位其实会跳"的假占位)。 */
  function ratio(a: Att): string | undefined {
    return a.w && a.h ? `${a.w} / ${a.h}` : undefined;
  }

  function open(a: Att): void {
    if (deleted(a) || !isImage(a)) return;
    preview = a;
    previewEl?.showModal();
  }

  function close(): void {
    previewEl?.close();
    preview = null;
  }
</script>

{#each items as a (a.file_id)}
  {#if isImage(a)}
    <figure class="att att--img">
      {#if deleted(a)}
        <div class="att__ph" aria-hidden="true">{initial(a)}</div>
      {:else if thumbs[a.file_id]}
        <button class="att__zoom" type="button" onclick={() => open(a)} aria-label={`查看大图:${a.name ?? "图片"}`}>
          <img src={thumbs[a.file_id]!} alt={a.name ?? "图片"} loading="lazy" style={ratio(a) ? `aspect-ratio:${ratio(a)}` : ""} />
        </button>
      {:else}
        <div class="att__ph" aria-hidden="true" style={ratio(a) ? `aspect-ratio:${ratio(a)}` : ""}>{initial(a)}</div>
      {/if}
      <figcaption>
        <span class="att__name">{a.name ?? "图片"}</span>
        <span class="att__size">{a.size ? fileSize(a.size) : ""}</span>
        {#if deleted(a)}
          <span class="att__gone">文件已删除</span>
        {:else}
          <button class="link" type="button" onclick={() => onsave(a.file_id, a.name ?? "file", a.sha256)}>下载</button>
        {/if}
      </figcaption>
    </figure>
  {:else}
    <div class="att att--file">
      <div class="att__ph att__ph--file" aria-hidden="true">{initial(a)}</div>
      <div class="att__meta">
        <span class="att__name">{a.name ?? "文件"}</span>
        <span class="att__size">{ext(a)} · {a.size ? fileSize(a.size) : "大小未知"}</span>
      </div>
      {#if deleted(a)}
        <span class="att__gone">文件已删除</span>
      {:else}
        <button class="link" type="button" onclick={() => onsave(a.file_id, a.name ?? "file", a.sha256)}>下载</button>
      {/if}
    </div>
  {/if}
{/each}

<dialog bind:this={previewEl} class="lightbox" onclose={() => (preview = null)} onclick={(e) => { if (e.target === previewEl) close(); }}>
  {#if preview}
    <div class="lightbox__body">
      {#if previewUrl}
        <img src={previewUrl} alt={preview.name ?? "图片"} />
      {:else}
        <div class="lightbox__wait">正在取大图…</div>
      {/if}
      <div class="lightbox__bar">
        <span
          title={preview.name}
          style="flex:1 1 0;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"
        >{preview.name}</span>
        <span class="att__size">{preview.size ? fileSize(preview.size) : ""}</span>
        <button class="btn btn--quiet btn--sm" type="button" onclick={() => onsave(preview!.file_id, preview!.name ?? "file", preview!.sha256)}>下载</button>
        <button class="btn btn--quiet btn--sm" type="button" onclick={close}>关闭</button>
      </div>
    </div>
  {/if}
</dialog>
