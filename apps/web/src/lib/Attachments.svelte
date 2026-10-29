<script lang="ts">
  /**
   * Attachments.svelte:消息里的附件。
   *
   * 图片走缩略图(`?size=256`,带 Bearer fetch 成 Blob);`thumb_status` 不是 ready 时
   * 缩略图 404 → 显示占位(首字 + 类型),不显示破图。文件给"下载",同样走 Blob。
   */
  import { blobUrls } from "./blobs.ts";
  import { fileSize } from "./format.ts";

  export interface Att {
    file_id: string;
    kind?: string;
    name?: string;
    mime?: string;
    size?: number;
    sha256?: string;
  }

  let { items, onsave }: { items: Att[]; onsave: (id: string, name: string) => void } = $props();

  const thumbs = $state<Record<string, string | null | undefined>>({});

  $effect(() => {
    for (const a of items) {
      if (thumbs[a.file_id] === undefined) {
        thumbs[a.file_id] = null;
        if (isImage(a)) void blobUrls.thumb(a.file_id, 256).then((u) => (thumbs[a.file_id] = u));
      }
    }
  });

  function isImage(a: Att): boolean {
    return a.kind === "image" || Boolean(a.mime?.startsWith("image/"));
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
</script>

{#each items as a (a.file_id)}
  {#if isImage(a)}
    <figure class="att att--img">
      {#if thumbs[a.file_id]}
        <img src={thumbs[a.file_id]!} alt={a.name ?? "图片"} loading="lazy" />
      {:else}
        <div class="att__ph" aria-hidden="true">{initial(a)}</div>
      {/if}
      <figcaption>
        <span class="att__name">{a.name ?? "图片"}</span>
        <span class="att__size">{a.size ? fileSize(a.size) : ""}</span>
        <button class="link" type="button" onclick={() => onsave(a.file_id, a.name ?? "file")}>下载</button>
      </figcaption>
    </figure>
  {:else}
    <div class="att att--file">
      <div class="att__ph att__ph--file" aria-hidden="true">{initial(a)}</div>
      <div class="att__meta">
        <span class="att__name">{a.name ?? "文件"}</span>
        <span class="att__size">{ext(a)} · {a.size ? fileSize(a.size) : "大小未知"}</span>
      </div>
      <button class="link" type="button" onclick={() => onsave(a.file_id, a.name ?? "file")}>下载</button>
    </div>
  {/if}
{/each}
