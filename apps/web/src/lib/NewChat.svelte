<script lang="ts">
  /** 新建:单聊(搜索某人)或群(名字 + 多选成员)。 */
  import { onDestroy, onMount } from "svelte";
  import Dialog from "./Dialog.svelte";
  import { app } from "./state.svelte.ts";

  let mode = $state<"p2p" | "grp">("p2p");
  let q = $state("");
  let groupName = $state("");
  let picked = $state<string[]>([]);

  let timer: ReturnType<typeof setTimeout> | null = null;

  onMount(() => {
    app.searchResults = [];
    app.error = null;
  });

  onDestroy(() => {
    if (timer) clearTimeout(timer);
  });

  function oninput(): void {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void app.search(q), 220);
  }

  const people = $derived(app.searchResults.filter((u) => u.userId !== app.meId));

  function toggle(id: string): void {
    picked = picked.includes(id) ? picked.filter((x) => x !== id) : [...picked, id];
  }
</script>

<Dialog title="新建对话" onclose={() => (app.dialog = null)}>
  {#if app.error}
    <p class="hint" style="color:var(--negative)">{app.error}</p>
  {/if}
  <div class="seg" role="tablist" aria-label="类型">
    <button type="button" role="tab" aria-selected={mode === "p2p"} class:on={mode === "p2p"} onclick={() => (mode = "p2p")}>单聊</button>
    <button type="button" role="tab" aria-selected={mode === "grp"} class:on={mode === "grp"} onclick={() => (mode = "grp")}>群</button>
  </div>

  {#if mode === "grp"}
    <label class="field">
      <span>群名</span>
      <input bind:value={groupName} placeholder="例如 机房值班" />
    </label>
  {/if}

  <label class="field">
    <span>{mode === "p2p" ? "找谁" : "加谁(可多选)"}</span>
    <input bind:value={q} oninput={oninput} placeholder="输入用户名" autocomplete="off" />
  </label>

  {#if app.searching}
    <p class="hint">搜索中…</p>
  {:else if q && people.length === 0}
    <p class="hint">没有匹配的用户。</p>
  {:else}
    <ul class="people">
      {#each people as u (u.userId)}
        <li>
          <button type="button" class="person" onclick={() => (mode === "p2p" ? app.startP2P(u.userId) : toggle(u.userId))}>
            <span class="person__name">{u.name}</span>
            <span class="person__id mono">{u.userId}</span>
            {#if mode === "grp"}
              <span class="person__mark" aria-hidden="true">{picked.includes(u.userId) ? "✓" : ""}</span>
            {/if}
          </button>
        </li>
      {/each}
    </ul>
  {/if}

  {#if mode === "grp"}
    <div class="dlg__foot">
      <span class="hint">{picked.length} 人已选</span>
      <button class="btn" type="button" disabled={picked.length === 0} onclick={() => app.createGroup(groupName, picked)}>
        建群
      </button>
    </div>
  {/if}
</Dialog>

<style>
  .seg {
    display: inline-flex;
    gap: 4px;
    padding: 3px;
    margin-bottom: 12px;
    background: var(--raised);
    border-radius: var(--radius-control);
  }

  .seg button {
    min-width: 64px;
    height: 28px;
    padding: 0 12px;
    border: 0;
    border-radius: 4px;
    background: transparent;
    color: var(--muted);
    font-size: var(--fs-small);
  }

  .seg button.on {
    background: var(--surface);
    color: var(--text);
    box-shadow: inset 0 0 0 1px var(--border);
  }

  .hint {
    margin: 8px 0 0;
    font-size: var(--fs-small);
    color: var(--faint);
  }

  .people {
    list-style: none;
    margin: 6px 0 0;
    padding: 0;
    max-height: 240px;
    overflow-y: auto;
  }

  .person {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 9px 8px;
    border: 0;
    border-radius: var(--radius-control);
    background: transparent;
    text-align: left;
  }

  .person:hover {
    background: var(--raised);
  }

  .person__name {
    font-size: var(--fs-body);
  }

  .person__id {
    font-size: var(--fs-meta);
    color: var(--faint);
    margin-left: auto;
  }

  .person__mark {
    width: 16px;
    text-align: center;
    color: var(--hue);
  }

  .dlg__foot {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 14px;
  }

  .dlg__foot .btn {
    margin-left: auto;
  }
</style>
