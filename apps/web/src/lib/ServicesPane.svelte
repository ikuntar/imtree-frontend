<script lang="ts">
  /**
   * ServicesPane.svelte:服务控制面(设计 DESIGN-FRONTEND §11.2)。
   *
   * 第一信息是**来源标签**:只有「我的」的服务能分享给他人(属主才能签发授权)。
   * 关键规矩:`direct_hint=lan` 只说明"局域网里有地址",**不等于网页能连** ——
   * 网页永远不直连(D6),所以那行写"扫码/桌面端",不写"点击连接"。
   */
  import { app, shellApp } from "./state.svelte.ts";
  import { demoServices } from "./demo.ts";
  import DesktopEngine from "./DesktopEngine.svelte";
  import LocalNode from "./LocalNode.svelte";

  const demoSvcList = $derived(demoServices());

  const shell = $derived(shellApp());
  const canConnect = $derived(typeof shell?.EngineStatus === "function" && typeof (shell as { MapService?: unknown })?.MapService === "function");
  let copiedAddr = $state<string | null>(null);

  const SOURCE_LABEL: Record<string, string> = {
    owner: "我的",
    grant: "授权",
    conv_share: "群共享",
    share_acl: "共享目录",
  };

  // 每 8 秒重取一次:节点上下线不用刷新页面就能跟上(修复后 node_online 已是权威)
  $effect(() => {
    if (app.demo || app.screen !== "services") return;
    void app.loadServices();
    void app.refreshEngineMappings();
    const t = setInterval(() => {
      void app.loadServices();
      void app.refreshEngineMappings();
    }, 8000);
    return () => clearInterval(t);
  });

  /** 三段:可用服务 / 我分享的 / 本机设备。 */
  let confirmRevoke = $state<string | null>(null);
  let confirmTempRevoke = $state<string | null>(null);

  const tempList = $derived(app.tempShares.managed.length > 0 ? app.tempShares.managed : app.tempShares.mine);
  function isOwnerService(serviceId: string): boolean {
    return app.services.some((s) => s.serviceId === serviceId && s.source === "owner");
  }
  function tempActive(t: { revoked: boolean; expires_at: number; used_count: number; max_uses: number }): boolean {
    return !t.revoked && t.expires_at > Date.now() && t.used_count < t.max_uses;
  }
  function tempTarget(t: { service_id: string }): string {
    const s = app.services.find((x) => x.serviceId === t.service_id);
    return s?.name ?? t.service_id;
  }
  function serviceNameOf(resource: string): string {
    const id = resource.replace(/^svc:/, "");
    return app.services.find((s) => s.serviceId === id)?.name ?? id;
  }
  function tempIssuer(t: { issuer_user_id: string }): string {
    return t.issuer_user_id === app.meId ? "我" : app.displayName(t.issuer_user_id);
  }
  function canRevokeTemp(t: { service_id: string; issuer_user_id: string }): boolean {
    return isOwnerService(t.service_id) || t.issuer_user_id === app.meId;
  }

  function grantTarget(g: { principal: string }): string {
    const [kind, id] = g.principal.split(":");
    if (kind === "conv") {
      const c = app.convs.find((x) => x.id === id);
      return c ? `群「${c.name}」` : `群 ${id.slice(0, 8)}…`;
    }
    if (kind === "agent") return `agent ${id}`;
    if (kind === "user") return app.displayName(id);
    return id;
  }

  function protoLabel(proto: string): string {
    if (proto === "webdav") return "WebDAV";
    if (proto === "tcp") return "TCP";
    if (proto === "udp") return "UDP";
    if (proto === "http") return "HTTP";
    return proto.toUpperCase() || "服务";
  }

  const onlineCount = $derived(app.services.filter((s) => s.nodeOnline).length);
  const activeShareCount = $derived(
    app.grants.issued.filter((g) => !g.revoked).length + tempList.filter(tempActive).length,
  );

  // 服务页需要 held grants 判断 svc:forward（非属主也能发起临时分享）。
  $effect(() => {
    if (app.demo || app.screen !== "services") return;
    void app.loadGrants();
  });

  // 每次进入「我的分享」都重取授权与临时分享(撤销/新增可能发生在别处,不能只认第一次)
  $effect(() => {
    if (app.demo || app.screen !== "services" || app.servicesTab !== "grants") return;
    void (async () => {
      await app.loadGrants();
      await app.loadServices();
      await app.loadTempShares();
    })();
  });

  function share(s: { serviceId: string; name: string; source: string }): void {
    app.openShareDialog({
      kind: "svc",
      id: s.serviceId,
      name: s.name,
      canGrant: s.source === "owner",
      canTempForward: app.canTempForward(s.serviceId),
    });
  }

  function isHttpLike(proto: string): boolean {
    const p = proto.toLowerCase();
    return p === "http" || p === "ws" || p === "webdav";
  }

  async function copyAddr(addr: string, sid: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(addr);
      copiedAddr = sid;
      setTimeout(() => {
        if (copiedAddr === sid) copiedAddr = null;
      }, 2000);
    } catch {
      app.error = "无法复制到剪贴板，请手动选中地址。";
    }
  }
