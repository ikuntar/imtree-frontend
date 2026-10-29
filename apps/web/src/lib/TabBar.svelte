<script lang="ts">
  import { app } from "./state.svelte.ts";
  import type { Screen } from "./state.svelte.ts";

  const items: Array<{ id: Screen; label: string }> = [
    { id: "chats", label: "对话" },
    { id: "files", label: "文件" },
    { id: "services", label: "服务" },
    { id: "me", label: "我的" },
  ];
</script>

<nav class="tabbar" aria-label="主导航">
  {#if app.isAdmin}
    <button type="button" aria-current={app.screen === "admin" ? "page" : undefined} onclick={() => (app.screen = "admin")}>管理</button>
  {/if}
  {#each items as item (item.id)}
    <button
      type="button"
      aria-current={app.screen === item.id ? "page" : undefined}
      onclick={() => {
        app.screen = item.id;
        if (item.id !== "chats") app.activeId = app.activeId;
      }}
    >
      {item.label}{#if item.id === "chats" && app.unreadTotal > 0}<span class="conv__dot"></span>{/if}
    </button>
  {/each}
</nav>
