<script lang="ts">
  /**
   * GrantDialog.svelte:把服务分享出去(DESIGN §11.4)。
   *
   * 两个目标、两种生命周期,不许混着说:
   *  - 某人:2 小时(服务端强制把 exp 夹到 ≤7200,所以界面上不给自定义时长);
   *  - 某个群:长期有效直到撤销,成员退群即失效(成员资格运行时判定)。
   */
  import { onDestroy } from "svelte";
  import { app } from "./state.svelte.ts";

  let mode = $state<"user" | "conv">("user");
  let q = $state("");
  let picked = $state<{ id: string; name: string } | null>(null);
  let busy = $state(false);
  let el: HTMLDialogElement | undefined = $state();
  let searchTimer: ReturnType<typeof setTimeout> | undefined;

  $effect(() => {
    if (el && !el.open) el.showModal();
  });

  onDestroy(() => {
    if (searchTimer) clearTimeout(searchTimer);
  });

  const users = $derived(
    mode === "user" && q.trim().length > 0
      ? app.searchResults.filter(
          (u) =>
            u.userId !== app.meId &&
            (u.name.includes(q.trim()) || u.userId.includes(q.trim())),
        )
      : [],
  );

  function search(): void {
    if (mode !== "user") return;
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      void app.search(q);
    }, 220);
  }

  async function submit(): Promise<void> {
    if (!picked) return;
    busy = true;
    await app.shareService(picked.id, mode);
    busy = false;
  }

  function close(): void {
    app.grantFor = null;
    app.dialog = null;
    el?.close();
  }
</script>

<dialog bind:this={el} class="dlg" onclose={() => { app.grantFor = null; app.dialog = null; }}>
  <div class="dlg__head">
    <h2>分享「{app.grantFor?.name ?? ""}」</h2>
    <button class="dlg__x" type="button" aria-label="关闭" onclick={close}>×</button>
  </div>

  <div class="seg" style="margin-bottom:12px">
    <button class="seg__i" class:seg__i--on={mode === "user"} type="button" onclick={() => { mode = "user"; picked = null; }}>给某人</button>
    <button class="seg__i" class:seg__i--on={mode === "conv"} type="button" onclick={() => { mode = "conv"; picked = null; }}>给某个群</button>
  </div>

  {#if mode === "user"}
    <p class="dlg__lede">对方 2 小时内可以连这个服务;到期自动失效,不用手动撤。</p>
    <div class="dlg__row">
      <input
        class="input"
        bind:value={q}
        oninput={search}
        placeholder="搜索用户名"
        aria-label="搜索要分享给谁"
      />
    </div>
    {#if users.length > 0}
      <ul class="pick">
        {#each users as u (u.userId)}
          <li>
            <button
              class="pick__i"
              class:pick__i--on={picked?.id === u.userId}
              type="button"
              onclick={() => (picked = { id: u.userId, name: u.name })}
            >{u.name}<span class="pick__sub">{u.userId}</span></button>
          </li>
        {/each}
      </ul>
    {:else if q.trim()}
      <p class="dlg__foot">没找到这个人。</p>
    {/if}
  {:else}
    <p class="dlg__lede">群成员都能用,退群即失效;这条授权长期有效,直到你撤销。</p>
    {#if app.groups.length === 0}
      <p class="dlg__foot">你还没有群。</p>
    {:else}
      <ul class="pick">
        {#each app.groups as g (g.id)}
          <li>
            <button
              class="pick__i"
              class:pick__i--on={picked?.id === g.id}
              type="button"
              onclick={() => (picked = { id: g.id, name: g.name })}
            >{g.name}<span class="pick__sub">{g.members} 人</span></button>
          </li>
        {/each}
      </ul>
    {/if}
  {/if}

  {#if app.error}
    <p class="dlg__foot" style="color:var(--negative)">{app.error}</p>
  {/if}

  <div class="dlg__actions">
    <button class="btn btn--text" type="button" onclick={close}>取消</button>
    <button class="btn" type="button" disabled={!picked || busy} onclick={submit}>
      {busy ? "分享中…" : picked ? `分享给 ${picked.name}` : "选一个目标"}
    </button>
  </div>
</dialog>
