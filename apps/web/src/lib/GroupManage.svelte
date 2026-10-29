<script lang="ts">
  /** 群管理:改名 / 加人 / 移出成员 / 退群。角色未知(后端 #5 未落地)时按钮常显,被拒时给人话。 */
  import Dialog from "./Dialog.svelte";
  import { app } from "./state.svelte.ts";
  import { bareUserId } from "@imtree/core/browser";

  const conv = $derived(app.active);
  let name = $state("");
  let q = $state("");
  let timer: ReturnType<typeof setTimeout> | null = null;

  $effect(() => {
    if (conv) name = conv.name;
  });

  function oninput(): void {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void app.search(q), 220);
  }

  function display(id: string): string {
    return app.svc?.userName(bareUserId(id)) ?? bareUserId(id);
  }
</script>

<Dialog title="群管理" onclose={() => (app.dialog = null)}>
  {#if !conv}
    <p class="hint">没有打开群。</p>
  {:else}
    <label class="field">
      <span>群名</span>
      <input bind:value={name} />
    </label>
    <div class="row">
      <button
        class="btn"
        type="button"
        disabled={!name.trim() || name === conv.name || conv.frozen}
        onclick={() => app.renameGroup(name)}
      >
        保存群名
      </button>
      <span class="hint">{conv.members} 人</span>
    </div>

    <h3 class="sec">成员</h3>
    <ul class="people">
      {#each conv.memberIds ?? [] as id (id)}
        <li class="person person--static">
          <span class="person__name">{display(id)}</span>
          <button class="link" type="button" disabled={conv.frozen} onclick={() => app.kickMember(id)}>移出</button>
        </li>
      {:else}
        <li class="hint">成员列表还没同步到这个客户端。</li>
      {/each}
    </ul>

    <h3 class="sec">加人</h3>
    <input bind:value={q} oninput={oninput} placeholder="输入用户名" autocomplete="off" class="input" />
    {#if !conv.frozen && q && app.searchResults.length > 0}
      <ul class="people">
        {#each app.searchResults as u (u.userId)}
          <li class="person person--static">
            <span class="person__name">{u.name}</span>
            <button class="link" type="button" onclick={() => { void app.addMembers([u.userId]); app.dialog = null; }}>加入</button>
          </li>
        {/each}
      </ul>
    {/if}

    <div class="row row--danger">
      {#if conv.myRole === "owner"}
        <button class="link link--danger" type="button" onclick={() => app.dissolveGroup()}>解散这个群</button>
        <span class="hint">群主不能直接退出:解散后成员关系清空,历史保留但此后不可访问。</span>
      {:else}
        <button class="link link--danger" type="button" onclick={() => app.leaveGroup()}>退出这个群</button>
      {/if}
    </div>
  {/if}
</Dialog>

<style>
  .hint {
    margin: 8px 0 0;
    font-size: var(--fs-small);
    color: var(--faint);
  }

  .row {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-top: 6px;
  }

  .row--danger {
    margin-top: 18px;
    padding-top: 12px;
    border-top: 1px solid var(--rule);
  }

  .sec {
    margin: 16px 0 2px;
    font-size: var(--fs-small);
    font-weight: 500;
    color: var(--muted);
  }

  .input {
    width: 100%;
    height: 38px;
    padding: 0 10px;
    border: 1px solid var(--control);
    border-radius: var(--radius-control);
    background: var(--surface);
  }

  .people {
    list-style: none;
    margin: 6px 0 0;
    padding: 0;
    max-height: 180px;
    overflow-y: auto;
  }

  .person {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px;
    border-radius: var(--radius-control);
  }

  .person--static:hover {
    background: var(--raised);
  }

  .person__name {
    font-size: var(--fs-body);
  }

  .link {
    margin-left: auto;
    border: 0;
    background: transparent;
    color: var(--muted);
    font-size: var(--fs-small);
    text-decoration: underline;
    text-underline-offset: 3px;
    padding: 2px 4px;
  }

  .link:hover {
    color: var(--text);
  }

  .link--danger {
    color: var(--negative);
  }
</style>