</script>

<div class="svcs">
  <div class="svcs__head">
    <div class="seg svcs__tabs" role="tablist">
      <button class="seg__i" class:seg__i--on={app.servicesTab === "services"} type="button" role="tab" aria-selected={app.servicesTab === "services"} onclick={() => (app.servicesTab = "services")}>
        可用服务<span class="seg__count">{app.services.length}</span>
      </button>
      <button class="seg__i" class:seg__i--on={app.servicesTab === "grants"} type="button" role="tab" aria-selected={app.servicesTab === "grants"} onclick={() => (app.servicesTab = "grants")}>
        我分享的<span class="seg__count">{activeShareCount}</span>
      </button>
      <button class="seg__i" class:seg__i--on={app.servicesTab === "device"} type="button" role="tab" aria-selected={app.servicesTab === "device"} onclick={() => (app.servicesTab = "device")}>
        本机设备
      </button>
    </div>
  </div>
  <p class="svcs__hint">在桌面端或 Android 客户端内可直接打开 / 连接服务；「本机设备」用于对外共享与本机连接代理。</p>

  {#if app.servicesTab === "services"}
  {#if app.demo}
    <p class="svcs__meta">离线演示示例（只读）· {demoSvcList.length} 个示例服务</p>
    <ul class="flist svcs__list">
      {#each demoSvcList as s (s.serviceId)}
        <li class="frow svcs__row" class:frow--dim={!s.nodeOnline}>
          <span class="svcs__proto" aria-hidden="true">{protoLabel(s.proto)}</span>
          <div class="frow__meta">
            <span class="frow__name">
              {s.name}
              <span class="badge" class:badge--own={s.source === "owner"}>{SOURCE_LABEL[s.source] ?? s.source}</span>
            </span>
            <span class="frow__sub">
              {s.nodeId} · {protoLabel(s.proto)} · {s.nodeOnline ? "在线" : "节点离线"}
            </span>
            {#if s.directHint === "lan" && s.lan}
              <span class="frow__sub">局域网 {s.lan} · 仅同网段可用</span>
            {/if}
          </div>
          <div class="frow__act">
            <span class="frow__sub">演示</span>
          </div>
        </li>
      {/each}
    </ul>
    <div style="margin-top:12px">
      <button class="btn btn--sm btn--quiet" type="button" onclick={() => app.leaveDemo()}>退出离线演示并登录</button>
    </div>
  {:else if app.servicesLoading && app.services.length === 0}
    <div class="empty"><h2>正在取服务清单…</h2></div>
  {:else if app.services.length === 0}
    <div class="empty">
      <h2>还没有可用的服务</h2>
      <p>服务由桌面端/节点注册；别人分享给你的也会出现在这里。</p>
      <button class="btn btn--sm btn--quiet" type="button" onclick={() => app.loadServices()}>刷新</button>
    </div>
  {:else}
    <p class="svcs__meta">{app.services.length} 个可连接 · {onlineCount} 个在线</p>
    <ul class="flist svcs__list">
      {#each app.services as s (s.serviceId)}
        <li class="frow svcs__row" class:frow--dim={!s.nodeOnline}>
          <span class="svcs__proto" aria-hidden="true">{protoLabel(s.proto)}</span>
          <div class="frow__meta">
            <span class="frow__name">
              {s.name}
              <span class="badge" class:badge--own={s.source === "owner"}>{SOURCE_LABEL[s.source] ?? s.source}</span>
            </span>
            <span class="frow__sub">
              {s.nodeId} · {protoLabel(s.proto)} · {s.nodeOnline ? "在线" : "节点离线,云端转发暂停"}
            </span>
            {#if s.directHint === "lan" && s.lan}
              <span class="frow__sub">
                局域网 {s.lan} · 仅同网段可用,网页不直连
              </span>
            {/if}
          </div>
          <div class="frow__act">
            {#if canConnect && s.nodeOnline}
              {@const addr = app.activeMappings[s.serviceId]}
              {#if addr}
                <span class="frow__sub mono">{addr}</span>
                {#if isHttpLike(s.proto)}
                  <button class="link" type="button" onclick={() => void app.openOrConnectService(s)}>打开</button>
                {/if}
                <button class="link" type="button" onclick={() => void copyAddr(addr, s.serviceId)}>
                  {copiedAddr === s.serviceId ? "已复制" : "复制地址"}
                </button>
                <button class="link" type="button" onclick={() => void app.stopServiceMapping(s.serviceId)}>停止</button>
              {:else}
                <button
                  class="link"
                  type="button"
                  disabled={app.engineBusyId === s.serviceId}
                  onclick={() => void app.openOrConnectService(s)}
                >
                  {app.engineBusyId === s.serviceId ? "连接中…" : isHttpLike(s.proto) ? "打开" : "连接"}
                </button>
              {/if}
            {:else if !s.nodeOnline}
              <span class="frow__sub">等待节点</span>
            {/if}
            {#if s.source === "owner" || app.canTempForward(s.serviceId)}
              <button class="link" type="button" onclick={() => share(s)}>分享</button>
            {/if}
          </div>
        </li>
      {/each}
    </ul>
  {/if}
  {:else if app.servicesTab === "grants"}
    <p class="svcs__hint">你签发出去的服务授权；个人授权 2 小时内有效，群授权长期有效，撤销后立即失效。</p>
    <div class="svcs__subhead">临时分享</div>
    <p class="svcs__hint">扫码/链接分享，一次性 ticket；关闭或到期即失效。属主能看到该服务全部临时分享。</p>
    {#if tempList.length === 0}
      <p class="frow__sub svcs__meta">还没有临时分享。</p>
    {:else}
      <ul class="flist">
        {#each tempList as t (t.id)}
          <li class="frow" class:frow--dim={!tempActive(t)}>
            <div class="frow__ic" aria-hidden="true">临</div>
            <div class="frow__meta">
              <span class="frow__name">{tempTarget(t)} <span class="badge">临时转发</span></span>
              <span class="frow__sub">
                {t.mode === "both" ? "App / 浏览器" : t.mode === "browser" ? "浏览器" : "App"}
                · {tempActive(t) ? `到期 ${new Date(t.expires_at).toLocaleTimeString()}` : "已失效"}
                · 签发者 {tempIssuer(t)}
                {#if t.revoked_reason} · {t.revoked_reason}{/if}
              </span>
            </div>
            <div class="frow__act">
              {#if !tempActive(t)}
                <span class="frow__sub">已结束</span>
              {:else if canRevokeTemp(t)}
                {#if confirmTempRevoke === t.id}
                  <button class="link link--danger" type="button" onclick={() => { confirmTempRevoke = null; void app.revokeTempShare(t.id); }}>确认停止</button>
                  <button class="link" type="button" onclick={() => (confirmTempRevoke = null)}>取消</button>
                {:else}
                  <button class="link link--danger" type="button" onclick={() => (confirmTempRevoke = t.id)}>停止</button>
                {/if}
              {/if}
            </div>
          </li>
        {/each}
      </ul>
    {/if}
    <div class="svcs__subhead">连接授权</div>
    {#if app.grants.issued.length === 0}
      <p class="frow__sub svcs__meta">没有普通连接授权。</p>
    {:else}
      <ul class="flist">
        {#each app.grants.issued as g (g.id)}
          <li class="frow" class:frow--dim={g.revoked}>
            <div class="frow__ic" aria-hidden="true">{g.kind === "acl" ? "策" : "授"}</div>
            <div class="frow__meta">
              <span class="frow__name">{serviceNameOf(g.resource)}</span>
              <span class="frow__sub">
                <span class="mono">{g.resource}</span> → {grantTarget(g)}
                {#if g.kind === "acl"}· 长期策略(不自动过期){:else}· 凭证 · 到期 {new Date(g.exp).toLocaleString()}{/if}
                {#if g.revoked_reason}· 已失效:{g.revoked_reason}{/if}
              </span>
            </div>
            <div class="frow__act">
              {#if g.revoked}
                <span class="frow__sub">已撤销</span>
              {:else if confirmRevoke === g.id}
                <button class="link link--danger" type="button" onclick={() => { confirmRevoke = null; app.revokeGrant(g.id); }}>确认撤销</button>
                <button class="link" type="button" onclick={() => (confirmRevoke = null)}>取消</button>
              {:else}
                <button class="link link--danger" type="button" onclick={() => (confirmRevoke = g.id)}>撤销</button>
              {/if}
            </div>
          </li>
        {/each}
      </ul>
    {/if}
  {:else}
    <div style="display:flex;flex-direction:column;gap:16px">
      <div>
        <div class="svcs__subhead" style="margin-top:0">对外共享（提供本机服务与目录）</div>
        <LocalNode />
      </div>
      <div>
        <div class="svcs__subhead">连接代理（访问远端服务）</div>
        <DesktopEngine />
      </div>
      {#if !app.demo}
        <section class="acct__block">
          <h2>命令行 / 远端节点配对</h2>
          <p class="acct__hint">给 <code>imtree-cli</code> 或其他无界面的远端设备签发一次性配对口令。</p>
          <div class="acct__form">
            <button class="btn btn--sm btn--quiet" type="button" onclick={() => { app.clearPairCode(); app.dialog = "pair"; }}>
              发配对口令
            </button>
          </div>
        </section>
      {/if}
    </div>
  {/if}
</div>
