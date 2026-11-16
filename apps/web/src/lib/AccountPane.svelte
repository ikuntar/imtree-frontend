<script lang="ts">
  /**
   * AccountPane.svelte:设备与账号(DESIGN §11.6),外加授权盘点与共享目录。
   *
   * 硬规矩:
   *  - 本机设备不可吊销(服务端也会 400),按钮禁用并说明「请用登出」;
   *  - 改密副作用 = 除本机外全部下线,要说清楚;
   *  - 群授权的目标显示**群名**,拿不到就显示 id 尾巴,不显示 `conv:xxx` 原串。
   */
  import { app } from "./state.svelte.ts";
  import { shortTime } from "./format.ts";

  let oldPwd = $state("");
  let newPwd = $state("");
  let confirmPwd = $state("");
  let pwdMsg = $state<string | null>(null);
  let busy = $state(false);
  let confirmLogout = $state(false);
  /** 每个目录行选择的"挂到哪个会话"(会话 id)。 */
  let bindTarget = $state<Record<string, string>>({});
  /** 待确认解绑的目录 id(解绑后属主暂时也看不见它,见后端 #17,所以先确认)。 */
  let confirmUnbind = $state<string | null>(null);

  /** 桌面壳 API(浏览器里没有 → 挂载按钮不渲染)。 */
  type ShellApi = {
    MapService(serviceId: string, port: number): Promise<string>;
    StartMount(specs: Array<{ prefix: string; upstream: string }>): Promise<string>;
    MountDrive(drive: string): Promise<void>;
    UnmountDrive(drive: string): Promise<void>;
    WebClientReady(): Promise<boolean>;
  };
  const shell = $derived((globalThis as unknown as { go?: { main?: { App?: ShellApi } } }).go?.main?.App);
  let mountBusy = $state(false);
  /** 选项:是否自动尝试挂盘符(默认试一次,失败不弹 UAC,直接退到内置浏览)。 */
  let autoMount = $state(localStorage.getItem("imtree.automount") !== "0");
  function setAutoMount(v: boolean): void {
    autoMount = v;
    localStorage.setItem("imtree.automount", v ? "1" : "0");
  }
  /** 内置浏览(盘符不可用时的兜底):聚合根地址 + 当前路径 + 列表。 */
  let browseRoot = $state("");
  let browsePath = $state("/");
  let browseEntries = $state<Array<{ name: string; dir: boolean; size: number; href: string }>>([]);
  let browseBusy = $state(false);

  async function browseTo(path: string): Promise<void> {
    if (!browseRoot) return;
    browseBusy = true;
    browsePath = path;
    try {
      const r = await fetch(`${browseRoot}/__list?p=${encodeURIComponent(path)}`);
      const data = (await r.json()) as { entries?: typeof browseEntries };
      browseEntries = data.entries ?? [];
    } catch (e) {
      app.error = e instanceof Error ? e.message : String(e);
      browseEntries = [];
    } finally {
      browseBusy = false;
    }
  }

  /**
   * 把所有可见共享目录聚合到**一个**盘符:每个目录按名字挂到聚合根下,
   * 上游用该目录所在节点的 WebDAV 服务映射端口(按需映射,不预开)。
   */
  async function mountAll(): Promise<void> {
    if (!shell) return;
    app.error = null;
    mountBusy = true;
    try {
      const specs: Array<{ prefix: string; upstream: string }> = [];
      const missing: string[] = [];
      for (const sh of app.shares) {
        const svc = app.services.find((x) => x.serviceId === `${sh.nodeId}:webdav`);
        if (!svc) {
          missing.push(sh.name);
          continue;
        }
        const addr = await shell.MapService(svc.serviceId, 0);
        specs.push({ prefix: sh.name, upstream: addr });
      }
      if (specs.length === 0) {
        app.error = missing.length
          ? `这些目录所在节点没有注册 WebDAV 服务:${missing.join("、")}`
          : "没有可挂载的共享目录。";
        return;
      }
      const root = await shell.StartMount(specs);
      // 按约定:默认尝试一次挂盘符,但**绝不触发 UAC**;不行就退到应用内浏览。
      const ready = autoMount ? await shell.WebClientReady() : false;
      if (ready) {
        try {
          await shell.MountDrive("W:");
          app.notice = `已挂到 W:(聚合了 ${specs.length} 个目录${missing.length ? `,${missing.length} 个缺 WebDAV 服务` : ""})`;
          return;
        } catch (e) {
          app.notice = `挂盘符失败(${e instanceof Error ? e.message : String(e)}),改用应用内浏览。`;
        }
      } else if (!autoMount) {
        app.notice = "按设置不挂盘符,用应用内浏览。";
      } else {
        app.notice = "WebClient 未运行(不触发 UAC),改用应用内浏览。";
      }
      browseRoot = root;
      await browseTo("/");
    } catch (e) {
      app.error = e instanceof Error ? e.message : String(e);
    } finally {
      mountBusy = false;
    }
  }

  async function unmountAll(): Promise<void> {
    if (!shell) return;
    mountBusy = true;
    try {
      await shell.UnmountDrive("W:");
      app.notice = "已断开 W:。";
    } catch (e) {
      app.error = e instanceof Error ? e.message : String(e);
    } finally {
      mountBusy = false;
    }
  }

  $effect(() => {
    if (!app.demo && app.screen === "me") void app.loadAccount();
  });

  function convName(id: string): string {
    const bare = id.replace(/^conv:/, "");
    const hit = app.convs.find((c) => c.id === bare);
    if (hit) return hit.name || "未命名群";
    return bare.length > 8 ? `${bare.slice(0, 8)}…` : bare;
  }

  /** principal → 人话。 */
  function principalLabel(p: string): string {
    if (p.startsWith("conv:")) return `群「${convName(p)}」`;
    if (p.startsWith("user:")) {
      const id = p.slice(5);
      return id === app.meId ? "我自己" : id;
    }
    return p;
  }

  function resourceLabel(r: string): string {
    return r.replace(/^svc:/, "");
  }

  /** 剩余时间(秒级 exp;到 0 就是已过期)。 */
  function remain(exp: number): string {
    if (!exp) return "长期";
    const left = exp - Math.floor(Date.now() / 1000);
    if (left <= 0) return "已过期";
    if (left > 86400 * 30) return `${Math.round(left / 86400 / 30)} 个月`;
    if (left > 3600) return `${Math.round(left / 3600)} 小时`;
    return `${Math.max(1, Math.round(left / 60))} 分钟`;
  }

  async function savePassword(): Promise<void> {
    pwdMsg = null;
    if (!oldPwd || !newPwd) {
      pwdMsg = "旧口令和新口令都要填。";
      return;
    }
    if (newPwd !== confirmPwd) {
      pwdMsg = "两次输入的新口令不一样。";
      return;
    }
    busy = true;
    const ok = await app.changePassword(oldPwd, newPwd);
    busy = false;
    if (ok) {
      oldPwd = newPwd = confirmPwd = "";
      pwdMsg = "已改好:其他设备都下线了,这台保持登录。";
    }
  }
