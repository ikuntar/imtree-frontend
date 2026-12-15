<script lang="ts">
  /**
   * FilesPane.svelte:云盘页(真链)。列表来自 `GET /files`,上传走 FileUploader
   * (流式哈希 + 分片 + 断点续传),下载走带 Bearer 的 Blob。
   * 演示模式没有后端 → 明确说明,不假装有文件。
   */
  import { app } from "./state.svelte.ts";
  import { fileSize } from "./format.ts";
  import { blobUrls } from "./blobs.ts";
  import FileBrowser from "./FileBrowser.svelte";

  let input: HTMLInputElement | undefined = $state();
  let q = $state("");
  /** 两个页签:我的云盘 / 共享目录(共享目录就是内置文件浏览器,不需要挂盘符)。 */
  const tab = $derived(app.filesTab);
  let mountNeedsEngine = $state(false);
  let confirmDelId = $state<string | null>(null);
  let mountRoot = $state("");
  let mountBusy = $state(false);
  let mountErr = $state<string | null>(null);

  type ShellApi = {
    MapService(serviceId: string, port: number): Promise<string>;
    StartMount(specs: Array<{ prefix: string; upstream: string }>): Promise<string>;
  };
  const shell = $derived((globalThis as unknown as { go?: { main?: { App?: ShellApi } } }).go?.main?.App);

  const canBrowseShared = $derived(typeof shell?.StartMount === "function" && typeof shell?.MapService === "function");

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
      const specs: Array<{ prefix: string; upstream: string }> = [];
      for (const sh of app.shares) {
        const svc = app.services.find((x) => x.serviceId === `${sh.nodeId}:webdav`);
        if (!svc) continue;
        const addr = await shell.MapService(svc.serviceId, 0);
        specs.push({ prefix: sh.name, upstream: addr });
      }
      if (specs.length === 0) {
        mountErr = "没有可浏览的共享目录:需要节点注册 `<node>:webdav` 服务,且目录对你有可见性。";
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
    app.servicesTab = "engine";
    app.screen = "services";
  }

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

  function pick(): void {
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
</script>

<div class="files">
  <div class="seg files__tabs" role="tablist">
    <button class="seg__i" class:seg__i--on={tab === "cloud"} type="button" role="tab" aria-selected={tab === "cloud"} onclick={() => (app.filesTab = "cloud")}>我的云盘</button>
    <button class="seg__i" class:seg__i--on={tab === "shared"} type="button" role="tab" aria-selected={tab === "shared"} onclick={openShared}>共享目录</button>
  </div>

  {#if tab === "shared"}
    {#if mountErr}
      <p class="acct__hint">{mountErr}</p>
      {#if shell && canBrowseShared}
        <div class="acct__form">
          {#if mountNeedsEngine}<button class="btn btn--sm" type="button" onclick={goEngine}>前往启动本机引擎</button>{/if}
          <button class="btn btn--text btn--sm" type="button" onclick={retryShared}>重试</button>
        </div>
      {/if}
    {:else if mountBusy || !mountRoot}
      <p class="acct__hint">正在准备共享目录…</p>
    {:else}
      <FileBrowser root={mountRoot} onclose={() => (app.filesTab = "cloud")} />
    {/if}
  {:else}
  <div class="files__bar">
    <p class="files__hint">
      单文件上限 100MiB;大于这个尺寸请走共享目录(浏览器不承载流式转发)。
    </p>
    <input class="input" bind:value={q} placeholder="搜文件名" aria-label="搜索云盘文件" style="max-width:220px" />
    <div class="seg">
      {#each [["all", "全部"], ["image", "图片"], ["file", "文件"]] as [id, label] (id)}
        <button class="seg__i" class:seg__i--on={kind === id} type="button" onclick={() => (kind = id as typeof kind)}>{label}</button>
      {/each}
    </div>
    <button class="btn btn--sm" type="button" onclick={pick}>上传文件</button>
    <input
      bind:this={input}
      type="file"
      hidden
      onchange={onPick}
      aria-label="选择要上传到云盘的文件"
    />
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
    <div class="empty">
      <h2>演示模式没有真实文件</h2>
      {#if app.shellMode}
        <p>这是离线演示，不会读取真实云盘；返回登录并连接服务器后才有文件。</p>
      {:else}
        <p>用 <code>?server=dev</code> 连上本机后端,这里会列出你云盘里的文件。</p>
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
    <ul class="flist">
      <li class="frow frow--head" aria-hidden="true">
        <span></span>
        <span>名称</span>
        <span>大小</span>
        <span>状态</span>
        <span></span>
      </li>
      {#each shown as f (f.id)}
        <li class="frow">
          <div class="frow__ic" aria-hidden="true">
            {#if thumbs[f.id]}
              <img src={thumbs[f.id]!} alt="" loading="lazy" />
            {:else}
              {ext(f.name)}
            {/if}
          </div>
          <span class="frow__name" title={f.name}>{f.name}</span>
          <span class="frow__size num">{fileSize(f.size)}</span>
          <span class="frow__state">
            {#if f.status === "linked"}已在会话里{:else if f.status === "ready"}未使用{/if}
          </span>
          <div class="frow__act">
            <button class="link" type="button" onclick={() => app.saveAttachment(f.id, f.name)}>下载</button>
            {#if confirmDelId === f.id}
              <button class="link link--danger" type="button" onclick={() => { confirmDelId = null; void app.removeFile(f.id); }}>确认删除{f.status === "linked" ? "(会话中引用将失效)" : ""}</button>
              <button class="link" type="button" onclick={() => (confirmDelId = null)}>取消</button>
            {:else}
              <button class="link link--danger" type="button" onclick={() => (confirmDelId = f.id)}>删除</button>
            {/if}
          </div>
        </li>
      {/each}
    </ul>
  {/if}
  {/if}
</div>
