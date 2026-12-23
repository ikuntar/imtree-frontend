<script lang="ts">
  import { app } from "./state.svelte.ts";
  import Mark from "./Mark.svelte";
</script>

<nav class="rail" aria-label="主导航">
  <span class="rail__mark"><Mark size={24} /></span>
  <button
    class="rail__item"
    type="button"
    aria-label="对话"
    aria-current={app.screen === "chats" ? "page" : undefined}
    title={app.unreadTotal > 0 ? `对话(${app.unreadTotal} 条未读)` : "对话"}
    onclick={() => (app.screen = "chats")}
  >
    <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <path d="M3.5 6.5A2 2 0 0 1 5.5 4.5h9a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2H8l-3.4 2.6A.5.5 0 0 1 3.5 15.7z" stroke="currentColor" stroke-width="1.4" />
    </svg>
    {#if app.unreadTotal > 0}<span class="rail__dot" aria-hidden="true"></span>{/if}
  </button>
  <button
    class="rail__item"
    type="button"
    aria-label="文件"
    aria-current={app.screen === "files" ? "page" : undefined}
    title="文件"
    onclick={() => (app.screen = "files")}
  >
    <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <path d="M3.5 6.2c0-.9.7-1.6 1.6-1.6h3l1.4 1.6h4.8c.9 0 1.6.7 1.6 1.6v6.4c0 .9-.7 1.6-1.6 1.6H5.1c-.9 0-1.6-.7-1.6-1.6z" stroke="currentColor" stroke-width="1.4" />
    </svg>
  </button>
  <button
    class="rail__item"
    type="button"
    aria-label="服务"
    aria-current={app.screen === "services" ? "page" : undefined}
    title="服务"
    onclick={() => (app.screen = "services")}
  >
    <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <rect x="3.6" y="3.6" width="5.2" height="5.2" rx="1" stroke="currentColor" stroke-width="1.4" />
      <rect x="11.2" y="3.6" width="5.2" height="5.2" rx="1" stroke="currentColor" stroke-width="1.4" />
      <rect x="3.6" y="11.2" width="5.2" height="5.2" rx="1" stroke="currentColor" stroke-width="1.4" />
      <rect x="11.2" y="11.2" width="5.2" height="5.2" rx="1" stroke="currentColor" stroke-width="1.4" />
    </svg>
  </button>
  <span class="rail__spacer"></span>
  {#if app.isAdmin}
    <button
      class="rail__item"
      type="button"
      aria-label="管理"
      aria-current={app.screen === "admin" ? "page" : undefined}
      title="管理"
      onclick={() => (app.screen = "admin")}
    >
      <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
        <path d="M10 3.2 15.5 5v4.6c0 3.3-2.2 5.6-5.5 7.2-3.3-1.6-5.5-3.9-5.5-7.2V5z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" />
      </svg>
    </button>
  {/if}
  <button
    class="rail__item"
    type="button"
    aria-label="我的"
    aria-current={app.screen === "me" ? "page" : undefined}
    title="我的"
    onclick={() => (app.screen = "me")}
  >
    <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <circle cx="10" cy="7.2" r="2.9" stroke="currentColor" stroke-width="1.4" />
      <path d="M4.4 16c.6-3 2.8-4.6 5.6-4.6s5 1.6 5.6 4.6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
    </svg>
  </button>
</nav>
