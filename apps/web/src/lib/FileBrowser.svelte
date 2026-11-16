<script lang="ts">
  /**
   * FileBrowser.svelte:内置文件浏览器(盘符不可用时的兜底)。
   *
   * 交互对齐资源管理器:面包屑、列排序、多选(Ctrl/Shift)、双击进入、Enter/Backspace/Delete/F2、
   * 拖拽上传、新建文件夹、重命名(MOVE)、删除(DELETE)。
   * 数据来自壳的 `GET /__list`(代理 PROPFIND);写操作直接打到聚合根,由它转发给上游 WebDAV。
   */
  import { fileSize } from "./format.ts";
  import { app } from "./state.svelte.ts";

  let { root, onclose }: { root: string; onclose: () => void } = $props();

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
    loading = true;
    path = p;
    selected = new Set();
    anchor = null;
    try {
      const r = await fetch(`${root}/__list?p=${encodeURIComponent(p)}`);
      const data = (await r.json()) as { entries?: Entry[] };
      entries = data.entries ?? [];
    } catch (e) {
      app.error = e instanceof Error ? e.message : String(e);
      entries = [];
    } finally {
      loading = false;
    }
  }

  $effect(() => {
    void load("/");
  });

  function full(e: Entry): string {
    return `${root}${e.href}`;
  }
  function dirUrl(name: string): string {
    return `${root}${path.replace(/\/$/, "")}/${encodeURIComponent(name)}/`;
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
    if (en.dir) void load(path.replace(/\/$/, "") + "/" + en.name + "/");
    else window.open(full(en), "_blank", "noreferrer");
  }

  function onKey(e: KeyboardEvent): void {
    if (e.key === "Backspace" && renaming === null && newFolder === null) {
      e.preventDefault();
      up();
    } else if (e.key === "Enter") {
      const first = shown.find((x) => selected.has(x.name));
      if (first) open(first);
    } else if (e.key === "Delete") {
      void removeSelected();
    } else if (e.key === "F2") {
      const first = shown.find((x) => selected.has(x.name));
      if (first) startRename(first);
    } else if (e.key === "Escape") {
      selected = new Set();
    }
  }

  function up(): void {
    const parts = path.split("/").filter(Boolean);
    parts.pop();
    void load(parts.length ? "/" + parts.join("/") + "/" : "/");
  }

  async function mkdir(name: string): Promise<void> {
    if (!name.trim()) return;
    const res = await fetch(`${root}${path.replace(/\/$/, "")}/${encodeURIComponent(name.trim())}/`, { method: "MKCOL" });
    if (!res.ok) app.error = `新建文件夹失败:HTTP ${res.status}`;
    newFolder = null;
    await load();
  }

  function startRename(en: Entry): void {
    renaming = en.name;
    renameValue = en.name;
  }

  async function commitRename(oldName: string): Promise<void> {
    const to = renameValue.trim();
    renaming = null;
    if (!to || to === oldName) return;
    const from = `${root}${path.replace(/\/$/, "")}/${encodeURIComponent(oldName)}`;
    const dest = `${root}${path.replace(/\/$/, "")}/${encodeURIComponent(to)}`;
    const res = await fetch(from, { method: "MOVE", headers: { Destination: dest, Overwrite: "F" } });
    if (!res.ok) app.error = `重命名失败:HTTP ${res.status}`;
    await load();
  }

  async function removeSelected(): Promise<void> {
    const names = [...selected];
    if (names.length === 0) return;
    for (const n of names) {
      const res = await fetch(`${root}${path.replace(/\/$/, "")}/${encodeURIComponent(n)}`, { method: "DELETE" });
      if (!res.ok) app.error = `删除 ${n} 失败:HTTP ${res.status}`;
    }
    await load();
  }

  async function uploadFiles(files: FileList | null): Promise<void> {
    if (!files || files.length === 0) return;
    for (const f of Array.from(files)) {
      uploading = { name: f.name, pct: 0 };
      const url = `${root}${path.replace(/\/$/, "")}/${encodeURIComponent(f.name)}`;
      const res = await fetch(url, { method: "PUT", body: f });
      uploading = null;
      if (!res.ok) app.error = `上传 ${f.name} 失败:HTTP ${res.status}`;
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
    for (const e of selectedEntries()) if (!e.dir) window.open(full(e), "_blank", "noreferrer");
  }

  function fmtTime(s?: string): string {
    if (!s) return "—";
    const d = new Date(s);
    if (Number.isNaN(d.getTime())) return "—";
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }
</script>

<div class="fb" tabindex="0" role="application" onkeydown={onKey} aria-label="共享目录浏览器">
  <div class="fb__bar">
    <button class="btn btn--text btn--sm" type="button" onclick={up} title="上一级 (Backspace)">↑ 上一级</button>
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
    <button class="btn btn--sm" type="button" onclick={() => (newFolder = "")}>新建文件夹</button>
    <label class="btn btn--sm" style="cursor:pointer">
      上传
      <input type="file" multiple hidden onchange={(e) => { void uploadFiles(e.currentTarget.files); e.currentTarget.value = ""; }} />
    </label>
    <button class="btn btn--text btn--sm" type="button" disabled={selected.size === 0} onclick={downloadSelected}>下载</button>
    <button class="btn btn--text btn--sm" type="button" disabled={selected.size === 0} onclick={() => {
      const first = shown.find((x) => selected.has(x.name));
      if (first) startRename(first);
    }}>重命名</button>
    <button class="btn btn--text btn--sm" type="button" disabled={selected.size === 0} onclick={removeSelected}>删除</button>
    <span class="fb__spacer"></span>
    <span class="frow__sub">{loading ? "读取中…" : `共 ${shown.length} 项`}{selected.size ? ` · 选中 ${selected.size}` : ""}</span>
    <button class="btn btn--text btn--sm" type="button" onclick={onclose}>关闭</button>
  </div>

  {#if uploading}
    <div class="progress" role="status"><div class="progress__row"><span class="progress__name">上传 {uploading.name}</span></div></div>
  {/if}

  <div
    class="fb__body"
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
      <ul class="fb__list">
        {#each shown as en (en.name)}
          <li
            class="fb__row"
            class:fb__row--on={selected.has(en.name)}
            ondblclick={() => open(en)}
            onclick={(e) => onClick(e, en)}
            role="option"
            aria-selected={selected.has(en.name)}
          >
            <span class="fb__col fb__col--name">
              <span class="fb__icon">{en.dir ? "📁" : "📄"}</span>
              {#if renaming === en.name}
                <!-- svelte-ignore a11y_autofocus -->
                <input
                  class="input"
                  autofocus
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
          </li>
        {/each}
      </ul>
    {/if}

    {#if newFolder !== null}
      <div class="fb__new">
        <input
          class="input"
          autofocus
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
