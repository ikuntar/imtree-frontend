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
  let tab = $state<"services" | "grants" | "engine">("services");

  function grantTarget(g: { principal: string }): string {
    const [kind, id] = g.principal.split(":");
    if (kind === "conv") {
      const c = app.convs.find((x) => x.id === id);
      return c ? `群「${c.name}」` : `群 ${id.slice(0, 8)}…`;
    }
    if (kind === "agent") return `agent ${id}`;
    return id;
  }

  // 切到「我的分享」时按需拉一次授权(否则要先进过「我的」页才有数据)
  $effect(() => {
    if (app.demo || app.screen !== "services" || tab !== "grants") return;
    if (app.grants.issued.length === 0) void app.loadGrants();
  });

  function share(s: { serviceId: string; name: string }): void {
    app.grantFor = { serviceId: s.serviceId, name: s.name };
    app.dialog = "grant";
  }
</script>

<div class="svcs">
  <div class="seg svcs__tabs" role="tablist">
    <button class="seg__i" class:seg__i--on={tab === "services"} type="button" onclick={() => (tab = "services")}>可用服务</button>
    <button class="seg__i" class:seg__i--on={tab === "grants"} type="button" onclick={() => (tab = "grants")}>我的分享</button>
    <button class="seg__i" class:seg__i--on={tab === "engine"} type="button" onclick={() => (tab = "engine")}>本机引擎</button>
  </div>

  {#if tab === "services"}
  <p class="svcs__hint">
    服务由桌面端/手机端在你自己的机器上注册;这里只做"谁能用"的控制面,网页不转发流量。
  </p>
  {#if app.demo}
    <div class="empty">
      <h2>演示模式没有真实服务</h2>
      <p>用 <code>?server=dev</code> 连上本机后端后,这里会列出你能用的服务。</p>
    </div>
  {:else if app.servicesLoading && app.services.length === 0}
    <div class="empty"><h2>正在取服务清单…</h2></div>
  {:else if app.services.length === 0}
    <div class="empty">
      <h2>还没有可用的服务</h2>
      <p>服务要由桌面端/节点在你自己的机器上注册;别人分享给你的会直接出现在这里。</p>
    </div>
  {:else}
    <ul class="flist">
      {#each app.services as s (s.serviceId)}
        <li class="frow" class:frow--dim={!s.nodeOnline}>
          <div class="frow__ic" aria-hidden="true">{s.proto === "tcp" ? "T" : s.proto === "webdav" ? "W" : "S"}</div>
          <div class="frow__meta">
            <span class="frow__name">
              {s.name}
              <span class="badge" class:badge--own={s.source === "owner"}>{SOURCE_LABEL[s.source] ?? s.source}</span>
            </span>
            <span class="frow__sub">
              {s.nodeId} · {s.proto}
              {#if !s.nodeOnline}· 节点离线:云端转发暂停{/if}
            </span>
            {#if s.directHint === "lan" && s.lan}
              <span class="frow__sub">
                局域网地址 {s.lan} · 网页不直连,需桌面端/手机端
              </span>
            {/if}
          </div>
          <div class="frow__act">
            {#if s.source === "owner"}
              <button class="link" type="button" onclick={() => share(s)}>分享</button>
            {:else}
              <span class="frow__sub">来源:{SOURCE_LABEL[s.source] ?? s.source}</span>
            {/if}
          </div>
        </li>
      {/each}
    </ul>
  {/if}
  {:else if tab === "grants"}
    {#if app.grants.issued.length === 0}
      <div class="empty">
        <h2>还没有分享出去的东西</h2>
        <p>在「可用服务」里点某个服务右侧的「分享」,可以给某个人或某个群。</p>
      </div>
    {:else}
      <ul class="flist">
        {#each app.grants.issued as g (g.id)}
          <li class="frow">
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
              <button class="link link--danger" type="button" onclick={() => app.revokeGrant(g.id)}>撤销</button>
            </div>
          </li>
        {/each}
      </ul>
    {/if}
  {:else}
    <div class="svcs__bar">
      <p class="svcs__hint">引擎跑在你自己的机器上,负责真正的转发;网页只下发配对与映射指令。</p>
      <button class="btn btn--sm" type="button" onclick={() => { app.clearPairCode(); app.dialog = "pair"; }}>
        发配对口令
      </button>
    </div>
    <DesktopEngine />
  {/if}
</div>
