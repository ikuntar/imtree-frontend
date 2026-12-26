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
  let composerEl: HTMLTextAreaElement | undefined = $state();
  let filesOpen = $state(false);
  let resOpen = $state(false);
  let now = $state(Date.now());
  let scrolledUp = $state(false);
  let dropping = $state(false);
  let dragDepth = 0;

  function toggleFiles(): void {
    filesOpen = !filesOpen;
    if (filesOpen) resOpen = false;
  }

  function toggleRes(): void {
    resOpen = !resOpen;
    if (resOpen) filesOpen = false;
  }

  function pickFile(): void {
    fileInput?.click();
  }

  async function onPickFile(e: Event): Promise<void> {
    const el = e.currentTarget as HTMLInputElement;
    const list = el.files ? Array.from(el.files) : [];
    el.value = "";
    await sendFiles(list);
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
  function onPaste(e: ClipboardEvent): void {
    ignoreEnterUntil = performance.now() + 250;
    const files = e.clipboardData?.files;
    if (!files?.length || !conv || conv.frozen) return;
    const img = Array.from(files).find((f) => f.type.startsWith("image/"));
    if (!img) return;
    e.preventDefault();
    void sendFiles([img]);
  }
  /** 撤回两步确认中的消息 seq(null=未进入确认)。 */
  let confirmRevokeSeq = $state<number | null>(null);
  /** 移动端/操作弹层打开的消息 id。 */
  let menuMsgId = $state<string | null>(null);
  /** 当前引用的消息。 */
  let replyTo = $state<null | { seq: number; sender: string; snippet: string }>(null);
  /** 引用跳转高亮的消息 seq。 */
  let flashSeq = $state<number | null>(null);
  let flashTimer: ReturnType<typeof setTimeout> | null = null;
  /** @ 提及弹窗状态与本条草稿中已选的 user_id 映射。 */
  let mentionQuery = $state<string | null>(null);
  let mentionIdx = $state(0);
  let pickedMentions = $state<Array<{ id: string; name: string }>>([]);

  function draftKey(id: string | null | undefined): string {
    return id ? `imtree.draft:${id}` : "";
  }
  function saveDraft(id: string | null | undefined, text: string): void {
    const k = draftKey(id);
    if (!k) return;
    if (text) localStorage.setItem(k, text);
    else localStorage.removeItem(k);
  }
  function loadDraft(id: string | null | undefined): string {
    const k = draftKey(id);
    return k ? (localStorage.getItem(k) ?? "") : "";
  }

  function jumpToSeq(seq: number): void {
    const target = scroller?.querySelector(`[data-seq="${seq}"]`) as HTMLElement | null;
    if (!target) {
      app.notice = "被引用的消息不在当前已加载视图中。";
      return;
    }
    target.scrollIntoView({ behavior: "smooth", block: "center" });
    flashSeq = seq;
    if (flashTimer) clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      flashSeq = null;
    }, 1500);
  }

  function startReply(m: UiMessage): void {
    if (m.seq <= 0 || m.tombstone) return;
    const sender = m.mine ? "我" : app.displayName(m.senderId);
    const snippet = (m.body || (m.attachments?.length ? "[附件]" : "")).replace(/\s+/g, " ").slice(0, 120);
    replyTo = { seq: m.seq, sender, snippet };
    menuMsgId = null;
    composerEl?.focus();
  }

  async function copyMsg(m: UiMessage): Promise<void> {
    menuMsgId = null;
    const text = m.body || "";
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      app.notice = "已复制消息。";
    } catch {
      app.error = "浏览器不允许复制，请手动选中文本。";
    }
  }

  const conv = $derived(app.active);
  const unreadLineSeq = $derived(conv ? (app.unreadDividerSeq[conv.id] ?? 0) : 0);
  const mentionCandidates = $derived.by(() => {
    if (mentionQuery === null || conv?.kind !== "grp") return [];
    const q = mentionQuery.toLowerCase();
    return (conv.memberIds ?? [])
      .map((id) => ({ id: id.replace(/^user:/, ""), name: app.displayName(id) }))
      .filter((u) => u.id !== app.meId && (!q || u.name.toLowerCase().includes(q) || u.id.toLowerCase().includes(q)))
      .slice(0, 8);
  });

  function updateMentionState(): void {
    if (conv?.kind !== "grp" || !composerEl) {
      mentionQuery = null;
      return;
    }
    const pos = composerEl.selectionStart ?? draft.length;
    const before = draft.slice(0, pos);
    const m = before.match(/(?:^|\s)@([^\s@]{0,24})$/);
    if (m) {
      mentionQuery = m[1];
      mentionIdx = 0;
    } else {
      mentionQuery = null;
    }
  }

  function insertMention(user: { id: string; name: string }): void {
    if (!composerEl) return;
    const pos = composerEl.selectionStart ?? draft.length;
    const before = draft.slice(0, pos);
    const after = draft.slice(pos);
    const nextBefore = before.replace(/@([^\s@]{0,24})$/, `@${user.name} `);
    draft = nextBefore + after;
    saveDraft(conv?.id, draft);
    if (!pickedMentions.some((x) => x.id === user.id)) {
      pickedMentions = [...pickedMentions, user];
    }
    mentionQuery = null;
    void tick().then(() => {
      composerEl?.focus();
      composerEl?.setSelectionRange(nextBefore.length, nextBefore.length);
    });
  }

  function buildHead(): Record<string, unknown> | undefined {
    const head: Record<string, unknown> = {};
    if (replyTo) {
      head.reply = replyTo.seq;
      head.reply_sender = replyTo.sender;
      head.reply_snippet = replyTo.snippet.slice(0, 120);
    }
    if (conv?.kind === "grp" && pickedMentions.length > 0) {
      const validIds = new Set((conv.memberIds ?? []).map((x) => x.replace(/^user:/, "")));
      const ids = pickedMentions
        .filter((m) => validIds.has(m.id) && draft.includes(`@${m.name}`))
        .map((m) => m.id);
      if (ids.length > 0) head.mentions = [...new Set(ids)];
    }
    return Object.keys(head).length > 0 ? head : undefined;
  }

  /** 发送文件附件（统一入口）：携带当前引用/提及，发出即清空 composer 状态，避免下一条文本重复携带。 */
  async function sendFiles(files: File[]): Promise<void> {
    if (files.length === 0 || !conv || conv.frozen) return;
    const head = buildHead();
    replyTo = null;
    mentionQuery = null;
    pickedMentions = [];
    await app.attachFiles(files, head);
  }
  const rows = $derived(
    (conv?.messages ?? []).map((m, i, all) => {
      const prev = i > 0 ? all[i - 1] : undefined;
      const dayStart = !prev || dayLabel(prev.ts) !== dayLabel(m.ts) ? dayLabel(m.ts) : null;
      const grouped =
        !dayStart &&
        prev !== undefined &&
        !prev.tombstone &&
        prev.senderId === m.senderId &&
        m.ts - prev.ts < 180_000;
      return { m, dayStart, grouped };
    }),
  );

  // 撤回窗口(120s)倒计时:只在仍有未过期的本人消息时运行 5s 定时器。
  $effect(() => {
    const msgs = conv?.messages ?? [];
    if (!msgs.some((m) => m.mine && !m.tombstone && Date.now() - m.ts < 125_000)) return;
    const timer = setInterval(() => (now = Date.now()), 5000);
    return () => clearInterval(timer);
  });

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
    saveDraft(lastActiveId, draft);
    lastActiveId = id;
    draft = loadDraft(id);
    replyTo = null;
    mentionQuery = null;
    pickedMentions = [];
    menuMsgId = null;
    confirmRevokeSeq = null;
    filesOpen = false;
    resOpen = false;
    scrolledUp = false;
    dropping = false;
    dragDepth = 0;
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
    const head = buildHead();
    draft = "";
    saveDraft(conv?.id, "");
    replyTo = null;
    mentionQuery = null;
    pickedMentions = [];
    if (composerEl) composerEl.style.height = "auto";
    void app.send(body, head);
  }

  function autoResize(): void {
    const el = composerEl;
    if (conv) saveDraft(conv.id, draft);
    updateMentionState();
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
  }

  $effect(() => {
    if (draft === "" && composerEl) composerEl.style.height = "auto";
  });

  function dragHasFiles(e: DragEvent): boolean {
    return Array.from(e.dataTransfer?.types ?? []).includes("Files");
  }

  function onDragEnter(e: DragEvent): void {
    if (!conv || conv.frozen || !dragHasFiles(e)) return;
    e.preventDefault();
    dragDepth += 1;
    dropping = true;
  }

  function onDragOver(e: DragEvent): void {
    if (!conv || conv.frozen || !dragHasFiles(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
  }

  function onDragLeave(): void {
    if (dragDepth === 0) return;
    dragDepth -= 1;
    if (dragDepth === 0) dropping = false;
  }

  async function onDrop(e: DragEvent): Promise<void> {
    const files = e.dataTransfer?.files;
    if (!files?.length && !dragHasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    dropping = false;
    if (!conv || conv.frozen || !files?.length) return;
    await sendFiles(Array.from(files));
  }

  function onScroll(e: Event): void {
    const el = e.currentTarget as HTMLDivElement;
    scrolledUp = el.scrollHeight - el.scrollTop - el.clientHeight > 280;
  }

  function onkeydown(e: KeyboardEvent): void {
    if (mentionQuery !== null && mentionCandidates.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        mentionIdx = (mentionIdx + 1) % mentionCandidates.length;
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        mentionIdx = (mentionIdx - 1 + mentionCandidates.length) % mentionCandidates.length;
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        insertMention(mentionCandidates[mentionIdx]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        mentionQuery = null;
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (performance.now() < ignoreEnterUntil) return;
      e.preventDefault();
      submit();
    }
  }

  function onGlobalKey(e: KeyboardEvent): void {
    if (e.key !== "Escape") return;
    if (document.querySelector("dialog[open]")) return;
    if (!filesOpen && !resOpen) return;
    e.preventDefault();
    filesOpen = false;
    resOpen = false;
  }

  /** 撤回:作者 120 秒内;管理员不限作者。tombstone/待发/失败没有可撤的内容。 */
  function canRevoke(m: UiMessage): boolean {
    if (m.tombstone || m.state === "queued" || m.state === "failed") return false;
    if (app.isAdmin) return true;
    return m.mine && now - m.ts < 120_000;
  }

  async function confirmRevoke(m: UiMessage): Promise<void> {
    confirmRevokeSeq = null;
    await app.revokeMessage(m);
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

<svelte:window onkeydown={onGlobalKey} />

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
      <button class="btn btn--quiet btn--sm" type="button" aria-pressed={resOpen} onclick={toggleRes}>
        资源{resCount > 0 ? ` ${resCount}` : ""}
      </button>
      <button class="btn btn--quiet btn--sm" type="button" aria-pressed={filesOpen} onclick={toggleFiles}>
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
  <div class="notice notice--error">
    {app.error}
    <button class="btn btn--text" type="button" onclick={() => (app.error = null)}>知道了</button>
  </div>
{/if}

{#if app.notice}
  <div class="notice notice--info">
    {app.notice}
    <button class="btn btn--text" type="button" onclick={() => (app.notice = "")}>知道了</button>
  </div>
{/if}

{#if dropping}
  <div class="chat__drop">松开即可发送文件</div>
{/if}

<div
  class="msgs"
  role="log"
  aria-label="消息列表"
  bind:this={scroller}
  onscroll={onScroll}
  ondragenter={onDragEnter}
  ondragover={onDragOver}
  ondragleave={onDragLeave}
  ondrop={(e) => void onDrop(e)}
>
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
      {#if unreadLineSeq > 0 && row.m.seq === unreadLineSeq}
        <div class="unread-line">以下为新消息</div>
      {/if}
      <div
        class="msg"
        data-seq={row.m.seq > 0 ? row.m.seq : undefined}
        class:msg--me={row.m.mine}
        class:msg--tombstone={row.m.tombstone}
        class:msg--failed={row.m.state === "failed"}
        class:msg--grouped={row.grouped}
        class:msg--flash={flashSeq !== null && row.m.seq === flashSeq}
        class:msg--mention-me={Boolean(app.meId && row.m.mentions?.includes(app.meId))}
      >
        {#if !row.m.mine && conv.kind === "grp" && !row.grouped}
          <span class="msg__who">{app.displayName(row.m.senderId)}</span>
        {/if}

        {#if row.m.reply && !row.m.tombstone}
          <button class="msg__quote" type="button" onclick={() => jumpToSeq(row.m.reply!)}>
            <span class="msg__quote-sender">{row.m.replySender || "引用消息"}</span>
            <span class="msg__quote-text">{row.m.replySnippet || `#${row.m.reply}`}</span>
          </button>
        {/if}

        {#if row.m.attachments?.length}
          <Attachments items={row.m.attachments} onsave={(id, name, sha256) => app.saveAttachment(id, name, sha256)} />
        {/if}
        {#if row.m.body}
          <div class="msg__body">{row.m.body}</div>
        {/if}

        <div class="msg__meta">
          <time datetime={new Date(row.m.ts).toISOString()}>{clockTime(row.m.ts)}</time>
          {#if row.m.mine}
            {#if row.m.state === "queued"}
              <span>{row.m.attempts ? `等待重发（已重试 ${row.m.attempts} 次）` : "发送中 / 离线待发"}</span>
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
          {#if !row.m.tombstone}
            <span class="msg__actions-wrap">
              {#if row.m.body}
                <button class="msg__act msg__act--hover" type="button" onclick={() => void copyMsg(row.m)}>复制</button>
              {/if}
              {#if row.m.seq > 0}
                <button class="msg__act msg__act--hover" type="button" onclick={() => startReply(row.m)}>引用</button>
              {/if}
              {#if canRevoke(row.m)}
                {#if confirmRevokeSeq === row.m.seq}
                  <button class="msg__act msg__act--active" type="button" onclick={() => void confirmRevoke(row.m)}>确认撤回</button>
                  <button class="msg__act msg__act--active" type="button" onclick={() => (confirmRevokeSeq = null)}>取消</button>
                {:else}
                  <button class="msg__act msg__act--hover" type="button" onclick={() => (confirmRevokeSeq = row.m.seq)}>撤回</button>
                {/if}
              {/if}
              <button
                class="msg__more"
                type="button"
                aria-label="更多操作"
                onclick={() => (menuMsgId = menuMsgId === row.m.id ? null : row.m.id)}
              >…</button>
              {#if menuMsgId === row.m.id}
                <div class="msg__popover" role="menu">
                  {#if row.m.body}
                    <button type="button" role="menuitem" onclick={() => void copyMsg(row.m)}>复制</button>
                  {/if}
                  {#if row.m.seq > 0}
                    <button type="button" role="menuitem" onclick={() => startReply(row.m)}>引用</button>
                  {/if}
                  {#if canRevoke(row.m)}
                    <button type="button" role="menuitem" class="danger" onclick={() => { menuMsgId = null; confirmRevokeSeq = row.m.seq; }}>撤回</button>
                  {/if}
                </div>
              {/if}
            </span>
          {/if}
        </div>
      </div>
    {/each}
  {/if}
</div>

{#if scrolledUp && conv}
  <button class="chat__jump" type="button" onclick={() => scroller?.scrollTo({ top: scroller.scrollHeight, behavior: "smooth" })}>↓ 回到底部</button>
{/if}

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
      <button class="link link--danger" type="button" onclick={() => app.cancelUpload()}>取消</button>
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

{#if replyTo}
  <div class="composer-reply">
    <span class="composer-reply__text">回复 {replyTo.sender}：{replyTo.snippet}</span>
    <button class="search__clear" type="button" aria-label="取消引用" onclick={() => (replyTo = null)}>×</button>
  </div>
{/if}

<form
  class="composer"
  style="position:relative"
  onsubmit={(e) => { e.preventDefault(); submit(); }}
  ondragenter={onDragEnter}
  ondragover={onDragOver}
  ondragleave={onDragLeave}
  ondrop={(e) => void onDrop(e)}
>
  {#if mentionQuery !== null && mentionCandidates.length > 0}
    <div class="mention-pop" role="listbox" aria-label="提及成员">
      {#each mentionCandidates as u, i (u.id)}
        <button type="button" role="option" aria-selected={i === mentionIdx} onclick={() => insertMention(u)}>
          <span>@{u.name}</span>
          <span class="frow__sub mono">{u.id}</span>
        </button>
      {/each}
    </div>
  {/if}
  <button
    class="btn btn--quiet btn--sm composer__att"
    type="button"
    title="发送文件（最多 8 个）"
    aria-label="发送文件"
    disabled={!conv || conv.frozen}
    onclick={() => pickFile()}
  >
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M10.6 4.5 5.8 9.3a1.55 1.55 0 0 0 2.2 2.2l4.8-4.8a2.6 2.6 0 0 0-3.7-3.7L4.3 7.8a3.6 3.6 0 0 0 5.1 5.1l3.4-3.4"
        stroke="currentColor"
        stroke-width="1.4"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </svg>
  </button>
  <input bind:this={fileInput} type="file" multiple hidden onchange={onPickFile} aria-label="选择要发送的文件" />
  <textarea
    bind:this={composerEl}
    bind:value={draft}
    {onkeydown}
    onbeforeinput={onBeforeInput}
    onpaste={onPaste}
    oninput={autoResize}
    rows="1"
    placeholder={coarse ? "发消息" : "发消息,Enter 发送,Shift+Enter 换行"}
    aria-label="消息输入框"
    disabled={!conv || conv.frozen}
  ></textarea>
  <button class="btn" type="submit" disabled={!conv || conv.frozen || !draft.trim()}>发送</button>
</form>
