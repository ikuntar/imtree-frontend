<script lang="ts">
  /**
   * ServicesPane.svelte:服务控制面(设计 DESIGN-FRONTEND §11.2)。
   *
   * 第一信息是**来源标签**:只有「我的」的服务能分享给他人(属主才能签发授权)。
   * 关键规矩:`direct_hint=lan` 只说明"局域网里有地址",**不等于网页能连** ——
   * 网页永远不直连(D6),所以那行写"扫码/桌面端",不写"点击连接"。
   */
  import { app } from "./state.svelte.ts";
  import DesktopEngine from "./DesktopEngine.svelte";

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
    const t = setInterval(() => void app.loadServices(), 8000);
    return () => clearInterval(t);
  });

  /** 三段:能用什么(服务)/ 我给出去的(授权)/ 本机数据面(引擎)。 */
  let confirmRevoke = $state<string | null>(null);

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

  // 每次进入「我的分享」都重取授权(撤销/新增可能发生在别处,不能只认第一次)
  $effect(() => {
    if (app.demo || app.screen !== "services" || app.servicesTab !== "grants") return;
    void app.loadGrants();
  });

  function share(s: { serviceId: string; name: string }): void {
    app.grantFor = { serviceId: s.serviceId, name: s.name };
    app.dialog = "grant";
  }
</script>

<div class="svcs">
  <div class="svcs__bar">
    <p class="svcs__hint">服务由你自己的设备注册；这里管理“谁能用”，真正的转发仍由本机引擎完成。</p>
    {#if !app.demo}
      <button class="btn btn--sm btn--quiet" type="button" onclick={() => { app.clearPairCode(); app.dialog = "pair"; }}>
        发配对口令
      </button>
    {/if}
  </div>

  <div class="seg svcs__tabs" role="tablist">
    <button class="seg__i" class:seg__i--on={app.servicesTab === "services"} type="button" role="tab" aria-selected={app.servicesTab === "services"} onclick={() => (app.servicesTab = "services")}>
      可用服务<span class="seg__count">{app.services.length}</span>
    </button>
    <button class="seg__i" class:seg__i--on={app.servicesTab === "grants"} type="button" role="tab" aria-selected={app.servicesTab === "grants"} onclick={() => (app.servicesTab = "grants")}>
      我分享的<span class="seg__count">{app.grants.issued.length}</span>
    </button>
    <button class="seg__i" class:seg__i--on={app.servicesTab === "engine"} type="button" role="tab" aria-selected={app.servicesTab === "engine"} onclick={() => (app.servicesTab = "engine")}>
      本机引擎
    </button>
  </div>

  {#if app.servicesTab === "services"}
  {#if app.demo}
    <div class="empty">
      <h2>演示模式没有真实服务</h2>
      {#if app.shellMode}
        <p>这是离线演示，不会连接节点；返回登录并连接服务器后才有服务。</p>
      {:else}
        <p>用 <code>?server=dev</code> 连上本机后端后,这里会列出你能用的服务。</p>
      {/if}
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
            {#if s.source === "owner"}
              <button class="link" type="button" onclick={() => share(s)}>分享</button>
            {:else if !s.nodeOnline}
              <span class="frow__sub">等待节点</span>
            {/if}
          </div>
        </li>
      {/each}
    </ul>
  {/if}
  {:else if app.servicesTab === "grants"}
    <p class="svcs__hint">你签发出去的服务授权；个人授权 2 小时内有效，群授权长期有效，撤销后立即失效。</p>
    {#if app.grants.issued.length === 0}
      <div class="empty">
        <h2>还没有分享出去的东西</h2>
        <p>在「可用服务」里点某个服务右侧的「分享」,可以给某个人或某个群。</p>
      </div>
    {:else}
      <ul class="flist">
        {#each app.grants.issued as g (g.id)}
          <li class="frow" class:frow--dim={g.revoked}>
            <div class="frow__ic" aria-hidden="true">{g.kind === "acl" ? "策" : "授"}</div>
            <div class="frow__meta">
              <span class="frow__name">{g.resource}</span>
              <span class="frow__sub">
                → {grantTarget(g)}
                {#if g.kind === "acl"}· 长期策略(不自动过期){:else}· 凭证 · 到期 {new Date(g.exp * 1000).toLocaleString()}{/if}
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
    <DesktopEngine />
  {/if}
</div>
