<script lang="ts">
  /**
   * FilesPane.svelte:云盘页(真链)。列表来自 `GET /files`,上传走 FileUploader
   * (流式哈希 + 分片 + 断点续传),下载走带 Bearer 的 Blob。
   * 演示模式没有后端 → 明确说明,不假装有文件。
   */
  import { app } from "./state.svelte.ts";
  import { fileSize } from "./format.ts";
  import { blobUrls } from "./blobs.ts";

  let input: HTMLInputElement | undefined = $state();
  let thumbs = $state<Record<string, string | null | undefined>>({});

  $effect(() => {
    if (!app.demo && app.screen === "files") void app.loadFiles();
  });

  $effect(() => {
    for (const f of app.cloud) {
      if (thumbs[f.id] === undefined) {
        thumbs[f.id] = null;
        if (f.mime.startsWith("image/")) void blobUrls.thumb(f.id, 256).then((u) => (thumbs[f.id] = u));
      }
    }
  });

  function pick(): void {
    input?.click();
  }

  async function onPick(e: Event): Promise<void> {
    const el = e.currentTarget as HTMLInputElement;
    const f = el.files?.[0];
    el.value = "";
    if (f) await app.uploadToCloud(f);
  }

  function pct(): number {
    const u = app.uploading;
    if (!u || u.total <= 0) return 0;
    return Math.min(100, Math.round((u.done / u.total) * 100));
  }
</script>

<div class="files">
  <div class="files__bar">
    <p class="files__hint">
      单文件上限 100MiB;大于这个尺寸请走共享目录(浏览器不承载流式转发)。
    </p>
    <button class="btn btn--sm" type="button" onclick={pick}>上传文件</button>
    <input
      bind:this={input}
      type="file"
      hidden
      onchange={onPick}
      aria-label="选择要上传到云盘的文件"
    />
  </div>

  {#if app.uploading}
    <div class="progress" role="status">
      <div class="progress__row">
        <span class="progress__name">{app.uploading.name}</span>
        <span class="progress__pct">
          {app.uploading.phase === "hash" ? "准备(算指纹)" : app.uploading.phase === "chunk" ? "上传分片" : "校验"}
          {pct()}%
        </span>
      </div>
      <div class="progress__bar"><i style={`width:${pct()}%`}></i></div>
    </div>
  {/if}

  {#if app.demo}
    <div class="empty">
      <h2>演示模式没有真实文件</h2>
      <p>用 <code>?server=dev</code> 连上本机后端,这里会列出你云盘里的文件。</p>
    </div>
  {:else if app.cloudLoading && app.cloud.length === 0}
    <div class="empty"><h2>正在取文件列表…</h2></div>
  {:else if app.cloud.length === 0}
    <div class="empty">
      <h2>云盘还是空的</h2>
      <p>点右上角"上传文件",或者直接在会话里发附件。</p>
    </div>
  {:else}
    <ul class="flist">
      {#each app.cloud as f (f.id)}
        <li class="frow">
          <div class="frow__ic" aria-hidden="true">
            {#if thumbs[f.id]}
              <img src={thumbs[f.id]!} alt="" loading="lazy" />
            {:else}
              {(f.name[0] ?? "文").toUpperCase()}
            {/if}
          </div>
          <div class="frow__meta">
            <span class="frow__name">{f.name}</span>
            <span class="frow__sub">
              {fileSize(f.size)}
              {#if f.status === "linked"}· 已在会话里{:else if f.status === "ready"}· 未使用{/if}
            </span>
          </div>
          <div class="frow__act">
            <button class="link" type="button" onclick={() => app.saveAttachment(f.id, f.name)}>下载</button>
            <button class="link link--danger" type="button" onclick={() => app.removeFile(f.id)}>删除</button>
          </div>
        </li>
      {/each}
    </ul>
  {/if}
</div>
