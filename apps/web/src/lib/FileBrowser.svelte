<script lang="ts">
  /**
   * FileBrowser.svelte:内置文件浏览器(盘符不可用时的兜底)。
   *
   * 交互对齐资源管理器:面包屑、列排序、多选(Ctrl/Shift)、双击进入、Enter/Backspace/Delete/F2、
   * 拖拽上传、新建文件夹、重命名(MOVE)、删除(DELETE)。
   * 数据来自壳的 `GET /__list`(代理 PROPFIND);写操作直接打到聚合根,由它转发给上游 WebDAV。
   */
  import { fileSize } from "./format.ts";
  import { androidSaver, saveStreamAndroid } from "./android-save.ts";
  import { app } from "./state.svelte.ts";

  let { root, onclose }: { root: string; onclose: () => void } = $props();

  let mountTokenPromise: Promise<string> | null = null;
  async function mountHeaders(extra: Record<string, string> = {}): Promise<Record<string, string>> {
    const fn = (globalThis as unknown as { go?: { main?: { App?: { MountToken?: () => Promise<string> } } } }).go?.main?.App?.MountToken;
    if (typeof fn !== "function") return extra;
    if (!mountTokenPromise) mountTokenPromise = fn().catch(() => "");
    const tok = await mountTokenPromise;
    return tok ? { ...extra, "X-Imtree-Mount-Token": tok } : extra;
  }

  type Entry = { name: string; dir: boolean; size: number; href: string; mtime?: string };

  let path = $state("/");
  let entries = $state<Entry[]>([]);
  let loading = $state(false);
  let selected = $state<Set<string>>(new Set());
  let anchor = $state<string | null>(null);
  let sortKey = $state<"name" | "mtime" | "size">("name");
  let sortAsc = $state(true);
  let filter = $state("");
  let renaming = $state<string | null>(null);
  let renameValue = $state("");
  let newFolder = $state<string | null>(null);
  let dropping = $state(false);
  let uploading = $state<{ name: string; pct: number } | null>(null);
  let confirmDelete = $state(false);
  let loadSeq = 0;
  /** 聚合根只列挂载点,不能写:进入某个共享目录后才允许上传/新建/重命名/删除。 */
  const atRoot = $derived(path === "/");

  function focusOnMount(node: HTMLInputElement): void {
    node.focus();
    node.select?.();
  }

  const crumbs = $derived(
    path
      .split("/")
      .filter(Boolean)
      .map((seg, i, all) => ({ name: seg, path: "/" + all.slice(0, i + 1).join("/") + "/" })),
  );

  const shown = $derived.by(() => {
    const q = filter.trim().toLowerCase();
    const list = entries.filter((e) => !q || e.name.toLowerCase().includes(q));
    list.sort((a, b) => {
      if (a.dir !== b.dir) return a.dir ? -1 : 1; // 目录始终在前
      let r = 0;
      if (sortKey === "name") r = a.name.localeCompare(b.name);
      else if (sortKey === "size") r = a.size - b.size;
      else r = (a.mtime ?? "").localeCompare(b.mtime ?? "");
      return sortAsc ? r : -r;
    });
    return list;
  });

  async function load(p = path): Promise<void> {
    const seq = ++loadSeq;
    loading = true;
    path = p;
    selected = new Set();
    anchor = null;
    confirmDelete = false;
    try {
      const r = await fetch(`${root}/__list?p=${encodeURIComponent(p)}`, { headers: await mountHeaders() });
      if (!r.ok) throw new Error(`读取目录失败:HTTP ${r.status}`);
      const data = (await r.json()) as { entries?: Entry[] };
      if (seq !== loadSeq) return;
      entries = data.entries ?? [];
    } catch (e) {
      if (seq !== loadSeq) return;
      app.error = e instanceof Error ? e.message : String(e);
      entries = [];
    } finally {
      if (seq === loadSeq) loading = false;
    }
  }

  $effect(() => {
    void load("/");
  });

  function full(e: Entry): string {
    return `${root}${e.href}`;
  }
  function toggleSort(k: typeof sortKey): void {
    if (sortKey === k) sortAsc = !sortAsc;
    else {
      sortKey = k;
      sortAsc = true;
    }
  }

  function onClick(e: MouseEvent, en: Entry): void {
    const multi = e.ctrlKey || e.metaKey;
    const range = e.shiftKey && anchor;
    if (range) {
      const names = shown.map((x) => x.name);
      const a = names.indexOf(anchor!);
      const b = names.indexOf(en.name);
      const [lo, hi] = a < b ? [a, b] : [b, a];
      selected = new Set(names.slice(lo, hi + 1));
    } else if (multi) {
      const next = new Set(selected);
      if (next.has(en.name)) next.delete(en.name);
      else next.add(en.name);
      selected = next;
      anchor = en.name;
    } else {
      selected = new Set([en.name]);
      anchor = en.name;
    }
  }

  function open(en: Entry): void {
    // 用 href 而不是 path+name:href 里带挂载前缀(/docs/…),自己拼会把前缀弄丢
    if (en.dir) void load(en.href.replace(/\/$/, "") + "/");
    else void downloadEntry(en);
  }

  /** 下载:fetch 成 Blob 再触发保存(WebView/Android 下 window.open 不可靠);大文件优先流式写盘。 */
  async function downloadEntry(en: Entry): Promise<void> {
    try {
      const res = await fetch(full(en), { headers: await mountHeaders() });
      if (!res.ok) throw new Error(`下载 ${en.name} 失败:HTTP ${res.status}`);
      if (androidSaver()) {
        const saved = await saveStreamAndroid(res, en.name);
        if (saved !== null) {
          app.notice = `已保存到 ${saved}`;
          return;
        }
      }
      const total = Number(res.headers.get("content-length") ?? 0);
      const picker = (globalThis as { showSaveFilePicker?: (o: unknown) => Promise<FileSystemFileHandle> }).showSaveFilePicker;
      if (picker && total > 50 * 1024 * 1024 && res.body) {
        const handle = await picker({ suggestedName: en.name });
        const writable = await handle.createWritable();
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) await writable.write(value);
        }
        await writable.close();
        return;
      }
      const blob = await res.blob();
      const safeBlob = new Blob([blob], { type: "application/octet-stream" });
      const url = URL.createObjectURL(safeBlob);
      const a = document.createElement("a");
      a.href = url;
      a.download = en.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch (e) {
      app.error = e instanceof Error ? e.message : String(e);
    }
  }

  function onKey(e: KeyboardEvent): void {
    if (e.isComposing || document.querySelector("dialog[open]")) return;
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
    if (e.key === "Backspace" && renaming === null && newFolder === null) {
      e.preventDefault();
      if (!atRoot) up();
    } else if (e.key === "Enter") {
      const first = shown.find((x) => selected.has(x.name));
      if (first) open(first);
    } else if (e.key === "Delete") {
      if (!atRoot && selected.size > 0) confirmDelete = true;
    } else if (e.key === "F2") {
      const first = shown.find((x) => selected.has(x.name));
      if (first && !atRoot) startRename(first);
    } else if (e.key === "Escape") {
      selected = new Set();
      confirmDelete = false;
    }
  }

  function up(): void {
    const parts = path.split("/").filter(Boolean);
    parts.pop();
    void load(parts.length ? "/" + parts.join("/") + "/" : "/");
  }

  async function mkdir(name: string): Promise<void> {
    if (!name.trim() || atRoot) return;
    try {
      const res = await fetch(`${root}${path.replace(/\/$/, "")}/${encodeURIComponent(name.trim())}/`, {
        method: "MKCOL",
        headers: await mountHeaders(),
      });
      if (!res.ok) app.error = `新建文件夹失败:HTTP ${res.status}`;
    } catch (e) {
      app.error = `新建文件夹失败:${e instanceof Error ? e.message : String(e)}`;
    }
    newFolder = null;
    await load();
  }

  function startRename(en: Entry): void {
    renaming = en.name;
    renameValue = en.name;
  }

  async function commitRename(oldName: string): Promise<void> {
    if (renaming !== oldName) return; // Enter 之后 blur 会再触发一次
    const to = renameValue.trim();
    renaming = null;
    if (!to || to === oldName) return;
    try {
      const from = `${root}${path.replace(/\/$/, "")}/${encodeURIComponent(oldName)}`;
      const dest = `${root}${path.replace(/\/$/, "")}/${encodeURIComponent(to)}`;
      const res = await fetch(from, {
        method: "MOVE",
        headers: await mountHeaders({ Destination: dest, Overwrite: "F" }),
      });
      if (!res.ok) app.error = `重命名失败:HTTP ${res.status}`;
    } catch (e) {
      app.error = `重命名失败:${e instanceof Error ? e.message : String(e)}`;
    }
    await load();
  }

  async function removeSelected(): Promise<void> {
    confirmDelete = false;
    if (atRoot) return;
    const names = [...selected];
    if (names.length === 0) return;
    for (const n of names) {
      try {
        const res = await fetch(`${root}${path.replace(/\/$/, "")}/${encodeURIComponent(n)}`, {
          method: "DELETE",
          headers: await mountHeaders(),
        });
        if (!res.ok) app.error = `删除 ${n} 失败:HTTP ${res.status}`;
      } catch (e) {
        app.error = `删除 ${n} 失败:${e instanceof Error ? e.message : String(e)}`;
      }
    }
    await load();
  }

  async function uploadFiles(files: FileList | null): Promise<void> {
    if (!files || files.length === 0) return;
    if (atRoot) {
      app.error = "请先双击进入某个共享目录再上传。";
      return;
    }
    try {
      for (const f of Array.from(files)) {
        uploading = { name: f.name, pct: 0 };
        try {
          const url = `${root}${path.replace(/\/$/, "")}/${encodeURIComponent(f.name)}`;
          const res = await fetch(url, { method: "PUT", body: f, headers: await mountHeaders() });
          if (!res.ok) app.error = `上传 ${f.name} 失败:HTTP ${res.status}`;
        } catch (e) {
          app.error = `上传 ${f.name} 失败:${e instanceof Error ? e.message : String(e)}`;
        }
      }
    } finally {
      uploading = null;
    }
    await load();
  }

  function onDrop(e: DragEvent): void {
    e.preventDefault();
    dropping = false;
    void uploadFiles(e.dataTransfer?.files ?? null);
  }

  function selectedEntries(): Entry[] {
    return shown.filter((x) => selected.has(x.name));
  }

  function downloadSelected(): void {
    for (const e of selectedEntries()) if (!e.dir) void downloadEntry(e);
  }

  function fmtTime(s?: string): string {
    if (!s) return "—";
    const d = new Date(s);
    if (Number.isNaN(d.getTime())) return "—";
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }
</script>

