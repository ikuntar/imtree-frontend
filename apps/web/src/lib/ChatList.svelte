<script lang="ts">
  import { app } from "./state.svelte.ts";
  import { preview, shortTime } from "./format.ts";
  import { unreadOf } from "./demo.ts";
</script>

<div class="list-pane">
<div class="list-pane__head">
  <h2 class="list-pane__title">对话</h2>
  <span class="list-pane__count num">{app.convs.length}</span>
  <button class="list-pane__new" type="button" onclick={() => (app.error = "新建对话:按用户名找人(M2 接入)")}>
    新建
  </button>
</div>

<div class="list-pane__search">
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <circle cx="7" cy="7" r="4.25" stroke="currentColor" stroke-width="1.4" />
    <path d="M10.2 10.2 13 13" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
  </svg>
  <input type="search" placeholder="搜索对话" aria-label="搜索对话" />
</div>

<div class="convs" role="listbox" aria-label="会话列表">
  {#each app.convs as conv (conv.id)}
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
        {conv.name}{#if conv.kind === "grp"}<span class="list-pane__count num"> · {conv.members}</span>{/if}
      </span>
      <span class="conv__time num">{last ? shortTime(last.ts) : ""}</span>
      <span class="conv__preview">
        {#if last}{last.mine ? "我:" : ""}{preview(last.body)}{/if}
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
    <div class="empty">
      <h2>还没有对话</h2>
      <p>用对方的用户名建一个。消息发不出去时会先排队,联网后自动补发。</p>
    </div>
  {/each}
</div>
</div>
