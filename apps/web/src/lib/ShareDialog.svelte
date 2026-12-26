<script lang="ts">
  /**
   * ShareDialog.svelte:统一分享弹窗(Google Drive 范式)，同时服务于 svc: 与 share:。
   *  - svc: 成员/群长期或短时授权（含 svc:connect / svc:forward）+ 临时访客二维码
   *  - share: 主绑定群（bind_conv）+ 多受众长期 dav:mount ACL 授权
   *  - 底部就地展示当前资源已生效的授权与活跃临时分享，支持两步确认撤销。
   */
  import { onDestroy, tick } from "svelte";
  import qrcode from "qrcode-generator";
  import Dialog from "./Dialog.svelte";
  import { app } from "./state.svelte.ts";

  const target = $derived(app.shareTarget);
  const isSvc = $derived(target?.kind === "svc");
  const isShare = $derived(target?.kind === "share");

  let tab = $state<"grant" | "temp">("grant");
  let audience = $state<"user" | "conv">("user");
  let perm = $state<"svc:connect" | "svc:forward">("svc:connect");
  let q = $state("");
  let picked = $state<{ id: string; name: string } | null>(null);
  let bindConvSel = $state("");
  let busy = $state(false);
  let searchTimer: ReturnType<typeof setTimeout> | undefined;

  // 临时二维码状态
  let ttl = $state(600);
  let copied = $state(false);
  let now = $state(Date.now());
  const ticker = setInterval(() => {
    now = Date.now();
  }, 1000);

  // 就地撤销两步确认
  let confirmGrant = $state<string | null>(null);
  let confirmTemp = $state<string | null>(null);
  let confirmUnbind = $state(false);

  onDestroy(() => {
    if (searchTimer) clearTimeout(searchTimer);
    clearInterval(ticker);
  });

  // 根据权限自动选择默认 tab
  $effect(() => {
    const t = app.shareTarget;
    if (!t) return;
    if (t.kind === "svc" && !t.canGrant && t.canTempForward) {
      tab = "temp";
    } else {
      tab = "grant";
    }
    picked = null;
    q = "";
    perm = "svc:connect";
    bindConvSel = "";
    confirmGrant = null;
    confirmTemp = null;
    confirmUnbind = false;
  });

  const users = $derived(
    audience === "user" && q.trim().length > 0
      ? app.searchResults.filter(
          (u) => u.userId !== app.meId && (u.name.includes(q.trim()) || u.userId.includes(q.trim())),
        )
      : [],
  );

  const resourceKey = $derived.by(() => {
    if (!target) return "";
    if (target.kind === "svc") return target.id.startsWith("svc:") ? target.id : `svc:${target.id}`;
    return target.id.startsWith("share:") ? target.id : `share:${target.id}`;
  });

  const activeGrants = $derived.by(() => {
    const t = target;
    if (!t) return [];
    const bareId = t.id;
    return app.grants.issued.filter(
      (g) => !g.revoked && (g.resource === resourceKey || g.resource === bareId),
    );
  });

  const activeTempShares = $derived.by(() => {
    if (!target || target.kind !== "svc") return [];
    const list = app.tempShares.managed.length > 0 ? app.tempShares.managed : app.tempShares.mine;
    return list.filter(
      (s) =>
        s.service_id === target.id &&
        !s.revoked &&
        s.expires_at > now &&
        s.used_count < s.max_uses,
    );
  });

  const currentShare = $derived(
    isShare && target ? app.shares.find((s) => s.id === target.id) : undefined,
  );
  const currentBindConv = $derived(currentShare?.bindConv ?? target?.bindConv ?? "");

  const remaining = $derived(
    app.tempCreated ? Math.max(0, Math.floor((app.tempCreated.expires_at - now) / 1000)) : 0,
  );
  const qrDataUrl = $derived.by(() => {
    const created = app.tempCreated;
    if (!created) return "";
    const qr = qrcode(0, "M");
    qr.addData(created.url);
    qr.make();
    return qr.createDataURL(6, 12);
  });

  function fmt(sec: number): string {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${m}:${String(s).padStart(2, "0")}`;
  }

  function convName(id: string): string {
    const bare = id.replace(/^conv:/, "");
    const hit = app.convs.find((c) => c.id === bare);
    return hit ? hit.name || "未命名群" : bare.length > 8 ? `${bare.slice(0, 8)}…` : bare;
  }

  function principalLabel(p: string): string {
    if (p.startsWith("conv:")) return `群「${convName(p)}」`;
    if (p.startsWith("user:")) {
      const id = p.slice(5);
      return id === app.meId ? "我自己" : app.displayName(id);
    }
    return p;
  }

  function permLabel(p: string): string {
    if (p === "svc:forward") return "连接 + 允许再临时转发";
    if (p === "svc:connect") return "仅连接";
    if (p === "dav:mount") return "目录访问 / 挂载";
    if (p === "file:read") return "只读";
    return p;
  }

  function remain(expMs: number, kind?: string): string {
    if (!expMs || kind === "acl") return "长期有效";
    const left = Math.floor((expMs - now) / 1000);
    if (left <= 0) return "已过期";
    if (left > 86400 * 30) return `${Math.round(left / 86400 / 30)} 个月`;
    if (left > 3600) return `${Math.round(left / 3600)} 小时`;
    return `${Math.max(1, Math.round(left / 60))} 分钟`;
  }

  function search(): void {
    if (audience !== "user") return;
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      void app.search(q);
    }, 220);
  }

  async function submitGrant(): Promise<void> {
    if (!picked || !target) return;
    busy = true;
    app.error = null;
    if (target.kind === "svc") {
      const ok = await app.shareService(picked.id, audience, perm, target.id);
      if (ok) {
        picked = null;
        q = "";
      }
    } else {
      const ok = await app.shareDirectoryToTarget(target.id, picked.id, audience);
      if (ok) {
        picked = null;
        q = "";
      }
    }
    busy = false;
  }

  async function bindShare(): Promise<void> {
    if (!target || target.kind !== "share" || !bindConvSel) return;
    busy = true;
    await app.bindShareToConv(target.id, bindConvSel);
    bindConvSel = "";
    busy = false;
  }

  async function unbindShare(): Promise<void> {
    if (!target || target.kind !== "share") return;
    busy = true;
    confirmUnbind = false;
    await app.unbindShare(target.id);
    busy = false;
  }

  async function generateTemp(): Promise<void> {
    if (busy || !target || target.kind !== "svc") return;
    busy = true;
    copied = false;
    await app.createTempShare(ttl);
    busy = false;
    await tick();
  }

  async function copyLink(): Promise<void> {
    const url = app.tempCreated?.url;
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      copied = true;
    } catch {
      copied = false;
    }
  }

  async function stopTempCreated(): Promise<void> {
    const id = app.tempCreated?.id;
    if (!id) return;
    await app.revokeTempShare(id);
    app.tempCreated = null;
  }

  function close(): void {
    app.closeShareDialog();
  }
</script>

{#if target}
  <Dialog
    title={isShare ? `分享目录「${target.name}」` : `分享服务「${target.name}」`}
    dismissOnBackdrop={tab !== "temp" || !app.tempCreated}
    onclose={close}
  >
    {#if isSvc && target.canGrant && target.canTempForward}
      <div class="seg seg--full" role="tablist" style="margin-bottom:12px">
        <button class="seg__i" class:seg__i--on={tab === "grant"} type="button" role="tab" aria-selected={tab === "grant"} onclick={() => { tab = "grant"; app.error = null; }}>
          授权给成员 / 群
        </button>
        <button class="seg__i" class:seg__i--on={tab === "temp"} type="button" role="tab" aria-selected={tab === "temp"} onclick={() => { tab = "temp"; app.error = null; }}>
          临时访客二维码
        </button>
      </div>
    {/if}

    {#if isShare}
      <div class="dlg__section" style="margin-bottom:14px;padding-bottom:12px;border-bottom:1px solid var(--border)">
        <div class="tlabel" style="margin-bottom:6px">主挂载群</div>
        {#if currentBindConv}
          <div class="dlg__row" style="align-items:center;justify-content:space-between">
            <span class="frow__name">已绑定到「{convName(currentBindConv)}」</span>
            {#if confirmUnbind}
              <div style="display:flex;gap:8px">
                <button class="link link--danger" type="button" disabled={busy} onclick={unbindShare}>确认解绑</button>
                <button class="link" type="button" onclick={() => (confirmUnbind = false)}>取消</button>
              </div>
            {:else}
              <button class="link" type="button" onclick={() => (confirmUnbind = true)}>解绑</button>
            {/if}
          </div>
        {:else}
          <div class="dlg__row">
            <select class="input" bind:value={bindConvSel} aria-label="选择主挂载群">
              <option value="">选择要绑定的群…</option>
              {#each app.convs as c (c.id)}
                <option value={c.id}>{c.name}</option>
              {/each}
            </select>
            <button class="btn btn--sm" type="button" disabled={!bindConvSel || busy} onclick={bindShare}>绑定</button>
          </div>
        {/if}
      </div>
    {/if}

    {#if tab === "grant" && target.canGrant}
      <div class="tlabel" style="margin-bottom:6px">{isShare ? "授权给更多成员 / 其他群（长期策略）" : "授权对象"}</div>
      <div class="seg seg--full" style="margin-bottom:10px">
        <button class="seg__i" class:seg__i--on={audience === "user"} type="button" onclick={() => { audience = "user"; picked = null; app.error = null; }}>给某人</button>
        <button class="seg__i" class:seg__i--on={audience === "conv"} type="button" onclick={() => { audience = "conv"; picked = null; app.error = null; }}>给某个群</button>
      </div>

      {#if isSvc}
        <div class="seg seg--full" role="radiogroup" aria-label="授权权限" style="margin-bottom:10px">
          <button class="seg__i" class:seg__i--on={perm === "svc:connect"} type="button" onclick={() => (perm = "svc:connect")}>仅连接</button>
          <button class="seg__i" class:seg__i--on={perm === "svc:forward"} type="button" onclick={() => (perm = "svc:forward")}>允许再临时转发</button>
        </div>
      {/if}

      {#if audience === "user"}
        <p class="dlg__lede">
          {#if isShare}对方可长期访问并挂载该目录，直到你撤销。{:else}对方 2 小时内可使用该服务，到期自动失效。{/if}
        </p>
        <div class="dlg__row">
          <input class="input" bind:value={q} oninput={search} placeholder="搜索用户名" aria-label="搜索授权对象" />
        </div>
        {#if users.length > 0}
          <ul class="pick">
            {#each users as u (u.userId)}
              <li>
                <button class="pick__i" class:pick__i--on={picked?.id === u.userId} type="button" onclick={() => (picked = { id: u.userId, name: u.name })}>
                  {u.name}<span class="pick__sub">{u.userId}</span>
                </button>
              </li>
            {/each}
          </ul>
        {:else if q.trim()}
          <p class="dlg__foot">没找到这个人。</p>
        {/if}
      {:else}
        <p class="dlg__lede">群成员都能使用，退群即失效；授权长期有效，直到你撤销。</p>
        {#if app.groups.length === 0}
          <p class="dlg__foot">你还没有群。</p>
        {:else}
          <ul class="pick">
            {#each app.groups as g (g.id)}
              <li>
                <button class="pick__i" class:pick__i--on={picked?.id === g.id} type="button" onclick={() => (picked = { id: g.id, name: g.name })}>
                  {g.name}<span class="pick__sub">{g.members} 人</span>
                </button>
              </li>
            {/each}
          </ul>
        {/if}
      {/if}

      <div class="dlg__row" style="margin-top:10px;justify-content:flex-end">
        <button class="btn btn--sm" type="button" disabled={!picked || busy} onclick={submitGrant}>
          {busy ? "授权中…" : picked ? `授权给 ${picked.name}` : "选一个目标"}
        </button>
      </div>
    {:else if tab === "temp" && isSvc && target.canTempForward}
      <p class="dlg__lede">
        生成一次性链接或二维码供访客临时访问；到期自动失效，也可随时停止。不会把登录凭证放进二维码。
      </p>
      <div class="dlg__row">
        <label class="tlabel" for="share-temp-ttl">有效时间</label>
        <select id="share-temp-ttl" class="input" bind:value={ttl} disabled={busy || Boolean(app.tempCreated)}>
          <option value={300}>5 分钟</option>
          <option value={600}>10 分钟</option>
          <option value={900}>15 分钟</option>
          <option value={1800}>30 分钟</option>
        </select>
        {#if !app.tempCreated}
          <button class="btn btn--sm" type="button" disabled={busy} onclick={generateTemp}>
            {busy ? "生成中…" : "生成二维码"}
          </button>
        {/if}
      </div>

      {#if app.tempCreated}
        <div class="tempshare__card">
          {#if qrDataUrl}
            <img class="tempshare__qr" src={qrDataUrl} alt="临时分享二维码，请用手机扫码" width="210" height="210" />
          {/if}
          <div class="tempshare__meta">
            <span class="frow__sub">{remaining > 0 ? `剩余 ${fmt(remaining)}` : "已过期，请重新生成"}</span>
          </div>
          <div class="dlg__row">
            <input class="input tempshare__url" readonly value={app.tempCreated.url} aria-label="临时分享链接" />
            <button class="btn btn--sm" type="button" disabled={remaining <= 0} onclick={copyLink}>{copied ? "已复制" : "复制链接"}</button>
            {#if remaining <= 0}
              <button class="btn btn--sm" type="button" disabled={busy} onclick={generateTemp}>重新生成</button>
            {/if}
          </div>
          <div class="dlg__row" style="justify-content:flex-end;margin-top:8px">
            <button class="btn btn--sm btn--danger" type="button" onclick={stopTempCreated}>停止此次分享</button>
          </div>
        </div>
      {/if}
    {/if}

    {#if activeGrants.length > 0 || activeTempShares.length > 0}
      <div class="dlg__section" style="margin-top:14px;padding-top:12px;border-top:1px solid var(--border)">
        <div class="tlabel" style="margin-bottom:6px">已生效授权（{activeGrants.length + activeTempShares.length}）</div>
        <ul class="flist">
          {#each activeGrants as g (g.id)}
            <li class="frow">
              <div class="frow__meta">
                <span class="frow__name">{principalLabel(g.principal)}</span>
                <span class="frow__sub">{permLabel(g.perm)} · {remain(g.exp, g.kind)}</span>
              </div>
              <div class="frow__act">
                {#if confirmGrant === g.id}
                  <button class="link link--danger" type="button" onclick={() => { confirmGrant = null; void app.revokeGrant(g.id); }}>确认撤销</button>
                  <button class="link" type="button" onclick={() => (confirmGrant = null)}>取消</button>
                {:else}
                  <button class="link link--danger" type="button" onclick={() => (confirmGrant = g.id)}>撤销</button>
                {/if}
              </div>
            </li>
          {/each}
          {#each activeTempShares as t (t.id)}
            <li class="frow">
              <div class="frow__meta">
                <span class="frow__name">临时访客二维码</span>
                <span class="frow__sub">剩余 {fmt(Math.max(0, Math.floor((t.expires_at - now) / 1000)))}</span>
              </div>
              <div class="frow__act">
                {#if confirmTemp === t.id}
                  <button class="link link--danger" type="button" onclick={() => { confirmTemp = null; void app.revokeTempShare(t.id); }}>确认停止</button>
                  <button class="link" type="button" onclick={() => (confirmTemp = null)}>取消</button>
                {:else}
                  <button class="link link--danger" type="button" onclick={() => (confirmTemp = t.id)}>停止</button>
                {/if}
              </div>
            </li>
          {/each}
        </ul>
      </div>
    {/if}

    {#if app.error}
      <p class="dlg__foot" style="color:var(--negative)">{app.error}</p>
    {/if}

    <div class="dlg__actions">
      <button class="btn btn--text" type="button" onclick={close}>关闭</button>
    </div>
  </Dialog>
{/if}
