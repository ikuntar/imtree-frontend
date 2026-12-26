<script lang="ts">
  /** 群管理:改名 / 加人 / 移出成员 / 退群。角色决定可用的操作,被拒时给人话。 */
  import { onDestroy } from "svelte";
  import Dialog from "./Dialog.svelte";
  import { app } from "./state.svelte.ts";
  import { bareUserId } from "@imtree/core/browser";

  const conv = $derived(app.active);
  const canRename = $derived(conv?.myRole === "owner" || conv?.myRole === "admin");
  const isOwner = $derived(conv?.myRole === "owner");
  const canManageMembers = $derived(conv?.myRole === "owner" || conv?.myRole === "admin");
  let name = $state("");
  let q = $state("");
  let timer: ReturnType<typeof setTimeout> | null = null;
  /** 两步确认:待移出的成员 id / 待转让的成员 id / 解散或退出。 */
  let confirmKick = $state<string | null>(null);
  let confirmTransfer = $state<string | null>(null);
  let confirmDanger = $state(false);

  function roleOf(id: string): "owner" | "admin" | "member" {
    const bare = bareUserId(id);
    const mapped = conv?.membersRoles?.[bare];
    if (mapped === "owner" || mapped === "admin" || mapped === "member") return mapped;
    if (bare === app.meId && conv?.myRole) return conv.myRole;
    return "member";
  }

  function canKick(id: string): boolean {
    const bare = bareUserId(id);
    if (bare === app.meId) return false;
    const targetRole = roleOf(bare);
    if (isOwner) return targetRole !== "owner";
    if (conv?.myRole === "admin") return targetRole === "member";
    return false;
  }

  async function toggleAdmin(id: string): Promise<void> {
    const next = roleOf(id) === "admin" ? "member" : "admin";
    await app.setMemberRole(bareUserId(id), next);
  }

  async function transferTo(id: string): Promise<void> {
    confirmTransfer = null;
    await app.transferOwnership(bareUserId(id));
  }

  $effect(() => {
    if (conv) name = conv.name;
  });

  onDestroy(() => {
    if (timer) clearTimeout(timer);
  });

  function oninput(): void {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void app.search(q), 220);
  }

  function display(id: string): string {
    return app.svc?.userName(bareUserId(id)) ?? bareUserId(id);
  }

  function isMember(id: string): boolean {
    const bare = bareUserId(id);
    return (conv?.memberIds ?? []).some((x) => bareUserId(x) === bare);
  }

  const candidates = $derived(app.searchResults.filter((u) => !isMember(u.userId)));

  async function add(id: string): Promise<void> {
    await app.addMembers([id]);
    q = "";
  }

  async function kick(id: string): Promise<void> {
    confirmKick = null;
    await app.kickMember(id);
  }

  async function dissolve(): Promise<void> {
    confirmDanger = false;
    await app.dissolveGroup();
  }

  async function leave(): Promise<void> {
    confirmDanger = false;
    await app.leaveGroup();
  }
</script>

<Dialog title="群管理" onclose={() => (app.dialog = null)}>
  {#if app.error}
    <p class="hint" style="color:var(--negative)">{app.error}</p>
  {/if}
  {#if !conv}
    <p class="hint">没有打开群。</p>
  {:else}
    {#if !canRename}
      <p class="hint">你不是这个群的管理员:只能查看成员,不能改名、加人或移出成员。</p>
    {/if}
    <form onsubmit={(e) => { e.preventDefault(); if (canRename && name.trim() && name !== conv.name && !conv.frozen) void app.renameGroup(name); }}>
      <label class="field">
        <span>群名</span>
        <input bind:value={name} disabled={!canRename} />
      </label>
      <div class="row">
        <button
          class="btn"
          type="submit"
          disabled={!canRename || !name.trim() || name === conv.name || conv.frozen}
        >
          保存群名
        </button>
        <span class="hint">{conv.members} 人</span>
      </div>
    </form>

    <h3 class="sec">成员</h3>
    <ul class="people">
      {#each conv.memberIds ?? [] as id (id)}
        {@const mRole = roleOf(id)}
        <li class="person person--static">
          <span class="person__name">
            {display(id)}
            {#if bareUserId(id) === app.meId}<span class="badge">(我)</span>{/if}
            {#if mRole === "owner"}<span class="badge badge--own">群主</span>
            {:else if mRole === "admin"}<span class="badge">管理员</span>
            {:else}<span class="badge">成员</span>{/if}
          </span>
          <span style="margin-left:auto;display:flex;gap:6px;flex-wrap:wrap;align-items:center">
            {#if isOwner && bareUserId(id) !== app.meId && mRole !== "owner"}
              <button class="link" type="button" disabled={conv.frozen} onclick={() => void toggleAdmin(id)}>
                {mRole === "admin" ? "取消管理员" : "设为管理员"}
              </button>
              {#if confirmTransfer === id}
                <button class="link link--danger" type="button" disabled={conv.frozen} onclick={() => void transferTo(id)}>确认转让</button>
                <button class="link" type="button" onclick={() => (confirmTransfer = null)}>取消</button>
              {:else}
                <button class="link" type="button" disabled={conv.frozen} onclick={() => (confirmTransfer = id)}>转让群主</button>
              {/if}
            {/if}
            {#if canKick(id)}
              {#if confirmKick === id}
                <button class="link link--danger" type="button" disabled={conv.frozen} onclick={() => void kick(id)}>确认移出</button>
                <button class="link" type="button" onclick={() => (confirmKick = null)}>取消</button>
              {:else}
                <button class="link link--danger" type="button" disabled={conv.frozen} onclick={() => (confirmKick = id)}>移出</button>
              {/if}
            {/if}
          </span>
        </li>
      {:else}
        <li class="hint">成员列表还没同步到这个客户端。</li>
      {/each}
    </ul>

    {#if canManageMembers}
      <h3 class="sec">加人</h3>
      <input bind:value={q} oninput={oninput} placeholder="输入用户名" autocomplete="off" class="input" />
      {#if !conv.frozen && q}
        {#if candidates.length > 0}
          <ul class="people">
            {#each candidates as u (u.userId)}
              <li class="person person--static">
                <span class="person__name">{u.name}</span>
                <button class="link" type="button" onclick={() => void add(u.userId)}>加入</button>
              </li>
            {/each}
          </ul>
        {:else}
          <p class="hint">没有可加入的用户。</p>
        {/if}
      {/if}
    {/if}

    <div class="row row--danger">
      {#if conv.myRole === "owner"}
        {#if confirmDanger}
          <button class="link link--danger" type="button" onclick={() => void dissolve()}>确认解散</button>
          <button class="link" type="button" onclick={() => (confirmDanger = false)}>取消</button>
        {:else}
          <button class="link link--danger" type="button" onclick={() => (confirmDanger = true)}>解散这个群</button>
        {/if}
        <span class="hint">群主不能直接退出:解散后成员关系清空,历史保留但此后不可访问。</span>
      {:else}
        {#if confirmDanger}
          <button class="link link--danger" type="button" onclick={() => void leave()}>确认退出</button>
          <button class="link" type="button" onclick={() => (confirmDanger = false)}>取消</button>
        {:else}
          <button class="link link--danger" type="button" onclick={() => (confirmDanger = true)}>退出这个群</button>
        {/if}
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
</style>
