<script lang="ts">
  /**
   * ConvResources.svelte:会话资源抽屉(DESIGN §13)。
   *
   * 数据来自 `GET /v1/convs/{id}/resources`(服务端求并集:绑定到本会话的服务/目录 + `conv:` 授权)。
   * 生命周期不跟随会话:这里只是"本会话能用到的东西"的视图,删群不影响资源与授权本身。
   *
   * 网页只做控制面:真正的转发/挂载在桌面壳或手机端(引擎),这里如实说明,不假装能连。
   */
  import { app, shellApp } from "./state.svelte.ts";

  let { open, onclose }: { open: boolean; onclose: () => void } = $props();

  const shell = $derived(shellApp());
  const canConnect = $derived(typeof shell?.EngineStatus === "function" && typeof (shell as { MapService?: unknown })?.MapService === "function");
  const res = $derived(app.convRes);
  const total = $derived(res.services.length + res.shares.length);
  let confirmUnbind = $state<string | null>(null);

  /** 只有目录属主或管理员能挂/解绑(列表尚未加载时先放行,服务端兜底)。 */
  function canManage(id: string): boolean {
    return app.isAdmin || app.shares.length === 0 || app.shares.some((s) => s.id === id && s.reason === "owner");
  }

  $effect(() => {
    if (open && app.activeId && app.convRes.convId !== app.activeId) {
      void app.loadConvResources(app.activeId);
    }
  });

  function viaLabel(via: string): string {
    if (!via) return "";
    if (via === "bind") return "绑定在本会话";
    if (via.startsWith("conv:")) return "本会话";
    if (via.startsWith("grant:")) return "授权";
    return via;
  }

  function goServices(): void {
    app.screen = "services";
    onclose();
  }

  function browseShare(): void {
    app.filesTab = "shared";
    app.screen = "files";
    onclose();
  }

  function isHttpLike(proto: string): boolean {
    const p = proto.toLowerCase();
    return p === "http" || p === "ws" || p === "webdav";
  }
</script>

{#if open && app.active}
  <aside class="cfiles" aria-label="会话资源">
    <div class="cfiles__head">
      <strong>资源 · {total}</strong>
      <button class="link" type="button" style="margin-left:auto" onclick={() => app.activeId && app.loadConvResources(app.activeId)}>刷新</button>
      <button class="dlg__x" type="button" aria-label="关闭" onclick={onclose}>×</button>
    </div>

    {#if res.loading && total === 0}
      <p class="acct__hint" style="padding:12px">正在取本会话的资源…</p>
    {:else if total === 0}
      <p class="acct__hint" style="padding:12px">
        本会话还没有挂服务或目录。属主可以在「服务」页把服务分享给这个群,或在「我的 → 共享目录」里挂载。
      </p>
    {:else}
      {#if res.services.length > 0}
        <div class="cfiles__group">服务 · {res.services.length}</div>
        <ul class="cfiles__list" style="flex:0 0 auto">
          {#each res.services as s (s.id)}
            <li class="cfiles__row">
              <span class="cfiles__ic cfiles__ic--ph" aria-hidden="true">
                <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <rect x="2.25" y="2.75" width="11.5" height="4.5" rx="1.25" stroke="currentColor" stroke-width="1.3" />
                  <rect x="2.25" y="8.75" width="11.5" height="4.5" rx="1.25" stroke="currentColor" stroke-width="1.3" />
                  <circle cx="4.75" cy="5" r="0.8" fill="currentColor" />
                  <circle cx="4.75" cy="11" r="0.8" fill="currentColor" />
                </svg>
              </span>
              <div class="cfiles__meta">
                <span class="cfiles__name" title={s.id}>{s.name}</span>
                <span class="frow__sub">
                  {s.proto} · {s.nodeId}
                  {#if viaLabel(s.via)}· {viaLabel(s.via)}{/if}
                  {#if s.hint === "lan"}· 局域网{/if}
                </span>
              </div>
              <div style="display:flex;gap:4px;align-items:center">
                {#if canConnect}
                  {#if app.activeMappings[s.id]}
                    {#if isHttpLike(s.proto)}
                      <button class="link" type="button" onclick={() => void app.openOrConnectService({ serviceId: s.id, proto: s.proto, name: s.name })}>打开</button>
                    {/if}
                    <button class="link" type="button" onclick={() => void app.stopServiceMapping(s.id)}>停止</button>
                  {:else}
                    <button
                      class="link"
                      type="button"
                      disabled={app.engineBusyId === s.id}
                      onclick={() => void app.openOrConnectService({ serviceId: s.id, proto: s.proto, name: s.name })}
                    >{isHttpLike(s.proto) ? "打开" : "连接"}</button>
                  {/if}
                {:else}
                  <button class="link" type="button" onclick={goServices}>服务页</button>
                {/if}
              </div>
            </li>
          {/each}
        </ul>
      {/if}

      {#if res.shares.length > 0}
        <div class="cfiles__group">目录 · {res.shares.length}</div>
        <ul class="cfiles__list" style="flex:0 0 auto">
          {#each res.shares as d (d.id)}
            <li class="cfiles__row" class:frow--dim={!d.online}>
              <span class="cfiles__ic cfiles__ic--ph" aria-hidden="true">
                <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path
                    d="M2.25 4.25c0-.55.45-1 1-1h3.1c.27 0 .53.11.72.3l1.05 1.05c.19.19.45.3.72.3h4.16c.55 0 1 .45 1 1v6.35c0 .55-.45 1-1 1H3.25c-.55 0-1-.45-1-1V4.25Z"
                    stroke="currentColor"
                    stroke-width="1.3"
                    stroke-linejoin="round"
                  />
                </svg>
              </span>
              <div class="cfiles__meta">
                <span class="cfiles__name" title={d.id}>{d.name}</span>
                <span class="frow__sub">
                  {d.path || d.node}
                  {#if d.reason === "bind_conv"}· 挂在本会话{:else if d.reason === "grant"}· 授权可见{:else if d.reason === "owner"}· 我的目录{:else if d.reason === "public"}· 公共目录{/if}
                  {#if !d.online}· 节点离线{/if}
                </span>
              </div>
              <div style="display:flex;gap:4px;align-items:center">
                <button class="link" type="button" onclick={browseShare}>浏览</button>
                {#if canManage(d.id)}
                  {#if d.reason === "bind_conv"}
                    {#if confirmUnbind === d.id}
                      <button class="link link--danger" type="button" onclick={() => { confirmUnbind = null; void app.unbindShare(d.id); }}>确认解绑</button>
                      <button class="link" type="button" onclick={() => (confirmUnbind = null)}>取消</button>
                    {:else}
                      <button class="link" type="button" onclick={() => (confirmUnbind = d.id)}>解绑</button>
                    {/if}
                  {:else}
                    <button class="link" type="button" onclick={() => app.bindShareToConv(d.id, app.activeId!)}>挂到会话</button>
                  {/if}
                {/if}
              </div>
            </li>
          {/each}
        </ul>
      {/if}
    {/if}

    <p class="acct__hint" style="padding:8px 12px">
      网页只做控制面:转发与挂盘符在桌面端/手机端执行;这里的资源与会话解耦,删群不会删掉它们。
    </p>
  </aside>
{/if}
