<script lang="ts">
  /**
   * FilesPane.svelte:云盘页(真链)。列表来自 `GET /files`,上传走 FileUploader
   * (流式哈希 + 分片 + 断点续传),下载走带 Bearer 的 Blob。
   * 演示模式没有后端 → 明确说明,不假装有文件。
   */
  import { app } from "./state.svelte.ts";
  import { buildMountSpecs } from "./stores/errors.ts";
  import { demoCloudFiles, demoShares } from "./demo.ts";
  import { demoOnly } from "./demoFlag.ts";
  import { fileSize } from "./format.ts";
  import { blobUrls } from "./blobs.ts";
  import FileBrowser from "./FileBrowser.svelte";
  import Dialog from "./Dialog.svelte";

  let input: HTMLInputElement | undefined = $state();
  let q = $state("");
  /** 两个页签:我的云盘 / 共享目录(共享目录就是内置文件浏览器,不需要挂盘符)。 */
  const tab = $derived(app.filesTab);
  let mountNeedsEngine = $state(false);
  let confirmDelId = $state<string | null>(null);
  let sendFile = $state<(typeof app.cloud)[number] | null>(null);
  let sendBusy = $state(false);
  let mountRoot = $state("");
  let mountBusy = $state(false);
  let mountErr = $state<string | null>(null);
  let dropping = $state(false);
  let driveBusy = $state(false);
  const DRIVE_LETTERS = Array.from({ length: 23 }, (_, i) => `${String.fromCharCode(68 + i)}:`);
  const savedDrive = localStorage.getItem("imtree.mountDrive") || "W:";
  let driveLetter = $state(DRIVE_LETTERS.includes(savedDrive) ? savedDrive : "W:");
  function setDrive(v: string): void {
    if (!DRIVE_LETTERS.includes(v)) return;
    driveLetter = v;
    localStorage.setItem("imtree.mountDrive", v);
  }
  let autoMount = $state(localStorage.getItem("imtree.automount") !== "0");
  function setAutoMount(v: boolean): void {
    autoMount = v;
    localStorage.setItem("imtree.automount", v ? "1" : "0");
  }
  let mountedServiceIds: string[] = [];

  type ShellApi = {
    MapService(serviceId: string, port: number): Promise<string>;
    UnmapService?(serviceId: string): Promise<void>;
    StartMount(specs: Array<{ prefix: string; upstream: string }>): Promise<string>;
    StopMount?(): Promise<void>;
    MountDrive?(drive: string): Promise<void>;
    UnmountDrive?(drive: string): Promise<void>;
    WebClientReady?(): Promise<boolean>;
  };
  const shell = $derived((globalThis as unknown as { go?: { main?: { App?: ShellApi } } }).go?.main?.App);

  const canBrowseShared = $derived(typeof shell?.StartMount === "function" && typeof shell?.MapService === "function");
  const canMountDrive = $derived(typeof shell?.MountDrive === "function" && typeof shell?.StartMount === "function");
  const quotaPct = $derived.by(() => {
    const st = app.storage;
    if (!st || st.quotaBytes <= 0) return 0;
    return Math.min(100, Math.round((st.usedBytes / st.quotaBytes) * 100));
  });
  const maxFileLabel = $derived(
    app.storage?.maxFileBytes ? fileSize(app.storage.maxFileBytes) : "100 MiB",
  );
  /** 管理员把配额设为 0 = 禁止上传（后端 initiate 会 507）；界面要显式说明而不是隐藏配额条。 */
  const quotaBlocked = $derived(Boolean(app.storage && app.storage.quotaBytes === 0 && !app.demo));

  /** 打开「共享目录」页签:把所有可见目录聚合到一个本地根(按需映射上游),交给文件浏览器。 */
  async function openShared(): Promise<void> {
    app.filesTab = "shared";
    if (mountRoot || mountBusy) return;
    mountErr = null;
    mountNeedsEngine = false;
    if (!canBrowseShared) {
      mountErr = "共享目录浏览需要桌面端或手机端(网页不直连局域网资源)。";
      return;
    }
    mountBusy = true;
    try {
      if (!app.demo && (app.shares.length === 0 || app.services.length === 0)) await app.loadServiceData();
      const { specs } = await buildMountSpecs(app.shares, app.services, (sid) => shell.MapService(sid, 0));
      if (specs.length === 0) {
        mountErr = "没有可浏览的共享目录:需要节点注册 `share:<node>:<name>` 或 `<node>:webdav` 服务,且目录对你有可见性。";
        return;
      }
      mountRoot = await shell.StartMount(specs);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/引擎未运行|未启动|not running/i.test(msg)) {
        mountNeedsEngine = true;
        mountErr = "本机引擎还没有启动,共享目录需要经引擎转发。";
      } else {
        mountErr = msg;
      }
    } finally {
      mountBusy = false;
    }
  }

  function retryShared(): void {
    mountErr = null;
    mountNeedsEngine = false;
    void openShared();
  }

  function goEngine(): void {
    app.servicesTab = "device";
    app.screen = "services";
  }

  function convName(id: string): string {
    const hit = app.convs.find((c) => c.id === id);
    if (hit) return hit.name || "未命名群";
    return id.length > 8 ? `${id.slice(0, 8)}…` : id;
  }

  async function mountAllDrive(): Promise<void> {
    if (!shell || !shell.MountDrive) return;
    app.error = null;
    driveBusy = true;
    try {
      if (app.services.length === 0) await app.loadServiceData();
      const { specs, missing, mappedServiceIds } = await buildMountSpecs(
        app.shares,
        app.services,
        (sid) => shell.MapService(sid, 0),
      );
      mountedServiceIds = mappedServiceIds;
      if (specs.length === 0) {
        app.error = missing.length
          ? `这些目录所在节点没有注册 WebDAV 服务：${missing.join("、")}`
          : "没有可挂载的共享目录。";
        return;
      }
      mountRoot = await shell.StartMount(specs);
      const ready = autoMount && shell.WebClientReady ? await shell.WebClientReady() : false;
      if (ready) {
        try {
          await shell.MountDrive(driveLetter);
          app.notice = `已挂到 ${driveLetter}（聚合了 ${specs.length} 个目录）`;
          return;
        } catch (e) {
          app.notice = `挂盘符失败（${e instanceof Error ? e.message : String(e)}），已切换到内置浏览。`;
        }
      } else {
        app.notice = autoMount ? "WebClient 未运行（不触发 UAC），已使用内置浏览。" : "已使用内置浏览。";
      }
    } catch (e) {
      app.error = e instanceof Error ? e.message : String(e);
    } finally {
      driveBusy = false;
    }
  }

  async function unmountAllDrive(): Promise<void> {
    if (!shell) return;
    driveBusy = true;
    try {
      await shell.UnmountDrive?.(driveLetter).catch(() => {});
      await shell.StopMount?.().catch(() => {});
      mountRoot = "";
      for (const sid of mountedServiceIds) {
        await shell.UnmapService?.(sid).catch(() => {});
      }
      mountedServiceIds = [];
      app.notice = `已断开 ${driveLetter} 并停止共享挂载。`;
    } catch (e) {
      app.error = e instanceof Error ? e.message : String(e);
    } finally {
      driveBusy = false;
    }
  }

  async function confirmSendToConv(convId: string): Promise<void> {
    if (!sendFile || sendBusy) return;
    sendBusy = true;
    const ok = await app.sendCloudFile(convId, sendFile);
    sendBusy = false;
    if (ok) sendFile = null;
  }

  // 打开共享目录页签时顺便拉取目录列表
  $effect(() => {
    if (!app.demo && app.screen === "files" && app.filesTab === "shared" && app.connection === "online") {
      void app.loadServiceData();
    }
  });

  // 从别处(如「我的」页回退)把页签切到 shared 时也要自动准备
  $effect(() => {
    if (app.filesTab === "shared" && app.screen === "files" && !mountRoot && !mountBusy && !mountErr) void openShared();
  });
  let kind = $state<"all" | "image" | "file">("all");

  /** 搜索 + 类型过滤(云端文件可能很多,列表要能收窄)。 */
  const shown = $derived.by(() => {
    const key = q.trim().toLowerCase();
    return app.cloud.filter((f) => {
      const img = f.mime.startsWith("image/");
      if (kind === "image" && !img) return false;
      if (kind === "file" && img) return false;
      return !key || f.name.toLowerCase().includes(key);
    });
  });
  let thumbs = $state<Record<string, string | null | undefined>>({});
  type CloudFile = (typeof app.cloud)[number];
  let preview = $state<CloudFile | null>(null);
  let previewUrl = $state<string | null>(null);
  let previewEl: HTMLDialogElement | undefined = $state();

  $effect(() => {
    // 等连接真的上线再拉:登录刚提交时壳已经渲染,这时还没有 access token,
    // 早退一步就是"文件页一直空着/报未鉴权"(实测踩过)。上线后依赖变化会自动重跑。
    if (!app.demo && app.screen === "files" && app.connection === "online") void app.loadFiles();
  });

  $effect(() => {
    for (const f of app.cloud) {
      if (thumbs[f.id] === undefined) {
        thumbs[f.id] = null;
        if (f.mime.startsWith("image/")) void blobUrls.thumb(f.id, 256).then((u) => (thumbs[f.id] = u));
      }
    }
  });

  $effect(() => {
    if (!preview) {
      previewUrl = null;
      return;
    }
    const id = preview.id;
    previewUrl = null;
    void blobUrls.thumb(id, 1024).then((u) => {
      if (preview?.id === id) previewUrl = u;
    });
  });

  function openPreview(f: CloudFile): void {
    if (!thumbs[f.id]) return;
    preview = f;
    previewEl?.showModal();
  }

  function closePreview(): void {
    previewEl?.close();
    preview = null;
  }

  async function onCloudDrop(e: DragEvent): Promise<void> {
    if (tab !== "cloud" || app.demo) return;
    e.preventDefault();
    dropping = false;
    const file = e.dataTransfer?.files?.[0];
    if (file) await app.uploadToCloud(file);
  }

  function pick(): void {
    if (quotaBlocked) {
      app.error = "管理员已将你的云盘配额设为 0（禁止上传）。";
      return;
    }
    input?.click();
  }

  async function onPick(e: Event): Promise<void> {
    const el = e.currentTarget as HTMLInputElement;
    const f = el.files?.[0];
    el.value = "";
    if (f) await app.uploadToCloud(f);
  }

  /** 占位图标显示扩展名(比首字母有信息量)。 */
  function ext(name: string): string {
    const i = name.lastIndexOf(".");
    return i > 0 ? name.slice(i + 1, i + 5).toUpperCase() : "FILE";
  }

  function pct(): number {
    const u = app.uploading;
    if (!u || u.total <= 0) return 0;
    return Math.min(100, Math.round((u.done / u.total) * 100));
  }
  const demoFiles = $derived(demoCloudFiles());
  const demoShareList = $derived(demoShares());
