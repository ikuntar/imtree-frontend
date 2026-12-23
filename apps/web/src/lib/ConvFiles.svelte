<script lang="ts">
  /**
   * ConvFiles.svelte:会话文件抽屉(DESIGN §10.6)。
   *
   * 数据源两种(在线优先):
   *  - 在线且后端支持:`GET /v1/convs/{id}/files` 服务端分页(kind/q/limit/cursor),
   *    按消息倒序;本地刚发出、尚未进服务端索引的附件按 file_id 去重合并进来。
   *  - 离线 / 无 svc / 旧后端(404/405)/ 请求失败:回退到本地消息 head.attachments
   *    扫描(行为与拆分前一致:全部/图片/文件过滤 + 文件名搜索,按时间倒序)。
   *
   * 缩略图与下载仍走 blobUrls / app.saveAttachment(必须带 Bearer);
   * 已删标记仍用 app.deletedFiles;按钮计数在 Conversation.svelte,本组件不参与。
   */
  import { HttpError } from "@imtree/core/browser";
  import type { ChatService } from "@imtree/core/browser";
  import { app } from "./state.svelte.ts";
  import { blobUrls } from "./blobs.ts";
  import { clockTime, fileSize, shortTime } from "./format.ts";

  let { open, onclose }: { open: boolean; onclose: () => void } = $props();

  type Att = {
    file_id: string;
    kind?: string;
    name?: string;
    mime?: string;
    size?: number;
    sha256?: string;
    w?: number;
    h?: number;
  };

  /** 抽屉里的一行(服务端索引行与本地扫描行统一成这个形状)。 */
  type Row = { att: Att; ts: number; seq: number; senderId: string };

  /** GET /v1/convs/{id}/files 的一行(msg_ts 为 epoch 毫秒)。 */
  type ServerFile = {
    file_id: string;
    name: string;
    mime: string;
    size: number;
    kind: string;
    thumb_status: string;
    seq: number;
    sender_id: string;
    msg_ts: number;
  };

  type Filter = "all" | "image" | "file";
  type Mode = "server" | "local";
  /** 退回本地扫描的原因(底部提示用)。 */
  type Degrade = "" | "offline" | "nosvc" | "old-backend" | "error";

  const PAGE_SIZE = 50;

  let filter = $state<Filter>("all");
  let q = $state("");
  /** 防抖后的搜索词(250ms);真正发请求只看它,避免每敲一个字打一次后端。 */
  let qDebounced = $state("");
  const thumbs = $state<Record<string, string | null | undefined>>({});

  /** 当前数据来源:server=服务端分页,local=本地扫描。 */
  let mode = $state<Mode>("local");
  let degrade = $state<Degrade>("");
  let serverRows = $state<Row[]>([]);
  let nextCursor = $state("");
  let loading = $state(false);
  let loadingMore = $state(false);
  let moreError = $state("");
  /** 请求序号:切会话/过滤/重连后只认最后一发,防止旧响应回填。 */
  let reqSeq = 0;

  // 输入防抖:250ms 后把去空白的搜索词交给拉取逻辑。
  $effect(() => {
    const value = q;
    const timer = setTimeout(() => {
      qDebounced = value.trim();
    }, 250);
    return () => clearTimeout(timer);
  });

  /** 本地扫描(降级路径):当前会话消息里的全部附件,按时间倒序,同 file_id 只留最新一条。 */
  const localRows = $derived.by(() => {
    const conv = app.active;
    if (!conv) return [];
    const seen = new Set<string>();
    const out: Row[] = [];
    for (const m of [...conv.messages].reverse()) {
      if (m.tombstone) continue;
      for (const a of m.attachments ?? []) {
        if (seen.has(a.file_id)) continue;
        seen.add(a.file_id);
        out.push({ att: a as Att, ts: m.ts, seq: m.seq, senderId: m.senderId });
      }
    }
    return out;
  });

  /**
   * 当前展示的行 = 服务端已加载页 + 本地比服务端更新(seq 更大)的附件。
   * 服务端分页已覆盖的区间以服务端为准:已删文件/已撤回消息不会再被本地扫描带回来。
   */
  const items = $derived.by(() => {
    if (mode === "local") return localRows;
    const seen = new Set(serverRows.map((r) => r.att.file_id));
    const maxSeq = serverRows.reduce((n, r) => Math.max(n, r.seq), 0);
    const extra = localRows.filter((r) => !seen.has(r.att.file_id) && r.seq > maxSeq);
    return [...serverRows, ...extra].sort((a, b) => b.ts - a.ts || b.seq - a.seq);
  });

  const shown = $derived.by(() => {
    const key = q.trim().toLowerCase();
    return items.filter((r) => {
      const a = r.att;
      const img = a.kind === "image" || Boolean(a.mime?.startsWith("image/"));
      if (filter === "image" && !img) return false;
      if (filter === "file" && img) return false;
      if (key && !(a.name ?? "").toLowerCase().includes(key)) return false;
      return true;
    });
  });

  /** 服务端行 → 统一行(同 file_id 只留最新一条,保持服务端倒序)。 */
  function toRows(files: ServerFile[] | undefined): Row[] {
    const seen = new Set<string>();
    const out: Row[] = [];
    for (const f of files ?? []) {
      if (!f || typeof f.file_id !== "string" || seen.has(f.file_id)) continue;
      seen.add(f.file_id);
      out.push({
        att: { file_id: f.file_id, kind: f.kind, name: f.name, mime: f.mime, size: f.size },
        ts: Number(f.msg_ts) || 0,
        seq: Number(f.seq) || 0,
        senderId: f.sender_id ?? "",
      });
    }
    return out;
  }

  /** 旧后端没有该端点时按 404/405 识别(其余错误也降级,但不冒充"旧后端")。 */
  function isUnsupported(e: unknown): boolean {
    return e instanceof HttpError && (e.status === 404 || e.status === 405);
  }

  /** 拉第一页(打开抽屉/切过滤/搜索词变化/重连时)。 */
  async function loadFirst(svc: ChatService | null, convId: string, kind: Filter, search: string): Promise<void> {
    const gen = ++reqSeq;
    loadingMore = false;
    moreError = "";
    if (!svc) {
      mode = "local";
      degrade = app.svc ? "offline" : "nosvc";
      serverRows = [];
      nextCursor = "";
      loading = false;
      return;
    }
    loading = true;
    degrade = "";
    // 先清空旧页:过滤/搜索词变了,旧结果不再可信(加载期间先用本地行占位)。
    serverRows = [];
    nextCursor = "";
    try {
      const page = await svc.listConvFiles(convId, {
        kind,
        q: search || undefined,
        limit: PAGE_SIZE,
      });
      if (gen !== reqSeq) return;
      mode = "server";
      serverRows = toRows(page.files);
      nextCursor = page.next_cursor ?? "";
    } catch (e) {
      if (gen !== reqSeq) return;
      mode = "local";
      degrade = isUnsupported(e) ? "old-backend" : "error";
      serverRows = [];
      nextCursor = "";
    } finally {
      if (gen === reqSeq) loading = false;
    }
  }

  /** 追加下一页(`next_cursor` 非空时底部按钮触发)。 */
  async function loadMore(): Promise<void> {
    const conv = app.active;
    const svc = app.svc;
    if (!conv || !svc || mode !== "server" || !nextCursor || loadingMore) return;
    const gen = ++reqSeq;
    loadingMore = true;
    moreError = "";
    try {
      const page = await svc.listConvFiles(conv.id, {
        kind: filter,
        q: qDebounced || undefined,
        limit: PAGE_SIZE,
        cursor: nextCursor,
      });
      if (gen !== reqSeq) return;
      const seen = new Set(serverRows.map((r) => r.att.file_id));
      const more = toRows(page.files).filter((r) => !seen.has(r.att.file_id));
      serverRows = [...serverRows, ...more].sort((a, b) => b.ts - a.ts || b.seq - a.seq);
      nextCursor = page.next_cursor ?? "";
    } catch {
      if (gen === reqSeq) moreError = "加载失败,请重试。";
    } finally {
      loadingMore = false;
    }
  }

  // 打开→拉第一页;关闭→作废在途请求。切换会话/过滤/连接状态/搜索词都会重拉第一页。
  $effect(() => {
    if (!open) {
      reqSeq++;
      mode = "local";
      degrade = "";
      serverRows = [];
      nextCursor = "";
      loading = false;
      loadingMore = false;
      moreError = "";
      return;
    }
    const conv = app.active;
    if (!conv) return;
    const svc = app.connection === "online" ? app.svc : null;
    const kind = filter;
    const search = qDebounced;
    void loadFirst(svc ?? null, conv.id, kind, search);
  });

  $effect(() => {
    if (!open) return;
    for (const r of shown) {
      const id = r.att.file_id;
      const img = r.att.kind === "image" || Boolean(r.att.mime?.startsWith("image/"));
      if (img && !app.deletedFiles[id] && thumbs[id] === undefined) {
        thumbs[id] = null;
        void blobUrls.thumb(id, 256).then((u) => (thumbs[id] = u));
      }
    }
  });

  /** 谁发的:与消息行一致,走 app.displayName(自己显示"我")。 */
  function who(senderId: string): string {
    return app.displayName(senderId);
  }

  /** 时间:今天的只给时分,更早的给日期(不再重复打印两个时间)。 */
  function when(ts: number): string {
    return new Date(ts).toDateString() === new Date().toDateString() ? clockTime(ts) : shortTime(ts);
  }

  function ext(name: string): string {
    const i = name.lastIndexOf(".");
    return i > 0 ? name.slice(i + 1, i + 5).toUpperCase() : "FILE";
  }

  function isImg(a: Att): boolean {
    return a.kind === "image" || Boolean(a.mime?.startsWith("image/"));
  }
