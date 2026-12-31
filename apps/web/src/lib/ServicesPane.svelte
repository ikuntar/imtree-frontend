<script lang="ts">
  /**
   * ServicesPane.svelte:服务控制面(设计 DESIGN-FRONTEND §11.2)。
   *
   * 第一信息是**来源标签**:只有「我的」的服务能分享给他人(属主才能签发授权)。
   * 关键规矩:`direct_hint=lan` 只说明"局域网里有地址",**不等于网页能连** ——
   * 网页永远不直连(D6),所以那行写"扫码/桌面端",不写"点击连接"。
   */
  import { app, shellApp } from "./state.svelte.ts";
  import { demoServices, demoGrants, demoTempShares, demoShares, type DemoService } from "./demo.ts";
  import { demoOnly } from "./demoFlag.ts";
  import DesktopEngine from "./DesktopEngine.svelte";
  import LocalNode from "./LocalNode.svelte";

  const demoSvcList = $derived(demoServices());
  const demoGrantList = $derived(demoGrants());
  const demoTempList = $derived(demoTempShares());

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
  /** 演示模式下的本地端口映射模拟(service_id → 127.0.0.1:<port>)。 */
  let demoMappings = $state<Record<string, string>>({});

  const tempList = $derived(
    app.demo ? demoTempList : app.tempShares.managed.length > 0 ? app.tempShares.managed : app.tempShares.mine,
  );
  const issuedGrantList = $derived(app.demo ? demoGrantList : app.grants.issued);
  function isOwnerService(serviceId: string): boolean {
    return (
      app.services.some((s) => s.serviceId === serviceId && s.source === "owner") ||
      (app.demo && demoSvcList.some((s) => s.serviceId === serviceId && s.source === "owner"))
    );
  }
  function tempActive(t: { revoked: boolean; expires_at: number; used_count: number; max_uses: number }): boolean {
    return !t.revoked && t.expires_at > Date.now() && t.used_count < t.max_uses;
  }
  function tempTarget(t: { service_id: string }): string {
    const s =
      app.services.find((x) => x.serviceId === t.service_id) ??
      (app.demo ? demoSvcList.find((x) => x.serviceId === t.service_id) : undefined);
    return s?.name ?? t.service_id;
  }
  function serviceNameOf(resource: string): string {
    if (resource.startsWith("share:")) {
      const id = resource.slice("share:".length);
      const list = app.demo ? demoShares() : app.shares;
      return list.find((s) => s.id === id)?.name ?? id;
    }
    const id = resource.replace(/^svc:/, "");
    return (
      app.services.find((s) => s.serviceId === id)?.name ??
      (app.demo ? demoSvcList.find((s) => s.serviceId === id)?.name : undefined) ??
      id
    );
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
    issuedGrantList.filter((g) => !g.revoked).length + tempList.filter(tempActive).length,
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

  /** 演示模式:模拟「连接」→ 本机映射 127.0.0.1:<demoPort>。 */
  function demoConnect(s: DemoService): void {
    if (!s.nodeOnline) return;
    const addr = `127.0.0.1:${s.demoPort}`;
    demoMappings = { ...demoMappings, [s.serviceId]: addr };
    app.notice = isHttpLike(s.proto)
      ? `演示：${s.name} 已映射到 ${addr}；真实客户端会在这里打开 http://${addr}/`
      : `演示：${s.name} 已映射到 ${addr}；真实客户端用该地址连接。`;
  }

  function demoStop(s: DemoService): void {
    const next = { ...demoMappings };
    delete next[s.serviceId];
    demoMappings = next;
  }

  function demoOpen(s: DemoService): void {
    const addr = demoMappings[s.serviceId];
    if (!addr) {
      demoConnect(s);
      return;
    }
    app.notice = `演示：真实客户端会打开 http://${addr}/（纯前端演示站不发起本地连接）。`;
  }
</script>

<div class="svcs">
  {#if app.demo}
    <section class="demo-intro" aria-label="离线演示导览">
      <div class="demo-intro__top">
        <span class="demo-intro__eyebrow">演示导览</span>
        <span class="demo-intro__meta">纯前端示例数据 · 不连接服务器</span>
      </div>
      <h2 class="demo-intro__title">用即时通讯的用户与群关系，转发内网资源</h2>
      <p class="demo-intro__lede">
        服务始终跑在你自己的机器上：资源节点把本机的 HTTP / TCP / UDP 服务出站接入云端，属主把服务授权给某个人、某个群或一张一次性二维码；对方在桌面端 / Android 端点「连接」，按需映射到 127.0.0.1:&lt;端口&gt;。不用公网 IP，不用在路由器开端口，也不用先把文件传到云盘。
      </p>
      <ol class="demo-intro__steps">
        <li>
          <span class="demo-intro__n" aria-hidden="true">1</span>
          <span><b>节点注册</b>SSH、数据库、Jellyfin、Ollama… 出站隧道接入，不暴露公网端口</span>
        </li>
        <li>
          <span class="demo-intro__n" aria-hidden="true">2</span>
          <span><b>按关系授权</b>给人、给群（入群生效、退群失效）或一次性临时分享；撤销立即失效</span>
        </li>
        <li>
          <span class="demo-intro__n" aria-hidden="true">3</span>
          <span><b>客户端映射</b>按需映射到本机端口，任何 TCP / UDP 客户端直接用；同网段可走 LAN 转发</span>
        </li>
      </ol>
      <div class="demo-intro__actions">
        <button class="btn btn--sm btn--quiet" type="button" onclick={() => (app.servicesTab = "grants")}>授权与临时分享</button>
        <button class="btn btn--sm btn--quiet" type="button" onclick={() => (app.screen = "chats")}>群聊里的授权过程</button>
        <button class="btn btn--sm btn--quiet" type="button" onclick={() => (app.screen = "files")}>共享目录与附件</button>
      </div>
    </section>
  {/if}
  <div class="svcs__head">
    <div class="seg svcs__tabs" role="tablist">
      <button class="seg__i" class:seg__i--on={app.servicesTab === "services"} type="button" role="tab" aria-selected={app.servicesTab === "services"} onclick={() => (app.servicesTab = "services")}>
        可用服务<span class="seg__count">{app.demo ? demoSvcList.length : app.services.length}</span>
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
    <p class="svcs__meta">离线演示示例（只读）· {demoSvcList.length} 个示例服务 · 点「连接 / 打开」模拟映射到本机端口</p>
    <ul class="flist svcs__list">
      {#each demoSvcList as s (s.serviceId)}
        {@const mapped = demoMappings[s.serviceId]}
        <li class="frow svcs__row" class:frow--dim={!s.nodeOnline}>
          <span class="svcs__proto" aria-hidden="true">{protoLabel(s.proto)}</span>
          <div class="frow__meta">
            <span class="frow__name">
              {s.name}
              <span class="badge" class:badge--own={s.source === "owner"}>{SOURCE_LABEL[s.source] ?? s.source}</span>
            </span>
            <span class="frow__sub">
              {s.nodeId} · {protoLabel(s.proto)} · {s.nodeOnline ? "在线" : "节点离线"} · {s.via}
            </span>
            <span class="frow__sub">{s.note}</span>
            {#if s.directHint === "lan" && s.lan}
              <span class="frow__sub">局域网 {s.lan} · 同网段可走 LAN 转发 / 直连，跨网经云端中转</span>
            {/if}
          </div>
          <div class="frow__act">
            {#if !s.nodeOnline}
              <span class="frow__sub">等待节点上线</span>
            {:else if mapped}
              <span class="frow__sub mono">{mapped}</span>
              {#if isHttpLike(s.proto)}
                <button class="link" type="button" onclick={() => demoOpen(s)}>打开</button>
              {/if}
              <button class="link" type="button" onclick={() => void copyAddr(mapped, s.serviceId)}>
                {copiedAddr === s.serviceId ? "已复制" : "复制地址"}
              </button>
              <button class="link" type="button" onclick={() => demoStop(s)}>停止</button>
            {:else}
              <button class="link" type="button" onclick={() => demoConnect(s)}>
                {isHttpLike(s.proto) ? "打开" : "连接"}
              </button>
            {/if}
          </div>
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
    {#if app.demo}
      <p class="svcs__meta">离线演示示例（只读）· 以下为我签发的授权与临时分享</p>
    {/if}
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
              {#if app.demo}
                <span class="frow__sub">演示</span>
              {:else if !tempActive(t)}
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
    {#if issuedGrantList.length === 0}
      <p class="frow__sub svcs__meta">没有普通连接授权。</p>
    {:else}
      <ul class="flist">
        {#each issuedGrantList as g (g.id)}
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
              {#if app.demo}
                <span class="frow__sub">演示</span>
              {:else if g.revoked}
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
