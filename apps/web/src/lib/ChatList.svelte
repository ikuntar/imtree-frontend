<script lang="ts">
  import { app } from "./state.svelte.ts";
  import { preview, shortTime } from "./format.ts";
  import { unreadOf } from "./demo.ts";
  import Mark from "./Mark.svelte";
  import type { UiConv, UiMessage } from "./demo.ts";

  let query = $state("");

  const connectionLabel = $derived(
    app.demo
      ? "离线演示"
      : app.connectionShown === "online"
        ? "在线"
        : app.connectionShown === "connecting"
          ? "连接中"
          : app.connectionShown === "relogin"
            ? "重连失败"
            : "离线",
  );

  /** 列表预览:没正文的附件显示占位;已撤回直接显示原 body(占位文案)。 */
  function previewOf(last: UiMessage | undefined): string {
    if (!last) return "";
    if (last.tombstone) return last.body;
    if (!last.body && last.attachments?.length) {
      const a = last.attachments[0];
      return a.kind === "image" || (a.mime ?? "").startsWith("image/")
        ? "[图片]"
        : `[文件] ${a.name ?? ""}`.trimEnd();
    }
    return preview(last.body);
  }

  /** 名称、最后一条正文、最后一条附件名,任意命中即可(不区分大小写)。 */
  function hit(conv: UiConv, q: string): boolean {
    if (conv.name.toLowerCase().includes(q)) return true;
    const last = conv.messages[conv.messages.length - 1];
    if (!last) return false;
    if (last.body.toLowerCase().includes(q)) return true;
    return (last.attachments ?? []).some((a) => (a.name ?? "").toLowerCase().includes(q));
  }

  const shown = $derived.by(() => {
    const q = query.trim().toLowerCase();
    return q ? app.convs.filter((c) => hit(c, q)) : app.convs;
  });
</script>

<div class="list-pane">
<div class="list-pane__head">
  <span class="list-pane__brand"><Mark size={18} /></span>
  <h2 class="list-pane__title">对话</h2>
  <span class="list-pane__count num">{app.convs.length}</span>
  <span
    class="status list-pane__status"
    class:status--offline={app.demo || app.connectionShown === "offline" || app.connectionShown === "connecting"}
    class:status--error={app.connectionShown === "relogin"}
  >
    <span class="status__dot"></span>
    {connectionLabel}
  </span>
  <button class="list-pane__new" type="button" onclick={() => (app.dialog = "new")}>新建</button>
</div>

<div class="list-pane__search">
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <circle cx="7" cy="7" r="4.25" stroke="currentColor" stroke-width="1.4" />
    <path d="M10.2 10.2 13 13" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
  </svg>
  <input type="search" bind:value={query} placeholder="搜索对话" aria-label="搜索对话" />
  {#if query}
    <button class="search__clear" type="button" aria-label="清空搜索" onclick={() => (query = "")}>×</button>
  {/if}
</div>

<div class="convs" role="listbox" aria-label="会话列表">
  {#each shown as conv (conv.id)}
    {@const unread = unreadOf(conv)}
    {@const last = conv.messages[conv.messages.length - 1]}
    <button
      type="button"
      class="conv"
      class:conv--unread={unread > 0}
      role="option"
      aria-selected={app.activeId === conv.id}
      onclick={() => app.select(conv.id)}
    >
      <span class="conv__name">
        {conv.name}{#if conv.kind === "grp"}<span class="list-pane__count num"> · {conv.members}</span>{/if}{#if conv.frozen}<span class="badge badge--warn">已冻结</span>{/if}
      </span>
      <span class="conv__time num">{last ? shortTime(last.ts) : ""}</span>
      <span class="conv__preview">
        {#if last}{last.mine ? "我:" : ""}{previewOf(last)}{/if}
      </span>
      <span class="conv__aside">
        {#if unread > 0}
          <span class="conv__unread num">{unread}</span>
        {:else if last?.state === "queued"}
          <span class="conv__dot" aria-label="有消息待发"></span>
        {/if}
      </span>
    </button>
  {:else}
    {#if app.convs.length === 0}
      <div class="empty">
        <h2>还没有对话</h2>
        <p>用对方的用户名建一个。消息发不出去时会先排队,联网后自动补发。</p>
        <button class="btn btn--sm" type="button" onclick={() => (app.dialog = "new")}>新建对话</button>
      </div>
    {:else}
      <div class="empty">
        <h2>没有匹配的对话</h2>
        <button class="btn btn--sm btn--quiet" type="button" onclick={() => (query = "")}>清空搜索</button>
      </div>
    {/if}
  {/each}
</div>
</div>