<svelte:window onkeydown={onKey} />

<div class="fb" aria-label="共享目录浏览器">
  <div class="fb__bar">
    <button class="btn btn--text btn--sm" type="button" onclick={up} disabled={atRoot} title="上一级 (Backspace)">↑ 上一级</button>
    <button class="btn btn--text btn--sm" type="button" onclick={() => load()} title="刷新">刷新</button>
    <nav class="fb__crumbs" aria-label="路径">
      <button class="link" type="button" onclick={() => load("/")}>根</button>
      {#each crumbs as c (c.path)}
        <span class="fb__sep">/</span>
        <button class="link" type="button" onclick={() => load(c.path)}>{c.name}</button>
      {/each}
    </nav>
    <input class="input fb__filter" bind:value={filter} placeholder="筛选当前目录" aria-label="筛选" />
  </div>

  <div class="fb__bar">
    <button class="btn btn--sm" type="button" disabled={atRoot} onclick={() => (newFolder = "")}>新建文件夹</button>
    <label class="btn btn--sm" style={atRoot ? "opacity:.5;pointer-events:none;line-height:1" : "cursor:pointer;line-height:1"}>
      <span>上传</span>
      <input type="file" multiple hidden disabled={atRoot} onchange={(e) => { void uploadFiles(e.currentTarget.files); e.currentTarget.value = ""; }} />
    </label>
    <button class="btn btn--text btn--sm" type="button" disabled={selected.size === 0} onclick={downloadSelected}>下载</button>
    <button class="btn btn--text btn--sm" type="button" disabled={selected.size === 0 || atRoot} onclick={() => {
      const first = shown.find((x) => selected.has(x.name));
      if (first) startRename(first);
    }}>重命名</button>
    {#if confirmDelete}
      <button class="btn btn--text btn--sm link--danger" type="button" onclick={removeSelected}>确认删除 ({selected.size})</button>
      <button class="btn btn--text btn--sm" type="button" onclick={() => (confirmDelete = false)}>取消</button>
    {:else}
      <button class="btn btn--text btn--sm" type="button" disabled={selected.size === 0 || atRoot} onclick={() => (confirmDelete = true)}>删除</button>
    {/if}
    <span class="fb__spacer"></span>
    <span class="frow__sub">{loading ? "读取中…" : `共 ${shown.length} 项`}{selected.size ? ` · 选中 ${selected.size}` : ""}</span>
    <button class="btn btn--text btn--sm" type="button" onclick={onclose}>返回云盘</button>
  </div>

  {#if atRoot}
    <p class="acct__hint" style="padding:6px 12px 0">这里是共享目录总览,双击进入某个目录后才能上传/新建/删除。</p>
  {/if}

  {#if uploading}
    <div class="progress" role="status"><div class="progress__row"><span class="progress__name">上传 {uploading.name}</span></div></div>
  {/if}

  <div
    class="fb__body"
    role="region"
    aria-label="目录内容区域"
    class:fb__body--drop={dropping}
    ondragover={(e) => { e.preventDefault(); dropping = true; }}
    ondragleave={() => (dropping = false)}
    ondrop={onDrop}
  >
    <div class="fb__head">
      <button class="fb__col fb__col--name" type="button" onclick={() => toggleSort("name")}>
        名称{sortKey === "name" ? (sortAsc ? " ↑" : " ↓") : ""}
      </button>
      <button class="fb__col fb__col--time" type="button" onclick={() => toggleSort("mtime")}>
        修改时间{sortKey === "mtime" ? (sortAsc ? " ↑" : " ↓") : ""}
      </button>
      <button class="fb__col fb__col--size" type="button" onclick={() => toggleSort("size")}>
        大小{sortKey === "size" ? (sortAsc ? " ↑" : " ↓") : ""}
      </button>
    </div>

    {#if shown.length === 0 && !loading}
      <p class="acct__hint" style="padding:16px">
        这个目录是空的,或上游不支持 WebDAV 列目录。可以直接把文件拖进来上传。
      </p>
    {:else}
      <ul class="fb__list" role="listbox" aria-label="文件列表">
        {#each shown as en (en.name)}
          <li
            class="fb__row"
            class:fb__row--on={selected.has(en.name)}
            ondblclick={() => open(en)}
            onclick={(e) => onClick(e, en)}
            role="option"
            tabindex="0"
            aria-selected={selected.has(en.name)}
            onkeydown={(e) => {
              if (e.target !== e.currentTarget) return;
              if (e.key === " ") {
                e.preventDefault();
                onClick(new MouseEvent("click", { ctrlKey: true }), en);
              }
            }}
          >
            <span class="fb__col fb__col--name">
              <span class="fb__icon" aria-hidden="true">
                {#if en.dir}
                  <svg width="15" height="15" viewBox="0 0 15 15" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round">
                    <path d="M1.75 3.5c0-.41.34-.75.75-.75h3.1c.2 0 .39.08.53.22l1.04 1.03h5.33c.41 0 .75.34.75.75v6.25c0 .41-.34.75-.75.75H2.5a.75.75 0 0 1-.75-.75V3.5Z" />
                  </svg>
                {:else}
                  <svg width="15" height="15" viewBox="0 0 15 15" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M3.25 1.75h5.2l3.3 3.3v8.2H3.25V1.75Z" />
                    <path d="M8.45 1.75v3.3h3.3" />
                  </svg>
                {/if}
              </span>
              {#if renaming === en.name}
                <input
                  class="input"
                  use:focusOnMount
                  bind:value={renameValue}
                  onclick={(e) => e.stopPropagation()}
                  onkeydown={(e) => {
                    if (e.key === "Enter") void commitRename(en.name);
                    if (e.key === "Escape") renaming = null;
                  }}
                  onblur={() => void commitRename(en.name)}
                />
              {:else}
                <span class="fb__name" title={en.name}>{en.name}</span>
              {/if}
            </span>
            <span class="fb__col fb__col--time frow__sub">{en.dir ? "—" : fmtTime(en.mtime)}</span>
            <span class="fb__col fb__col--size frow__sub">{en.dir ? "" : fileSize(en.size)}</span>
            <span class="fb__act">
              <button
                class="link"
                type="button"
                onclick={(e) => { e.stopPropagation(); open(en); }}
                ondblclick={(e) => e.stopPropagation()}
                aria-label={en.dir ? `进入 ${en.name}` : `下载 ${en.name}`}
              >{en.dir ? "进入" : "下载"}</button>
            </span>
          </li>
        {/each}
      </ul>
    {/if}

    {#if newFolder !== null}
      <div class="fb__new">
        <input
          class="input"
          use:focusOnMount
          placeholder="新文件夹名"
          bind:value={newFolder}
          onkeydown={(e) => {
            if (e.key === "Enter") void mkdir(newFolder!);
            if (e.key === "Escape") newFolder = null;
          }}
        />
        <button class="btn btn--sm" type="button" onclick={() => mkdir(newFolder!)}>创建</button>
        <button class="btn btn--text btn--sm" type="button" onclick={() => (newFolder = null)}>取消</button>
      </div>
    {/if}
  </div>
</div>