</script>

<div
  class="files"
  role="region"
  aria-label="云盘文件"
  class:files--drop={dropping && tab === "cloud" && !app.demo}
  ondragover={(e) => {
    if (tab !== "cloud" || app.demo) return;
    e.preventDefault();
    dropping = true;
  }}
  ondragleave={() => {
    if (tab === "cloud" && !app.demo) dropping = false;
  }}
  ondrop={onCloudDrop}
>
  <div class="files__head">
    <div class="seg files__tabs" role="tablist">
      <button class="seg__i" class:seg__i--on={tab === "cloud"} type="button" role="tab" aria-selected={tab === "cloud"} onclick={() => (app.filesTab = "cloud")}>我的云盘</button>
      <button class="seg__i" class:seg__i--on={tab === "shared"} type="button" role="tab" aria-selected={tab === "shared"} onclick={openShared}>共享目录</button>
    </div>
    {#if tab === "cloud" && !app.demo}
      <button class="btn btn--sm" type="button" disabled={quotaBlocked} title={quotaBlocked ? "管理员已将配额设为 0（禁止上传）" : ""} onclick={pick}>上传文件</button>
    {/if}
    <input
      bind:this={input}
      type="file"
      hidden
      onchange={onPick}
      aria-label="选择要上传到云盘的文件"
    />
  </div>

  {#if tab === "shared"}
    {#if app.demo}
      <section class="acct__block" style="margin-bottom:12px">
        <strong style="font-size:14px">示例共享目录（{demoShareList.length}）</strong>
        <p class="acct__hint">离线演示只读数据；登录真实服务器并打开桌面端/手机端后可浏览与挂载。</p>
        <ul class="flist" style="margin-top:8px">
          {#each demoShareList as s (s.id)}
            <li class="frow">
              <div class="frow__ic" aria-hidden="true">目</div>
              <div class="frow__meta">
                <span class="frow__name">{s.name} <span class="frow__sub">{s.node}</span></span>
                <span class="frow__sub">{s.path} · {s.reason === "owner" ? "我的目录" : "群共享"}</span>
              </div>
              <div class="frow__act"><span class="frow__sub">演示</span></div>
            </li>
          {/each}
        </ul>
      </section>
    {:else}
      <section class="acct__block" style="margin-bottom:12px">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
          <strong style="font-size:14px">共享目录（{app.shares.length}）</strong>
          <button class="link" type="button" onclick={() => void app.loadServiceData()}>刷新</button>
        </div>
        {#if canMountDrive && app.shares.length > 0}
          <div class="acct__form" style="margin-top:6px">
            <select
              class="input"
              style="width:74px"
              aria-label="挂载盘符"
              value={driveLetter}
              onchange={(e) => setDrive((e.currentTarget as HTMLSelectElement).value)}
            >
              {#each DRIVE_LETTERS as dl (dl)}
                <option value={dl}>{dl}</option>
              {/each}
            </select>
            <button class="btn btn--sm" type="button" disabled={driveBusy} onclick={mountAllDrive}>全部挂到 {driveLetter}</button>
            <button class="btn btn--text btn--sm" type="button" disabled={driveBusy} onclick={unmountAllDrive}>断开 {driveLetter}</button>
            <label class="frow__sub" style="display:flex;gap:6px;align-items:center">
              <input type="checkbox" checked={autoMount} onchange={(e) => setAutoMount((e.currentTarget as HTMLInputElement).checked)} />
              自动尝试挂盘符（失败不弹 UAC）
            </label>
          </div>
        {/if}
        {#if app.shares.length > 0}
          <ul class="flist" style="margin-top:8px">
            {#each app.shares as s (s.id)}
              <li class="frow" class:frow--dim={!s.online}>
                <div class="frow__ic" aria-hidden="true">目</div>
                <div class="frow__meta">
                  <span class="frow__name">{s.name} <span class="frow__sub">{s.node}</span></span>
                  <span class="frow__sub">
                    {s.path}
                    {#if s.reason === "owner"} · 我的目录{#if s.bindConv} · 挂在「{convName(s.bindConv)}」{/if}
                    {:else if s.reason === "bind_conv"} · 挂在「{convName(s.bindConv)}」
                    {:else if s.reason === "grant"} · 授权可见
                    {:else} · 公共目录{/if}
                    {#if !s.online} · 节点离线{/if}
                  </span>
                </div>
                <div class="frow__act">
                  {#if s.reason === "owner" || app.isAdmin}
                    <button
                      class="link"
                      type="button"
                      onclick={() =>
                        app.openShareDialog({
                          kind: "share",
                          id: s.id,
                          name: s.name,
                          bindConv: s.bindConv,
                          canGrant: true,
                          canTempForward: false,
                        })}
                    >分享</button>
                  {/if}
                </div>
              </li>
            {/each}
          </ul>
        {:else}
          <p class="acct__hint">还没有可见的共享目录，可在「服务 → 本机设备」中添加。</p>
        {/if}
      </section>
    {/if}
    {#if mountErr}
      <p class="acct__hint">{mountErr}</p>
      {#if shell && canBrowseShared}
        <div class="acct__form">
          {#if mountNeedsEngine}<button class="btn btn--sm" type="button" onclick={goEngine}>前往本机设备启动引擎</button>{/if}
          <button class="btn btn--text btn--sm" type="button" onclick={retryShared}>重试</button>
        </div>
      {/if}
    {:else if mountBusy || !mountRoot}
      <p class="acct__hint">正在准备共享目录…</p>
    {:else}
      <FileBrowser root={mountRoot} onclose={() => (app.filesTab = "cloud")} />
    {/if}
  {:else}
  {#if !app.demo && app.storage}
    <div class="quota" style="margin-bottom:10px;padding:10px 12px;border:1px solid var(--border);border-radius:var(--radius-control);background:var(--surface)">
      <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:{app.storage.quotaBytes > 0 ? "6px" : "0"}">
        <span class="frow__sub">云盘配额</span>
        {#if app.storage.quotaBytes > 0}
          <span class="num">{fileSize(app.storage.usedBytes)} / {fileSize(app.storage.quotaBytes)}（{quotaPct}%）</span>
        {:else}
          <span class="num" style="color:var(--negative)">0（管理员已禁止上传）</span>
        {/if}
      </div>
      {#if app.storage.quotaBytes > 0}
        <div class="progress__bar">
          <i style={`width:${quotaPct}%;${quotaPct >= 90 ? "background:var(--negative)" : quotaPct >= 75 ? "background:var(--warn)" : ""}`}></i>
        </div>
      {/if}
    </div>
  {/if}
  <div class="files__bar">
    <div style="display:flex;align-items:center;gap:2px">
      <input class="input" bind:value={q} placeholder="搜文件名" aria-label="搜索云盘文件" style="max-width:220px" />
      {#if q}
        <button class="search__clear" type="button" onclick={() => (q = "")} aria-label="清除搜索">×</button>
      {/if}
    </div>
    <div class="seg">
      {#each [["all", "全部"], ["image", "图片"], ["file", "文件"]] as [id, label] (id)}
        <button class="seg__i" class:seg__i--on={kind === id} type="button" onclick={() => (kind = id as typeof kind)}>{label}</button>
      {/each}
    </div>
    <p class="files__hint">
      单文件上限 {maxFileLabel}；更大文件请走共享目录。主动上传到云盘的文件会常驻保留（计入个人配额）。
    </p>
  </div>

  {#if app.uploading}
    <div class="progress" role="status">
      <div class="progress__row">
        <span class="progress__name">{app.uploading.name}</span>
        <span class="progress__pct">
          {app.uploading.phase === "hash" ? "准备(算指纹)" : app.uploading.phase === "chunk" ? "上传分片" : "校验"}
          {pct()}%
        </span>
      </div>
      <div class="progress__bar"><i style={`width:${pct()}%`}></i></div>
    </div>
  {/if}

  {#if app.demo}
    <p class="files__hint" style="margin-bottom:8px">离线演示示例（只读）· {demoFiles.length} 个示例文件</p>
    <ul class="flist flist--table">
      <li class="frow frow--head" aria-hidden="true">
        <span></span>
        <span>名称</span>
        <span>大小</span>
        <span>状态</span>
        <span></span>
      </li>
      {#each demoFiles as f (f.id)}
        <li class="frow">
          <div class="frow__ic" aria-hidden="true">{ext(f.name)}</div>
          <div class="frow__meta">
            <span class="frow__name" title={f.name}>{f.name}</span>
            <span class="frow__mobile-sub">{fileSize(f.size)} · {f.state === "linked" ? "已在会话里" : "云盘常驻"}</span>
          </div>
          <span class="frow__size num">{fileSize(f.size)}</span>
          <span class="frow__state">{f.state === "linked" ? "已在会话里" : "云盘常驻"}</span>
          <div class="frow__act"><span class="frow__sub">演示</span></div>
        </li>
      {/each}
    </ul>
    <div style="margin-top:12px">
      {#if demoOnly()}
        <span class="frow__sub">这是公开演示站：纯前端示例数据，接入真实服务器请按 README 自行部署。</span>
      {:else}
        <button class="btn btn--sm btn--quiet" type="button" onclick={() => app.leaveDemo()}>退出离线演示并登录</button>
      {/if}
    </div>
  {:else if app.cloudLoading && app.cloud.length === 0}
    <div class="empty"><h2>正在取文件列表…</h2></div>
  {:else if app.error && app.cloud.length === 0}
    <div class="empty">
      <h2>没取到文件列表</h2>
      <p>{app.error}</p>
      <button class="btn btn--sm" type="button" onclick={() => app.loadFiles()}>重试</button>
    </div>
  {:else if app.cloud.length === 0}
    <div class="empty">
      <h2>云盘还是空的</h2>
      <p>点右上角"上传文件",或者直接在会话里发附件。</p>
    </div>
  {:else if shown.length === 0}
    <div class="empty">
      <h2>没有匹配的文件</h2>
      <p>换个关键词,或者把筛选切回"全部"。</p>
    </div>
  {:else}
    <ul class="flist flist--table">
      <li class="frow frow--head" aria-hidden="true">
        <span></span>
        <span>名称</span>
        <span>大小</span>
        <span>状态</span>
        <span></span>
      </li>
      {#each shown as f (f.id)}
        <li class="frow">
          {#if thumbs[f.id]}
            <button class="frow__ic frow__ic--btn" type="button" onclick={() => openPreview(f)} aria-label={`查看大图:${f.name}`}>
              <img src={thumbs[f.id]!} alt="" loading="lazy" />
            </button>
          {:else}
            <div class="frow__ic" aria-hidden="true">{ext(f.name)}</div>
          {/if}
          <div class="frow__meta">
            <span class="frow__name" title={f.name}>{f.name}</span>
            <span class="frow__mobile-sub">
              {fileSize(f.size)} ·
              {#if f.status === "linked"}已在会话里{:else if f.pinned}云盘常驻{:else}临时附件 · 48h 自动清理{/if}
            </span>
          </div>
          <span class="frow__size num">{fileSize(f.size)}</span>
          <span class="frow__state">
            {#if f.status === "linked"}
              已在会话里
            {:else if f.pinned}
              云盘常驻
            {:else if f.status === "ready"}
              <span style="color:var(--warn)">临时 · 48h 清理</span>
            {/if}
          </span>
          <div class="frow__act">
            {#if f.status === "ready" && !f.pinned && !app.demo}
              <button class="link" type="button" onclick={() => void app.pinCloudFile(f.id, true)}>保留到云盘</button>
            {/if}
            {#if !app.demo}
              <button class="link" type="button" onclick={() => (sendFile = f)}>发到会话</button>
            {/if}
            <button class="link" type="button" onclick={() => app.saveAttachment(f.id, f.name)}>下载</button>
            {#if confirmDelId === f.id}
              <button class="link link--danger" type="button" onclick={() => { confirmDelId = null; void app.removeFile(f.id); }} title={f.status === "linked" ? "会话中引用将失效" : ""}>确认删除</button>
              <button class="link" type="button" onclick={() => (confirmDelId = null)}>取消</button>
            {:else}
              <button class="link link--danger" type="button" onclick={() => (confirmDelId = f.id)} title={f.status === "linked" ? "会话中引用将失效" : ""}>删除</button>
            {/if}
          </div>
        </li>
      {/each}
    </ul>
    {#if app.cloudHasMore && !app.demo}
      <div style="display:flex;justify-content:center;padding:12px">
        <button class="btn btn--sm btn--quiet" type="button" disabled={app.cloudLoading} onclick={() => void app.loadMoreFiles()}>
          {app.cloudLoading ? "加载中…" : "加载更多"}
        </button>
      </div>
    {/if}
  {/if}
  {/if}

  {#if sendFile}
    <Dialog title={`发到会话「${sendFile.name}」`} onclose={() => (sendFile = null)}>
      <p class="dlg__lede">
        {#if sendFile.status === "linked"}
          该文件已在其他会话中引用，发送时会零上传创建独立副本并计入个人配额。
        {:else}
          直接复用现有文件 ID 发送，不重复上传。
        {/if}
      </p>
      {#if app.convs.length === 0}
        <p class="dlg__foot">还没有会话。</p>
      {:else}
        <ul class="pick">
          {#each app.convs as c (c.id)}
            <li>
              <button class="pick__i" type="button" disabled={sendBusy} onclick={() => void confirmSendToConv(c.id)}>
                {c.name}<span class="pick__sub">{c.kind === "grp" ? `${c.members} 人群聊` : "单聊"}</span>
              </button>
            </li>
          {/each}
        </ul>
      {/if}
      <div class="dlg__actions">
        <button class="btn btn--text" type="button" onclick={() => (sendFile = null)}>取消</button>
      </div>
    </Dialog>
  {/if}

  <dialog bind:this={previewEl} class="lightbox" aria-label="图片预览" onclose={() => (preview = null)} onclick={(e) => { if (e.target === previewEl) closePreview(); }}>
    {#if preview}
      <div class="lightbox__body">
        {#if previewUrl}
          <img src={previewUrl} alt={preview.name} />
        {:else}
          <div class="lightbox__wait">正在取大图…</div>
        {/if}
        <div class="lightbox__bar">
          <span>{preview.name}</span>
          <span class="att__size">{fileSize(preview.size)}</span>
          <button class="btn btn--quiet btn--sm" type="button" onclick={() => app.saveAttachment(preview!.id, preview!.name)}>下载</button>
          <button class="btn btn--quiet btn--sm" type="button" onclick={closePreview}>关闭</button>
        </div>
      </div>
    {/if}
  </dialog>
</div>
