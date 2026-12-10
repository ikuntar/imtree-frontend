<script lang="ts">
  /**
   * ConvFiles.svelte:会话文件抽屉(DESIGN §10.6)。
   *
   * 解决"群里发了很多文件看不过来":按**当前会话**聚合附件(来自本地消息的 head.attachments),
   * 支持 全部/图片/文件 过滤 + 按名字搜索,按时间倒序;数量在按钮上直接可见。
   *
   * 边界:数据来自本地消息库(已拉到的历史),不是服务端全量索引;超大群/未拉全的历史需要后端
   * 提供"按会话列附件"的接口(已记进 BACKEND-REQUESTS)。
   */
  import { app } from "./state.svelte.ts";
  import { blobUrls } from "./blobs.ts";
  import { clockTime, fileSize, shortTime } from "./format.ts";

  let { open, onclose }: { open: boolean; onclose: () => void } = $props();

  type Att = {
    file_id: string;
    kind?: string;
    name?: string;
    mime?: string;
    size?: number;
    w?: number;
    h?: number;
  };

  let filter = $state<"all" | "image" | "file">("all");
  let q = $state("");
  const thumbs = $state<Record<string, string | null | undefined>>({});

  /** 当前会话的全部附件(按时间倒序,同 file_id 只留最新一条)。 */
  const items = $derived.by(() => {
    const conv = app.active;
    if (!conv) return [];
    const seen = new Set<string>();
    const out: Array<{ att: Att; ts: number; senderId: string }> = [];
    for (const m of [...conv.messages].reverse()) {
      if (m.tombstone) continue;
      for (const a of m.attachments ?? []) {
        if (seen.has(a.file_id)) continue;
        seen.add(a.file_id);
        out.push({ att: a as Att, ts: m.ts, senderId: m.senderId });
      }
    }
    return out;
  });

  const shown = $derived.by(() => {
    const key = q.trim().toLowerCase();
    return items.filter((r) => {
      const a = r.att;
      const img = a.kind === "image" || Boolean(a.mime?.startsWith("image/"));
      if (filter === "image" && !img) return false;
      if (filter === "file" && img) return false;
      if (key && !(a.name ?? "").toLowerCase().includes(key)) return false;
      return true;
    });
  });

  $effect(() => {
    if (!open) return;
    for (const r of shown) {
      const id = r.att.file_id;
      const img = r.att.kind === "image" || Boolean(r.att.mime?.startsWith("image/"));
      if (img && !app.deletedFiles[id] && thumbs[id] === undefined) {
        thumbs[id] = null;
        void blobUrls.thumb(id, 256).then((u) => (thumbs[id] = u));
      }
    }
  });

  /** 谁发的:与消息行一致,走 app.displayName(自己显示"我")。 */
  function who(senderId: string): string {
    return app.displayName(senderId);
  }

  /** 时间:今天的只给时分,更早的给日期(不再重复打印两个时间)。 */
  function when(ts: number): string {
    return new Date(ts).toDateString() === new Date().toDateString() ? clockTime(ts) : shortTime(ts);
  }

  function ext(name: string): string {
    const i = name.lastIndexOf(".");
    return i > 0 ? name.slice(i + 1, i + 5).toUpperCase() : "FILE";
  }

  function isImg(a: Att): boolean {
    return a.kind === "image" || Boolean(a.mime?.startsWith("image/"));
  }
</script>

{#if open && app.active}
  <aside class="cfiles" aria-label="会话文件">
    <div class="cfiles__head">
      <strong>文件 · {items.length}</strong>
      <button class="dlg__x" type="button" aria-label="关闭" onclick={onclose}>×</button>
    </div>
    <div class="cfiles__bar">
      <div class="seg">
        {#each [["all", "全部"], ["image", "图片"], ["file", "文件"]] as [id, label] (id)}
          <button class="seg__i" class:seg__i--on={filter === id} type="button" onclick={() => (filter = id as typeof filter)}>{label}</button>
        {/each}
      </div>
      <input class="input" bind:value={q} placeholder="搜文件名" aria-label="搜索文件名" />
    </div>

    {#if items.length === 0}
      <p class="acct__hint" style="padding:0 12px">这个会话还没有文件。发一个附件就会出现在这里。</p>
    {:else if shown.length === 0}
      <p class="acct__hint" style="padding:0 12px">没有匹配的文件。</p>
    {:else}
      <ul class="cfiles__list">
        {#each shown as r (r.att.file_id)}
          <li class="cfiles__row">
            {#if isImg(r.att) && thumbs[r.att.file_id]}
              <img class="cfiles__ic" src={thumbs[r.att.file_id]!} alt="" loading="lazy" />
            {:else}
              <span class="cfiles__ic cfiles__ic--ph">{ext(r.att.name ?? "")}</span>
            {/if}
            <div class="cfiles__meta">
              <span class="cfiles__name" title={r.att.name}>{r.att.name ?? "文件"}</span>
              <span class="frow__sub">
                {who(r.senderId)} · {when(r.ts)} · {r.att.size ? fileSize(r.att.size) : ""}
              </span>
            </div>
            {#if app.deletedFiles[r.att.file_id]}
              <span class="att__gone">文件已删除</span>
            {:else}
              <button class="link" type="button" onclick={() => app.saveAttachment(r.att.file_id, r.att.name ?? "file")}>下载</button>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
    <p class="acct__hint" style="padding:8px 12px">
      只统计本机已同步的历史;更早的文件可在「云盘」页按文件名搜索。
    </p>
  </aside>
{/if}
