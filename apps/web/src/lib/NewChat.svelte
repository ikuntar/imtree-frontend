<script lang="ts">
  /** 新建:单聊(搜索某人)或群(名字 + 多选成员)。 */
  import { onDestroy, onMount } from "svelte";
  import Dialog from "./Dialog.svelte";
  import { app } from "./state.svelte.ts";

  let mode = $state<"p2p" | "grp">("p2p");
  let q = $state("");
  let groupName = $state("");
  let picked = $state<Array<{ userId: string; name: string }>>([]);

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

  function toggle(id: string, name: string): void {
    picked = picked.some((p) => p.userId === id)
      ? picked.filter((p) => p.userId !== id)
      : [...picked, { userId: id, name }];
  }

  function removePicked(id: string): void {
    picked = picked.filter((p) => p.userId !== id);
  }
</script>

<Dialog title="新建对话" onclose={() => (app.dialog = null)}>
  {#if app.error}
    <p class="hint" style="color:var(--negative)">{app.error}</p>
  {/if}
  <div class="seg seg--full" role="tablist" aria-label="类型" style="margin-bottom:12px">
    <button type="button" role="tab" aria-selected={mode === "p2p"} class="seg__i" class:seg__i--on={mode === "p2p"} onclick={() => (mode = "p2p")}>单聊</button>
    <button type="button" role="tab" aria-selected={mode === "grp"} class="seg__i" class:seg__i--on={mode === "grp"} onclick={() => (mode = "grp")}>群</button>
  </div>

  {#if mode === "grp"}
    <label class="field">
      <span>群名</span>
      <input bind:value={groupName} placeholder="例如 机房值班" />
    </label>
    {#if picked.length > 0}
      <div class="chips">
        {#each picked as p (p.userId)}
          <span class="chip">{p.name}<button type="button" class="chip__x" aria-label={`移除 ${p.name}`} onclick={() => removePicked(p.userId)}>×</button></span>
        {/each}
      </div>
    {/if}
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
          <button type="button" class="person" onclick={() => (mode === "p2p" ? app.startP2P(u.userId) : toggle(u.userId, u.name))}>
            <span class="person__name">{u.name}</span>
            <span class="person__id mono">{u.userId}</span>
            {#if mode === "grp"}
              <span class="person__mark" aria-hidden="true">{picked.some((p) => p.userId === u.userId) ? "✓" : ""}</span>
            {/if}
          </button>
        </li>
      {/each}
    </ul>
  {/if}

  {#if mode === "grp"}
    <div class="dlg__foot">
      <span class="hint">{picked.length} 人已选</span>
      <button class="btn" type="button" disabled={picked.length === 0} onclick={() => app.createGroup(groupName, picked.map((p) => p.userId))}>
        建群
      </button>
    </div>
  {/if}
</Dialog>

<style>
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