</script>

<div class="acct">
  <section class="acct__block">
    <h2>设备</h2>
    {#if app.devices.length === 0}
      <p class="acct__hint">没有设备记录(或还在加载)。</p>
    {:else}
      <ul class="flist">
        {#each app.devices as d (d.id)}
          <li class="frow">
            <div class="frow__ic" aria-hidden="true">{d.current ? "本" : "设"}</div>
            <div class="frow__meta">
              <span class="frow__name">
                {d.ua || "未知设备"}
                {#if d.current}<span class="badge badge--own">本机</span>{/if}
              </span>
              <span class="frow__sub">
                {d.lastSeen ? `最后活跃 ${shortTime(d.lastSeen * 1000)}` : "从未活跃"}
              </span>
            </div>
            <div class="frow__act">
              {#if d.current}
                <span class="frow__sub">当前设备(要下线请用登出)</span>
              {:else}
                <button class="link link--danger" type="button" onclick={() => app.revokeDevice(d.id)}>吊销</button>
              {/if}
            </div>
          </li>
        {/each}
      </ul>
    {/if}
  </section>

  <section class="acct__block">
    <h2>改口令</h2>
    <p class="acct__hint">改完之后,除这台设备外的其它设备全部下线。</p>
    <div class="acct__form">
      <input class="input" type="password" bind:value={oldPwd} placeholder="旧口令" aria-label="旧口令" />
      <input class="input" type="password" bind:value={newPwd} placeholder="新口令" aria-label="新口令" />
      <input class="input" type="password" bind:value={confirmPwd} placeholder="再输一次新口令" aria-label="确认新口令" />
      <button class="btn btn--sm" type="button" disabled={busy} onclick={savePassword}>改口令</button>
    </div>
    {#if pwdMsg}<p class="acct__msg">{pwdMsg}</p>{/if}
  </section>

  <section class="acct__block">
    <h2>我发出的授权</h2>
    {#if app.grants.issued.length === 0}
      <p class="acct__hint">还没分享过服务。到"服务"页点某张卡上的"分享"。</p>
    {:else}
      <ul class="flist">
        {#each app.grants.issued as g (g.id)}
          <li class="frow" class:frow--dim={g.revoked}>
            <div class="frow__meta">
              <span class="frow__name">
                {resourceLabel(g.resource)} <span class="frow__sub">→ {principalLabel(g.principal)}</span>
              </span>
              <span class="frow__sub">
                {#if g.revoked}
                  已撤销
                {:else if g.principal.startsWith("conv:")}
                  长期有效 · 群成员都能用,退群即失效
                {:else}
                  有效 · {remain(g.exp)}
                {/if}
              </span>
            </div>
            <div class="frow__act">
              {#if !g.revoked}
                <button class="link link--danger" type="button" onclick={() => app.revokeGrant(g.id)}>撤销</button>
              {/if}
            </div>
          </li>
        {/each}
      </ul>
    {/if}
  </section>

  <section class="acct__block">
    <h2>我持有的授权</h2>
    {#if app.grants.held.length === 0}
      <p class="acct__hint">别人还没分享服务给你。</p>
    {:else}
      <ul class="flist">
        {#each app.grants.held as g (g.id)}
          <li class="frow" class:frow--dim={g.revoked}>
            <div class="frow__meta">
              <span class="frow__name">{resourceLabel(g.resource)}</span>
              <span class="frow__sub">{g.revoked ? "已撤销" : `有效 · ${remain(g.exp)}`}</span>
            </div>
          </li>
        {/each}
      </ul>
    {/if}
  </section>

  {#if app.notice}
    <div class="notice">
      {app.notice}
      <button class="btn btn--text" type="button" onclick={() => (app.notice = "")}>知道了</button>
    </div>
  {/if}

  <section class="acct__block">
    <h2>共享目录</h2>
    <p class="acct__hint">
      目录属于属主,不跟着群走:挂到某个会话只是让该会话成员看见;也可以按授权给个人/别的群(多受众)。
    </p>
    {#if shell && app.shares.length > 0}
      <div class="acct__form">
        <button class="btn btn--sm" type="button" disabled={mountBusy} onclick={mountAll}>
          全部挂到 W:
        </button>
        <button class="btn btn--text btn--sm" type="button" disabled={mountBusy} onclick={unmountAll}>断开 W:</button>
        <span class="frow__sub">只占一个盘符;每个目录是 W: 下的一个文件夹</span>
        <label class="frow__sub" style="display:flex;gap:6px;align-items:center">
          <input type="checkbox" checked={autoMount} onchange={(e) => setAutoMount((e.currentTarget as HTMLInputElement).checked)} />
          自动尝试挂盘符(失败不弹 UAC)
        </label>
      </div>
    {/if}
    {#if app.shares.length === 0}
      <p class="acct__hint">没有可挂载的共享目录(由节点侧配置)。</p>
    {:else}
      <ul class="flist">
        {#each app.shares as s (s.id)}
          <li class="frow" class:frow--dim={!s.online}>
            <div class="frow__ic" aria-hidden="true">目</div>
            <div class="frow__meta">
              <span class="frow__name">{s.name} <span class="frow__sub">{s.node}</span></span>
              <span class="frow__sub">
                {s.path}
                {#if s.reason === "owner"}
                  · 我的目录{#if s.bindConv}{" · "}挂在本群「{convName(s.bindConv)}」{:else}{" · "}未挂载{/if}
                {:else if s.reason === "bind_conv"}· 挂在本群「{convName(s.bindConv)}」
                {:else if s.reason === "grant"}· 授权可见
                {:else}· 公共目录{/if}
                {#if !s.online}· 节点离线,恢复后可用{/if}
              </span>
            </div>
            <div class="frow__act">
              {#if s.bindConv}
                {#if confirmUnbind === s.id}
                  <button class="link link--danger" type="button" onclick={() => { confirmUnbind = null; void app.unbindShare(s.id); }}>确认解绑</button>
                  <button class="link" type="button" onclick={() => (confirmUnbind = null)}>算了</button>
                {:else}
                  <button class="link" type="button" onclick={() => (confirmUnbind = s.id)}>解绑</button>
                {/if}
              {:else}
                <select class="input" style="max-width:150px" aria-label={`把 ${s.name} 挂到会话`} bind:value={bindTarget[s.id]}>
                  <option value="">挂到…</option>
                  {#each app.convs as c (c.id)}
                    <option value={c.id}>{c.name}</option>
                  {/each}
                </select>
                <button
                  class="link"
                  type="button"
                  disabled={!bindTarget[s.id]}
                  onclick={() => app.bindShareToConv(s.id, bindTarget[s.id])}>挂载</button>
              {/if}
            </div>
          </li>
        {/each}
      </ul>
    {/if}
  </section>

  {#if browseRoot}
    <section class="acct__block">
      <h2>浏览共享目录(不挂盘符)</h2>
      <p class="acct__hint">
        当前:{browsePath}
        <button class="btn btn--text btn--sm" type="button" onclick={() => {
          const parts = browsePath.replace(/\/$/, "").split("/").filter(Boolean);
          parts.pop();
          void browseTo(parts.length ? "/" + parts.join("/") + "/" : "/");
        }}>上一级</button>
        <button class="btn btn--text btn--sm" type="button" onclick={() => { browseRoot = ""; browseEntries = []; }}>关闭</button>
        {#if browseBusy}· 读取中…{/if}
      </p>
      {#if browseEntries.length === 0}
        <p class="acct__hint">这个目录是空的,或者上游不支持 WebDAV 列目录。</p>
      {:else}
        <ul class="flist">
          {#each browseEntries as e (e.href)}
            <li class="frow">
              <div class="frow__ic" aria-hidden="true">{e.dir ? "目" : "文"}</div>
              <div class="frow__meta">
                <span class="frow__name">{e.name}</span>
                <span class="frow__sub">{e.dir ? "目录" : `${e.size} B`}</span>
              </div>
              <div class="frow__act">
                {#if e.dir}
                  <button class="link" type="button" onclick={() => browseTo(browsePath.replace(/\/$/, "") + "/" + e.name + "/")}>进入</button>
                {:else}
                  <a class="link" href={browseRoot + e.href} target="_blank" rel="noreferrer">下载</a>
                {/if}
              </div>
            </li>
          {/each}
        </ul>
      {/if}
    </section>
  {/if}

  <section class="acct__block">
    <h2>登出</h2>
    {#if confirmLogout}
      <p class="acct__hint">登出后要重新输口令;本地缓存的消息不会删,重登同一账号还在。</p>
      <div class="acct__form">
        <button class="btn btn--sm" type="button" onclick={() => { confirmLogout = false; void app.logout(); }}>确认登出</button>
        <button class="btn btn--text btn--sm" type="button" onclick={() => (confirmLogout = false)}>算了</button>
      </div>
    {:else}
      <button class="btn btn--sm btn--quiet" type="button" onclick={() => (confirmLogout = true)}>登出</button>
    {/if}
  </section>
</div>