</script>

{#if open && app.active}
  <aside class="cfiles" aria-label="会话文件">
    <div class="cfiles__head">
      <strong>文件 · {items.length}{mode === "server" && nextCursor ? "+" : ""}</strong>
      <button class="dlg__x" type="button" aria-label="关闭" onclick={onclose}>×</button>
    </div>
    <div class="cfiles__bar">
      <div class="seg">
        {#each [["all", "全部"], ["image", "图片"], ["file", "文件"]] as [id, label] (id)}
          <button class="seg__i" class:seg__i--on={filter === id} type="button" onclick={() => (filter = id as Filter)}>{label}</button>
        {/each}
      </div>
      <div class="input-group" style="flex:1 1 0;min-width:0">
        <input class="input" bind:value={q} placeholder="搜文件名" aria-label="搜索文件名" />
        {#if q}
          <button class="search__clear" type="button" aria-label="清空搜索" onclick={() => (q = "")}>×</button>
        {/if}
      </div>
    </div>

    {#if loading && items.length === 0}
      <p class="acct__hint" style="padding:12px" role="status">正在从服务器加载…</p>
    {:else if items.length === 0}
      <p class="acct__hint" style="padding:12px">这个会话还没有文件。发一个附件就会出现在这里。</p>
    {:else if shown.length === 0}
      <p class="acct__hint" style="padding:12px">没有匹配的文件。</p>
    {:else}
      <ul class="cfiles__list">
        {#each shown as r (r.att.file_id)}
          <li class="cfiles__row">
            {#if isImg(r.att) && thumbs[r.att.file_id]}
              <img class="cfiles__ic" src={thumbs[r.att.file_id]!} alt="" loading="lazy" />
            {:else}
              <span class="cfiles__ic cfiles__ic--ph">{ext(r.att.name ?? "")}</span>
            {/if}
            <div class="cfiles__meta">
              <span class="cfiles__name" title={r.att.name}>{r.att.name ?? "文件"}</span>
              <span class="frow__sub">
                {who(r.senderId)} · {when(r.ts)} · {r.att.size ? fileSize(r.att.size) : ""}
              </span>
            </div>
            {#if app.deletedFiles[r.att.file_id]}
              <span class="att__gone">文件已删除</span>
            {:else}
              <button class="link" type="button" onclick={() => app.saveAttachment(r.att.file_id, r.att.name ?? "file", r.att.sha256)}>下载</button>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}

    {#if mode === "server" && nextCursor}
      <div class="cfiles__more" style="padding:0 12px 8px">
        <button class="link" type="button" disabled={loadingMore} onclick={() => void loadMore()}>
          {loadingMore ? "加载中…" : "加载更多"}
        </button>
        {#if moreError}<span class="acct__hint" role="status"> {moreError}</span>{/if}
      </div>
    {/if}

    <p class="acct__hint" style="padding:8px 12px">
      {#if loading}
        正在从服务端加载…
      {:else if mode === "server"}
        在线:来自服务端索引,已加载 {items.length} 个{nextCursor ? ",还有更早的" : ""}。
      {:else if degrade === "old-backend"}
        当前后端不支持按会话列文件,已回退到本机已同步的历史。
      {:else if degrade === "offline"}
        离线:只显示本机已同步的历史;更早的文件可在「云盘」页按文件名搜索。
      {:else if degrade === "nosvc"}
        {app.demo ? "演示模式:只显示本机示例历史。" : "未连接服务:只显示本机已同步的历史。"}
      {:else if degrade === "error"}
        服务端附件列表暂时取不到,已回退到本机已同步的历史。
      {:else}
        只统计本机已同步的历史;更早的文件可在「云盘」页按文件名搜索。
      {/if}
    </p>
  </aside>
{/if}
