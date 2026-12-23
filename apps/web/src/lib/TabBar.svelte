<script lang="ts">
  import { app } from "./state.svelte.ts";
  import type { Screen } from "./state.svelte.ts";

  const items: Array<{ id: Screen; label: string }> = $derived([
    { id: "chats", label: "对话" },
    { id: "files", label: "文件" },
    { id: "services", label: "服务" },
    ...(app.isAdmin ? [{ id: "admin" as const, label: "管理" }] : []),
    { id: "me", label: "我的" },
  ]);
</script>

<nav class="tabbar" aria-label="主导航">
  {#each items as item (item.id)}
    <button
      type="button"
      aria-current={app.screen === item.id ? "page" : undefined}
      onclick={() => (app.screen = item.id)}
    >
      <span class="tabbar__ic" aria-hidden="true">
        {#if item.id === "chats"}
          <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
            <path d="M3.5 6.5A2 2 0 0 1 5.5 4.5h9a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2H8l-3.4 2.6A.5.5 0 0 1 3.5 15.7z" stroke="currentColor" stroke-width="1.4" />
          </svg>
        {:else if item.id === "files"}
          <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
            <path d="M3.5 6.2c0-.9.7-1.6 1.6-1.6h3l1.4 1.6h4.8c.9 0 1.6.7 1.6 1.6v6.4c0 .9-.7 1.6-1.6 1.6H5.1c-.9 0-1.6-.7-1.6-1.6z" stroke="currentColor" stroke-width="1.4" />
          </svg>
        {:else if item.id === "services"}
          <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
            <rect x="3.6" y="3.6" width="5.2" height="5.2" rx="1" stroke="currentColor" stroke-width="1.4" />
            <rect x="11.2" y="3.6" width="5.2" height="5.2" rx="1" stroke="currentColor" stroke-width="1.4" />
            <rect x="3.6" y="11.2" width="5.2" height="5.2" rx="1" stroke="currentColor" stroke-width="1.4" />
            <rect x="11.2" y="11.2" width="5.2" height="5.2" rx="1" stroke="currentColor" stroke-width="1.4" />
          </svg>
        {:else if item.id === "admin"}
          <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
            <path d="M10 3.2 15.5 5v4.6c0 3.3-2.2 5.6-5.5 7.2-3.3-1.6-5.5-3.9-5.5-7.2V5z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" />
          </svg>
        {:else}
          <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
            <circle cx="10" cy="7.2" r="2.9" stroke="currentColor" stroke-width="1.4" />
            <path d="M4.4 16c.6-3 2.8-4.6 5.6-4.6s5 1.6 5.6 4.6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
          </svg>
        {/if}
        {#if item.id === "chats" && app.unreadTotal > 0}<span class="tabbar__dot"></span>{/if}
      </span>
      <span>{item.label}</span>
    </button>
  {/each}
</nav>
