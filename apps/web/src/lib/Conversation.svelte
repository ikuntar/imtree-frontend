<script lang="ts">
  import { tick } from "svelte";
  import { app } from "./state.svelte.ts";
  import { clockTime, dayLabel } from "./format.ts";

  let draft = $state("");
  // 手机上 "Shift+Enter" 没有意义,提示按输入设备切换
  let coarse = $state(false);
  $effect(() => {
    const mq = window.matchMedia("(pointer: coarse)");
    const apply = () => (coarse = mq.matches);
    apply();
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  });
  let box: HTMLTextAreaElement | undefined = $state();
  let scroller: HTMLDivElement | undefined = $state();

  const conv = $derived(app.active);
  const rows = $derived(
    (conv?.messages ?? []).map((m, i, all) => ({
      m,
      dayStart: i === 0 || dayLabel(all[i - 1]!.ts) !== dayLabel(m.ts) ? dayLabel(m.ts) : null,
    })),
  );

  $effect(() => {
    // 新消息落地后贴底(不打断"正在往上翻历史"的场景:只在接近底部时贴底)
    const list = rows;
    if (!scroller || list.length === 0) return;
    const nearBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 160;
    if (nearBottom) void tick().then(() => scroller?.scrollTo({ top: scroller.scrollHeight }));
  });

  function submit(): void {
    const body = draft;
    if (!body.trim()) return;
    draft = "";
    void app.send(body);
  }

  function onkeydown(e: KeyboardEvent): void {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  }

  const connectionLabel = $derived(
    app.connection === "online"
      ? "在线"
      : app.connection === "connecting"
        ? "连接中"
        : app.connection === "relogin"
          ? "需要重新登录"
          : "离线 · 自动重连",
  );
</script>

<header class="chat__head">
  <button class="chat__back" type="button" aria-label="返回对话列表" onclick={() => (app.activeId = null)}>
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M9.5 3.5 5 8l4.5 4.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
    </svg>
  </button>
  <h1 class="chat__name">{conv?.name ?? "未选择对话"}</h1>
  {#if conv?.kind === "grp"}<span class="chat__meta">{conv.members} 人</span>{/if}
  <div class="chat__right">
    <span class="status" class:status--offline={app.connection === "offline"} class:status--error={app.connection === "relogin"}>
      <span class="status__dot"></span>
      {connectionLabel}
    </span>
  </div>
</header>

{#if app.connection === "relogin"}
  <div class="notice notice--warn">
    登录已失效,消息暂存本地不会丢。
    <button class="btn btn--text" type="button" onclick={() => (app.connection = "relogin")}>去登录</button>
  </div>
{/if}

<div class="msgs" bind:this={scroller}>
  {#if !conv}
    <div class="empty">
      <h1>没有打开的对话</h1>
      <p>从左边挑一个,或者在列表上方的"新建"里找人。</p>
    </div>
  {:else if rows.length === 0}
    <div class="empty">
      <h1>还没有消息</h1>
      <p>发第一句吧。发不出去会留在队列里,联网后自动补发。</p>
    </div>
  {:else}
    {#each rows as row (row.m.id)}
      {#if row.dayStart}<div class="dayline">{row.dayStart}</div>{/if}
      <div
        class="msg"
        class:msg--me={row.m.mine}
        class:msg--tombstone={row.m.tombstone}
        class:msg--failed={row.m.state === "failed"}
      >
        {#if !row.m.mine && conv.kind === "grp"}
          <span class="msg__who">{row.m.senderId.replace(/^user:/, "")}</span>
        {/if}
        <div class="msg__body">{row.m.body}</div>
        <div class="msg__meta">
          <time datetime={new Date(row.m.ts).toISOString()}>{clockTime(row.m.ts)}</time>
          {#if row.m.mine}
            {#if row.m.state === "queued"}
              <span>待发{row.m.attempts ? ` ${row.m.attempts}/4` : ""}</span>
            {:else if row.m.state === "failed"}
              <span>发送失败</span>
              <button class="msg__retry" type="button" onclick={() => app.retryFailed(row.m)}>重试</button>
            {:else}
              <span>{row.m.state === "read" ? "已读" : "已发"}</span>
            {/if}
          {/if}
        </div>
      </div>
    {/each}
  {/if}
</div>

{#if app.pendingCount > 0}
  <p class="ledger" aria-live="polite">
    <b>{app.pendingCount} 条待发送</b>
    <span>· 断网自动补发 · 最近一条 {clockTime(app.pending[app.pending.length - 1]?.ts ?? Date.now())}</span>
  </p>
{/if}

<form class="composer" onsubmit={(e) => { e.preventDefault(); submit(); }}>
  <textarea
    bind:this={box}
    bind:value={draft}
    {onkeydown}
    rows="1"
    placeholder={coarse ? "发消息" : "发消息,Enter 发送,Shift+Enter 换行"}
    aria-label="消息输入框"
    disabled={!conv}
  ></textarea>
  <button class="btn" type="submit" disabled={!conv || !draft.trim()}>发送</button>
</form>
