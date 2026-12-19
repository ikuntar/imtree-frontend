<script lang="ts">
  import { tick } from "svelte";
  import { app } from "./state.svelte.ts";
  import Attachments from "./Attachments.svelte";
  import ConvFiles from "./ConvFiles.svelte";
  import ConvResources from "./ConvResources.svelte";
  import { clockTime, dayLabel } from "./format.ts";
  import type { UiMessage } from "./demo.ts";

  let draft = $state("");
  let fileInput: HTMLInputElement | undefined = $state();
  let filesOpen = $state(false);
  let resOpen = $state(false);

  function pickFile(): void {
    fileInput?.click();
  }

  async function onPickFile(e: Event): Promise<void> {
    const el = e.currentTarget as HTMLInputElement;
    const f = el.files?.[0];
    el.value = "";
    if (f) await app.attachFile(f);
  }
  // 手机上 "Shift+Enter" 没有意义,提示按输入设备切换
  let coarse = $state(false);
  $effect(() => {
    const mq = window.matchMedia("(pointer: coarse)");
    const apply = () => (coarse = mq.matches);
    apply();
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  });

  let scroller: HTMLDivElement | undefined = $state();
  /** 粘贴/拖入文本时，某些输入法/WebView 会紧跟着补发 Enter；短时间内不把该 Enter 当发送。 */
  let ignoreEnterUntil = 0;
  function onBeforeInput(e: InputEvent): void {
    if (e.inputType === "insertFromPaste" || e.inputType === "insertFromDrop") {
      ignoreEnterUntil = performance.now() + 250;
    }
  }
  function onPaste(): void {
    ignoreEnterUntil = performance.now() + 250;
  }
  /** 正在编辑的消息 seq(null=不在编辑)。 */
  let editing = $state<number | null>(null);
  let editText = $state("");
  /** 撤回两步确认中的消息 seq(null=未进入确认)。 */
  let confirmRevokeSeq = $state<number | null>(null);

  const conv = $derived(app.active);
  const rows = $derived(
    (conv?.messages ?? []).map((m, i, all) => ({
      m,
      dayStart: i === 0 || dayLabel(all[i - 1]!.ts) !== dayLabel(m.ts) ? dayLabel(m.ts) : null,
    })),
  );

  /** 文件数:按 file_id 去重,忽略已撤回(tombstone)的消息。 */
  const fileCount = $derived.by(() => {
    const c = conv;
    if (!c) return 0;
    const seen = new Set<string>();
    for (const m of c.messages) {
      if (m.tombstone) continue;
      for (const a of m.attachments ?? []) seen.add(a.file_id);
    }
    return seen.size;
  });

  let lastActiveId = app.activeId;
  $effect(() => {
    const id = app.activeId;
    if (id === lastActiveId) return;
    lastActiveId = id;
    editing = null;
    confirmRevokeSeq = null;
    filesOpen = false;
    resOpen = false;
    void tick().then(() => scroller?.scrollTo({ top: scroller.scrollHeight }));
  });

  $effect(() => {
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
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (performance.now() < ignoreEnterUntil) return;
      e.preventDefault();
      submit();
    }
  }

  /** 撤回:作者 120 秒内;管理员不限作者。tombstone/待发/失败没有可撤的内容。 */
  function canRevoke(m: UiMessage): boolean {
    if (m.tombstone || m.state === "queued" || m.state === "failed") return false;
    if (app.isAdmin) return true;
    return m.mine && Date.now() - m.ts < 120_000;
  }

  async function confirmRevoke(m: UiMessage): Promise<void> {
    confirmRevokeSeq = null;
    await app.revokeMessage(m);
  }

  function startEdit(m: UiMessage): void {
    editing = m.seq;
    editText = m.body;
  }

  async function saveEdit(m: UiMessage): Promise<void> {
    const text = editText;
    editing = null;
    await app.editMessage(m, text);
  }

  const connectionLabel = $derived(
    app.demo
      ? "离线演示"
      : app.connectionShown === "online"
        ? "在线"
        : app.connectionShown === "connecting"
          ? "连接中"
          : app.connectionShown === "relogin"
            ? "需要重新登录"
            : "离线 · 自动重连",
  );

  const downloadPct = $derived(
    app.download ? Math.min(100, Math.round((app.download.done / Math.max(1, app.download.total)) * 100)) : 0,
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
    {#if conv}
      {@const resCount = app.convRes.convId === conv.id ? app.convRes.services.length + app.convRes.shares.length : 0}
      <button class="btn btn--quiet btn--sm" type="button" onclick={() => (resOpen = !resOpen)}>
        资源{resCount > 0 ? ` ${resCount}` : ""}
      </button>
      <button class="btn btn--quiet btn--sm" type="button" onclick={() => (filesOpen = !filesOpen)}>
        文件{fileCount > 0 ? ` ${fileCount}` : ""}
      </button>
    {/if}
    {#if conv?.kind === "grp"}
      <button class="btn btn--quiet btn--sm" type="button" onclick={() => (app.dialog = "group")}>
        {conv.myRole === "owner" || conv.myRole === "admin" ? "群管理" : "群信息"}
      </button>
    {/if}
    <span class="status" class:status--offline={app.connectionShown === "offline"} class:status--error={app.connectionShown === "relogin"}>
      <span class="status__dot"></span>
      {connectionLabel}
    </span>
  </div>
</header>

{#if app.connection === "relogin"}
  <div class="notice notice--warn">
    登录已失效,消息暂存本地不会丢。
    <button class="btn btn--text" type="button" onclick={() => location.reload()}>去登录</button>
  </div>
{/if}

{#if conv?.frozen}
  <div class="notice">
    这个群已被管理员冻结:只能看消息、撤回自己的消息;发新消息与拉人会被拒绝。
  </div>
{/if}

{#if app.error}
  <div class="notice">
    {app.error}
    <button class="btn btn--text" type="button" onclick={() => (app.error = null)}>知道了</button>
  </div>
{/if}

{#if app.notice}
  <div class="notice">
    {app.notice}
    <button class="btn btn--text" type="button" onclick={() => (app.notice = "")}>知道了</button>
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
          <span class="msg__who">{app.displayName(row.m.senderId)}</span>
        {/if}

        {#if editing === row.m.seq}
          <div class="msg__edit">
            <textarea
              bind:value={editText}
              rows="2"
              aria-label="编辑消息"
              onkeydown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  editing = null;
                }
              }}
            ></textarea>
            <div class="msg__editrow">
              <button class="btn btn--text" type="button" onclick={() => (editing = null)}>取消</button>
              <button class="btn btn--sm" type="button" onclick={() => saveEdit(row.m)}>保存</button>
            </div>
          </div>
        {:else}
          {#if row.m.attachments?.length}
            <Attachments items={row.m.attachments} onsave={(id, name, sha256) => app.saveAttachment(id, name, sha256)} />
          {/if}
          {#if row.m.body}
            <div class="msg__body">{row.m.body}</div>
          {/if}
        {/if}

        <div class="msg__meta">
          <time datetime={new Date(row.m.ts).toISOString()}>{clockTime(row.m.ts)}</time>
          {#if row.m.mine}
            {#if row.m.state === "queued"}
              <span>待发{row.m.attempts ? ` ${row.m.attempts}/4` : ""}</span>
            {:else if row.m.state === "failed"}
              <span>发送失败</span>
              <button class="msg__retry" type="button" onclick={() => app.retryFailed(row.m)}>重试</button>
            {:else}
              <span>
                {row.m.state === "read" ||
                (conv.kind === "p2p" && conv.peerReadSeq && row.m.seq <= conv.peerReadSeq)
                  ? "已读"
                  : "已发"}
              </span>
            {/if}
          {/if}
          {#if row.m.mine && !row.m.tombstone && row.m.state !== "queued" && row.m.state !== "failed" && editing !== row.m.seq}
            <button class="msg__act" type="button" onclick={() => startEdit(row.m)}>编辑</button>
          {/if}
          {#if canRevoke(row.m)}
            {#if confirmRevokeSeq === row.m.seq}
              <button class="msg__act" type="button" onclick={() => void confirmRevoke(row.m)}>确认撤回</button>
              <button class="msg__act" type="button" onclick={() => (confirmRevokeSeq = null)}>取消</button>
            {:else}
              <button class="msg__act" type="button" onclick={() => (confirmRevokeSeq = row.m.seq)}>撤回</button>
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

<ConvFiles open={filesOpen} onclose={() => (filesOpen = false)} />
<ConvResources open={resOpen} onclose={() => (resOpen = false)} />

{#if app.uploading}
  <div class="progress progress--inline" role="status">
    <div class="progress__row">
      <span class="progress__name">{app.uploading.name}</span>
      <span class="progress__pct">
        {app.uploading.phase === "hash" ? "准备(算指纹)" : app.uploading.phase === "chunk" ? "上传分片" : "校验"}
        {Math.min(100, Math.round((app.uploading.done / Math.max(1, app.uploading.total)) * 100))}%
      </span>
    </div>
    <div class="progress__bar">
      <i style={`width:${Math.min(100, Math.round((app.uploading.done / Math.max(1, app.uploading.total)) * 100))}%`}></i>
    </div>
  </div>
{/if}

{#if app.download}
  <div class="progress progress--inline" role="status">
    <div class="progress__row">
      <span class="progress__name">{app.download.name}</span>
      <span class="progress__pct">下载 {downloadPct}%</span>
    </div>
    <div class="progress__bar">
      <i style={`width:${downloadPct}%`}></i>
    </div>
  </div>
{/if}

<form class="composer" onsubmit={(e) => { e.preventDefault(); submit(); }}>
  <button
    class="btn btn--quiet btn--sm composer__att"
    type="button"
    title="发送文件"
    aria-label="发送文件"
    disabled={!conv || conv.frozen}
    onclick={() => pickFile()}
  >+</button>
  <input bind:this={fileInput} type="file" hidden onchange={onPickFile} aria-label="选择要发送的文件" />
  <textarea
    bind:value={draft}
    {onkeydown}
    onbeforeinput={onBeforeInput}
    onpaste={onPaste}
    rows="1"
    placeholder={coarse ? "发消息" : "发消息,Enter 发送,Shift+Enter 换行"}
    aria-label="消息输入框"
    disabled={!conv || conv.frozen}
  ></textarea>
  <button class="btn" type="submit" disabled={!conv || conv.frozen || !draft.trim()}>发送</button>
</form>
