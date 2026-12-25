<script lang="ts">
  /**
   * AccountPane.svelte:设备与账号(DESIGN §11.6),外加授权盘点与共享目录。
   *
   * 硬规矩:
   *  - 本机设备不可吊销(服务端也会 400),按钮禁用并说明「请用登出」;
   *  - 改密副作用 = 除本机外全部下线,要说清楚;
   *  - 群授权的目标显示**群名**,拿不到就显示 id 尾巴,不显示 `conv:xxx` 原串。
   */
  import { onDestroy } from "svelte";
  import { app } from "./state.svelte.ts";
  import { buildMountSpecs } from "./stores/errors.ts";
  import { shortTime } from "./format.ts";

  type Msg = { text: string; kind: "ok" | "err" };

  let pwdMethod = $state<"password" | "email_code">("password");
  let oldPwd = $state("");
  let pwdEmailCode = $state("");
  let newPwd = $state("");
  let confirmPwd = $state("");
  let pwdMsg = $state<Msg | null>(null);
  let pwdCodeBusy = $state(false);
  let pwdCooldown = $state(0);

  let emailAuthMethod = $state<"password" | "old_email_code">("password");
  let emailPwd = $state("");
  let oldEmailCode = $state("");
  let newEmail = $state("");
  let newEmailCode = $state("");
  let emailMsg = $state<Msg | null>(null);
  let emailBusy = $state(false);
  let oldEmailCodeBusy = $state(false);
  let newEmailCodeBusy = $state(false);
  let oldEmailCooldown = $state(0);
  let newEmailCooldown = $state(0);
  let copiedId = $state(false);

  const timers: Record<string, ReturnType<typeof setInterval> | null> = {
    pwd: null,
    oldEmail: null,
    newEmail: null,
  };
  onDestroy(() => {
    for (const k of Object.keys(timers)) {
      if (timers[k]) clearInterval(timers[k]!);
    }
  });
  function runCooldown(key: "pwd" | "oldEmail" | "newEmail", secs: number, setVal: (v: number) => void): void {
    if (timers[key]) clearInterval(timers[key]!);
    let left = Math.max(1, Math.floor(secs || 60));
    setVal(left);
    timers[key] = setInterval(() => {
      left -= 1;
      if (left <= 0) {
        setVal(0);
        if (timers[key]) {
          clearInterval(timers[key]!);
          timers[key] = null;
        }
      } else {
        setVal(left);
      }
    }, 1000);
  }
  async function copyUserId(): Promise<void> {
    if (!app.meId) return;
    try {
      await navigator.clipboard.writeText(app.meId);
      copiedId = true;
      setTimeout(() => (copiedId = false), 2000);
    } catch {
      app.error = "浏览器不让复制:请手动选中用户 ID。";
    }
  }
  let busy = $state(false);
  let confirmLogout = $state(false);
  /** 吊销设备 / 吊销节点 / 撤销授权都要点两次(误点一次不可逆)。 */
  let confirmDevice = $state<string | null>(null);
  let confirmNode = $state<string | null>(null);
  let confirmGrant = $state<string | null>(null);
  let localNodeId = $state("");
  /** 每个目录行选择的"挂到哪个会话"(会话 id)。 */
  let bindTarget = $state<Record<string, string>>({});
  /** 待确认解绑的目录 id(解绑后属主暂时也看不见它,见后端 #17,所以先确认)。 */
  let confirmUnbind = $state<string | null>(null);

  /** 桌面壳 API(浏览器里没有 → 挂载按钮不渲染)。 */
  type ShellApi = {
    MapService(serviceId: string, port: number): Promise<string>;
    UnmapService?(serviceId: string): Promise<void>;
    StartMount(specs: Array<{ prefix: string; upstream: string }>): Promise<string>;
    StopMount?(): Promise<void>;
    MountDrive(drive: string): Promise<void>;
    UnmountDrive(drive: string): Promise<void>;
    WebClientReady(): Promise<boolean>;
    NodeStatus?(): Promise<{ nodeId: string }>;
    NodeReset?(): Promise<void>;
  };
  const shell = $derived((globalThis as unknown as { go?: { main?: { App?: ShellApi } } }).go?.main?.App);
  /** 只有壳同时提供挂载/聚合接口时才显示盘符控件(旧壳/手机壳没有)。 */
  const canMountDrive = $derived(typeof shell?.MountDrive === "function" && typeof shell?.StartMount === "function");
  let mountBusy = $state(false);
  const DRIVE_LETTERS = Array.from({ length: 23 }, (_, i) => `${String.fromCharCode(68 + i)}:`);
  const savedDrive = localStorage.getItem("imtree.mountDrive") || "W:";
  let driveLetter = $state(DRIVE_LETTERS.includes(savedDrive) ? savedDrive : "W:");
  function setDrive(v: string): void {
    if (!DRIVE_LETTERS.includes(v)) return;
    driveLetter = v;
    localStorage.setItem("imtree.mountDrive", v);
  }
  let mountedServiceIds: string[] = [];
  /** 选项:是否自动尝试挂盘符(默认试一次,失败不弹 UAC,直接退到内置浏览)。 */
  let autoMount = $state(localStorage.getItem("imtree.automount") !== "0");
  function setAutoMount(v: boolean): void {
    autoMount = v;
    localStorage.setItem("imtree.automount", v ? "1" : "0");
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
      // 刚进页面时服务清单可能还没到:先补一次,否则会把"缺 WebDAV 服务"误报给用户
      if (app.services.length === 0) await app.loadServiceData();
      const { specs, missing, mappedServiceIds } = await buildMountSpecs(
        app.shares,
        app.services,
        (sid) => shell.MapService(sid, 0),
      );
      mountedServiceIds = mappedServiceIds;
      if (specs.length === 0) {
        app.error = missing.length
          ? `这些目录所在节点没有注册 WebDAV 服务:${missing.join("、")}`
          : "没有可挂载的共享目录。";
        return;
      }
      await shell.StartMount(specs);
      // 按约定:默认尝试一次挂盘符,但**绝不触发 UAC**;不行就退到应用内浏览。
      const ready = autoMount ? await shell.WebClientReady() : false;
      if (ready) {
        try {
          await shell.MountDrive(driveLetter);
          app.notice = `已挂到 ${driveLetter}(聚合了 ${specs.length} 个目录${missing.length ? `,${missing.length} 个缺 WebDAV 服务` : ""})`;
          return;
        } catch (e) {
          app.notice = `挂盘符失败(${e instanceof Error ? e.message : String(e)}),改用应用内浏览。`;
        }
      } else if (!autoMount) {
        app.notice = "按设置不挂盘符,用应用内浏览。";
      } else {
        app.notice = "WebClient 未运行(不触发 UAC),改用应用内浏览。";
      }
      // 浏览统一收在「文件 → 共享目录」;保留上面已给出的原因,只追加跳转说明
      app.notice = (app.notice ? app.notice + " " : "") + "已切到“文件 → 共享目录”浏览。";
      app.filesTab = "shared";
      app.screen = "files";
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
      await shell.UnmountDrive(driveLetter).catch(() => {});
      await shell.StopMount?.().catch(() => {});
      const toUnmap = new Set([
        ...mountedServiceIds,
        ...app.services
          .filter((s) => s.serviceId.endsWith(":webdav") || s.serviceId.startsWith("share:"))
          .map((s) => s.serviceId),
      ]);
      for (const sid of toUnmap) {
        await shell.UnmapService?.(sid).catch(() => {});
      }
      mountedServiceIds = [];
      app.notice = `已断开 ${driveLetter} 并停止共享挂载与端口。`;
    } catch (e) {
      app.error = e instanceof Error ? e.message : String(e);
    } finally {
      mountBusy = false;
    }
  }

  $effect(() => {
    if (!app.demo && app.screen === "me") {
      void app.loadAccount();
      if (typeof shell?.NodeStatus === "function") {
        void shell.NodeStatus().then((st) => (localNodeId = st?.nodeId ?? "")).catch(() => {});
      }
    }
  });

  async function revokeMyNode(id: string): Promise<void> {
    confirmNode = null;
    await app.revokeNode(id);
    if (localNodeId && localNodeId === id && typeof shell?.NodeReset === "function") {
      await shell.NodeReset().catch(() => {});
      localNodeId = "";
    }
  }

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
      return id === app.meId ? "我自己" : app.displayName(id);
    }
    return p;
  }

  function serviceNameOf(resource: string): string {
    const id = resource.replace(/^svc:/, "");
    return app.services.find((s) => s.serviceId === id)?.name ?? id;
  }

  /** 剩余时间(毫秒级 exp;到 0 就是已过期)。 */
  function remain(expMs: number): string {
    if (!expMs) return "长期";
    const left = Math.floor((expMs - Date.now()) / 1000);
    if (left <= 0) return "已过期";
    if (left > 86400 * 30) return `${Math.round(left / 86400 / 30)} 个月`;
    if (left > 3600) return `${Math.round(left / 3600)} 小时`;
    return `${Math.max(1, Math.round(left / 60))} 分钟`;
  }

  async function sendPwdCode(): Promise<void> {
    pwdMsg = null;
    app.error = null;
    if (!app.meEmail) {
      pwdMsg = { text: "请先在下方绑定邮箱。", kind: "err" };
      return;
    }
    pwdCodeBusy = true;
    const cd = await app.sendAccountEmailCode("change_password");
    pwdCodeBusy = false;
    if (cd !== null) {
      runCooldown("pwd", cd, (v) => (pwdCooldown = v));
      pwdMsg = { text: "验证码已发送到当前绑定邮箱。", kind: "ok" };
    }
  }

  async function savePassword(): Promise<void> {
    pwdMsg = null;
    app.error = null;
    if (!newPwd) {
      pwdMsg = { text: "新口令不能为空。", kind: "err" };
      return;
    }
    if ([...newPwd].length < 8) {
      pwdMsg = { text: "新口令至少需要 8 位字符。", kind: "err" };
      return;
    }
    if (newPwd !== confirmPwd) {
      pwdMsg = { text: "两次输入的新口令不一样。", kind: "err" };
      return;
    }
    let ok = false;
    busy = true;
    if (pwdMethod === "email_code") {
      if (!app.meEmail) {
        pwdMsg = { text: "请先在下方绑定邮箱。", kind: "err" };
        busy = false;
        return;
      }
      if (!pwdEmailCode.trim()) {
        pwdMsg = { text: "请输入邮箱验证码。", kind: "err" };
        busy = false;
        return;
      }
      ok = await app.changePasswordByEmailCode(pwdEmailCode.trim(), newPwd);
    } else {
      if (!oldPwd) {
        pwdMsg = { text: "旧口令不能为空。", kind: "err" };
        busy = false;
        return;
      }
      ok = await app.changePassword(oldPwd, newPwd);
    }
    busy = false;
    if (ok) {
      oldPwd = pwdEmailCode = newPwd = confirmPwd = "";
      pwdMsg = { text: "已改好:其他设备都下线了,这台保持登录。", kind: "ok" };
    }
  }

  async function sendOldEmailCode(): Promise<void> {
    emailMsg = null;
    app.error = null;
    oldEmailCodeBusy = true;
    const cd = await app.sendAccountEmailCode("change_email_old");
    oldEmailCodeBusy = false;
    if (cd !== null) {
      runCooldown("oldEmail", cd, (v) => (oldEmailCooldown = v));
      emailMsg = { text: "验证码已发送到原邮箱。", kind: "ok" };
    }
  }

  async function sendNewEmailCode(): Promise<void> {
    emailMsg = null;
    app.error = null;
    const target = newEmail.trim().toLowerCase();
    if (!target) {
      emailMsg = { text: "请先输入新邮箱地址。", kind: "err" };
      return;
    }
    const purpose = app.meEmail ? "change_email_new" : "bind_email";
    newEmailCodeBusy = true;
    const cd = await app.sendAccountEmailCode(purpose, target);
    newEmailCodeBusy = false;
    if (cd !== null) {
      runCooldown("newEmail", cd, (v) => (newEmailCooldown = v));
      emailMsg = { text: "验证码已发送到新邮箱。", kind: "ok" };
    }
  }

  async function saveEmail(): Promise<void> {
    emailMsg = null;
    app.error = null;
    const target = newEmail.trim().toLowerCase();
    if (!target || !newEmailCode.trim()) {
      emailMsg = { text: "请填写新邮箱和新邮箱验证码。", kind: "err" };
      return;
    }
    const isBound = Boolean(app.meEmail);
    const body: { new_email: string; new_email_code: string; password?: string; old_email_code?: string } = {
      new_email: target,
      new_email_code: newEmailCode.trim(),
    };
    if (!isBound || emailAuthMethod === "password") {
      if (!emailPwd) {
        emailMsg = { text: "请输入当前口令。", kind: "err" };
        return;
      }
      body.password = emailPwd;
    } else {
      if (!oldEmailCode.trim()) {
        emailMsg = { text: "请输入原邮箱验证码。", kind: "err" };
        return;
      }
      body.old_email_code = oldEmailCode.trim();
    }
    emailBusy = true;
    const res = await app.changeEmail(body);
    emailBusy = false;
    if (res.ok) {
      emailPwd = oldEmailCode = newEmail = newEmailCode = "";
      emailAuthMethod = "password";
      emailMsg = {
        text: res.revokedOthers
          ? "邮箱已修改:其他设备都下线了,这台保持登录。"
          : "邮箱已绑定。",
        kind: "ok",
      };
    }
  }
</script>

<div class="acct">
  {#if app.demo}
    <section class="acct__block">
      <h2>离线演示</h2>
      <p class="acct__hint">当前是内置示例数据，不会连接服务器或发送消息。</p>
      <button class="btn btn--sm btn--quiet" type="button" onclick={() => app.leaveDemo()}>返回登录</button>
    </section>
  {/if}
  <section class="acct__block">
    <h2>账号信息</h2>
    <ul class="flist">
      <li class="frow">
        <div class="frow__meta">
          <span class="frow__sub">用户名</span>
          <span class="frow__name">{app.meName}</span>
        </div>
      </li>
      <li class="frow">
        <div class="frow__meta">
          <span class="frow__sub">用户 ID（可用于密码登录）</span>
          <span class="frow__name" style="font-family:var(--mono);font-size:13px">{app.meId || "—"}</span>
        </div>
        {#if app.meId}
          <div class="frow__act">
            <button class="link" type="button" onclick={() => void copyUserId()}>{copiedId ? "已复制" : "复制"}</button>
          </div>
        {/if}
      </li>
      <li class="frow">
        <div class="frow__meta">
          <span class="frow__sub">绑定邮箱</span>
          <span class="frow__name">{app.meEmail || "未绑定"}</span>
        </div>
      </li>
    </ul>
  </section>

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
                {d.lastSeen ? `最后活跃 ${shortTime(d.lastSeen)}` : "从未活跃"}
              </span>
            </div>
            <div class="frow__act">
              {#if d.current}
                <span class="frow__sub">当前设备(要下线请用登出)</span>
              {:else if confirmDevice === d.id}
                <button class="link link--danger" type="button" onclick={() => { confirmDevice = null; void app.revokeDevice(d.id); }}>确认吊销</button>
                <button class="link" type="button" onclick={() => (confirmDevice = null)}>取消</button>
              {:else}
                <button class="link link--danger" type="button" onclick={() => (confirmDevice = d.id)}>吊销</button>
              {/if}
            </div>
          </li>
        {/each}
      </ul>
    {/if}
  </section>

  <section class="acct__block">
    <h2>我的节点</h2>
    {#if app.nodes.length === 0}
      <p class="acct__hint">还没有自助注册的资源节点。可在桌面端/手机端「服务 → 本机资源」中注册。</p>
    {:else}
      <ul class="flist">
        {#each app.nodes as n (n.id)}
          <li class="frow" class:frow--dim={!n.online}>
            <div class="frow__ic" aria-hidden="true">{localNodeId === n.id ? "本" : "节"}</div>
            <div class="frow__meta">
              <span class="frow__name">
                {n.name || n.id}
                {#if localNodeId === n.id}<span class="badge badge--own">本机</span>{/if}
                <span class="badge">{n.online ? "在线" : "离线"}</span>
              </span>
              <span class="frow__sub">
                <span class="mono">{n.id}</span>
                · {n.last_seen ? `最后活跃 ${shortTime(n.last_seen)}` : "从未活跃"}
                · 证书到期 {n.cert_expires_at ? shortTime(n.cert_expires_at) : "—"}
                {#if n.lan_cert_expires_at}· LAN 证书到期 {shortTime(n.lan_cert_expires_at)}{/if}
              </span>
            </div>
            <div class="frow__act">
              {#if confirmNode === n.id}
                <button class="link link--danger" type="button" onclick={() => void revokeMyNode(n.id)}>确认吊销</button>
                <button class="link" type="button" onclick={() => (confirmNode = null)}>取消</button>
              {:else}
                <button class="link link--danger" type="button" onclick={() => (confirmNode = n.id)}>吊销</button>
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
    <div class="seg" role="tablist" aria-label="改口令验证方式" style="margin-bottom:8px">
      <button
        class="seg__i"
        class:seg__i--on={pwdMethod === "password"}
        type="button"
        role="tab"
        aria-selected={pwdMethod === "password"}
        onclick={() => { pwdMethod = "password"; pwdMsg = null; }}
      >用旧口令</button>
      <button
        class="seg__i"
        class:seg__i--on={pwdMethod === "email_code"}
        type="button"
        role="tab"
        aria-selected={pwdMethod === "email_code"}
        onclick={() => { pwdMethod = "email_code"; pwdMsg = null; }}
      >用邮箱验证码</button>
    </div>
    <form class="acct__form" onsubmit={(e) => { e.preventDefault(); void savePassword(); }}>
      <div class="acct__fields">
        {#if pwdMethod === "email_code"}
          {#if !app.meEmail}
            <p class="acct__hint">请先在下方绑定邮箱后再使用验证码改口令。</p>
          {:else}
            <div class="input-group">
              <input class="input" bind:value={pwdEmailCode} placeholder="6 位邮箱验证码" inputmode="numeric" maxlength={6} aria-label="邮箱验证码" />
              <button class="btn btn--sm btn--text" type="button" disabled={pwdCodeBusy || pwdCooldown > 0} onclick={() => void sendPwdCode()}>
                {pwdCooldown > 0 ? `${pwdCooldown}s 后重发` : pwdCodeBusy ? "发送中…" : "发送验证码"}
              </button>
            </div>
          {/if}
        {:else}
          <input class="input" type="password" bind:value={oldPwd} placeholder="旧口令" aria-label="旧口令" />
        {/if}
        <input class="input" type="password" bind:value={newPwd} placeholder="新口令" aria-label="新口令" />
        <input class="input" type="password" bind:value={confirmPwd} placeholder="再输一次新口令" aria-label="确认新口令" />
      </div>
      <button class="btn btn--sm" type="submit" disabled={busy || (pwdMethod === "email_code" && !app.meEmail)}>改口令</button>
    </form>
    {#if pwdMsg}<p class="acct__msg" class:acct__msg--err={pwdMsg.kind === "err"}>{pwdMsg.text}</p>{/if}
  </section>

  <section class="acct__block">
    <h2>{app.meEmail ? "修改邮箱" : "绑定邮箱"}</h2>
    {#if app.meEmail}
      <p class="acct__hint">当前邮箱：{app.meEmail}。修改邮箱后，除这台设备外的其他设备都会下线。</p>
      <div class="seg" role="tablist" aria-label="身份验证方式" style="margin-bottom:8px">
        <button
          class="seg__i"
          class:seg__i--on={emailAuthMethod === "password"}
          type="button"
          role="tab"
          aria-selected={emailAuthMethod === "password"}
          onclick={() => { emailAuthMethod = "password"; emailMsg = null; }}
        >用当前口令</button>
        <button
          class="seg__i"
          class:seg__i--on={emailAuthMethod === "old_email_code"}
          type="button"
          role="tab"
          aria-selected={emailAuthMethod === "old_email_code"}
          onclick={() => { emailAuthMethod = "old_email_code"; emailMsg = null; }}
        >用原邮箱验证码</button>
      </div>
    {:else}
      <p class="acct__hint">绑定后可使用邮箱+密码或邮箱+验证码登录，也可用验证码修改口令。</p>
    {/if}
    <form class="acct__form" onsubmit={(e) => { e.preventDefault(); void saveEmail(); }}>
      <div class="acct__fields">
        {#if !app.meEmail || emailAuthMethod === "password"}
          <input class="input" type="password" bind:value={emailPwd} placeholder="当前口令" aria-label="当前口令" />
        {:else}
          <div class="input-group">
            <input class="input" bind:value={oldEmailCode} placeholder="原邮箱 6 位验证码" inputmode="numeric" maxlength={6} aria-label="原邮箱验证码" />
            <button class="btn btn--sm btn--text" type="button" disabled={oldEmailCodeBusy || oldEmailCooldown > 0} onclick={() => void sendOldEmailCode()}>
              {oldEmailCooldown > 0 ? `${oldEmailCooldown}s 后重发` : oldEmailCodeBusy ? "发送中…" : "发送原邮箱码"}
            </button>
          </div>
        {/if}
        <input class="input" type="email" bind:value={newEmail} placeholder="新邮箱地址" aria-label="新邮箱地址" />
        <div class="input-group">
          <input class="input" bind:value={newEmailCode} placeholder="新邮箱 6 位验证码" inputmode="numeric" maxlength={6} aria-label="新邮箱验证码" />
          <button class="btn btn--sm btn--text" type="button" disabled={newEmailCodeBusy || newEmailCooldown > 0 || !newEmail.trim()} onclick={() => void sendNewEmailCode()}>
            {newEmailCooldown > 0 ? `${newEmailCooldown}s 后重发` : newEmailCodeBusy ? "发送中…" : "发送新邮箱码"}
          </button>
        </div>
      </div>
      <button class="btn btn--sm" type="submit" disabled={emailBusy}>
        {app.meEmail ? "修改邮箱" : "绑定邮箱"}
      </button>
    </form>
    {#if emailMsg}<p class="acct__msg" class:acct__msg--err={emailMsg.kind === "err"}>{emailMsg.text}</p>{/if}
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
                {serviceNameOf(g.resource)} <span class="frow__sub">→ {principalLabel(g.principal)}</span>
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
                {#if confirmGrant === g.id}
                  <button class="link link--danger" type="button" onclick={() => { confirmGrant = null; void app.revokeGrant(g.id); }}>确认撤销</button>
                  <button class="link" type="button" onclick={() => (confirmGrant = null)}>取消</button>
                {:else}
                  <button class="link link--danger" type="button" onclick={() => (confirmGrant = g.id)}>撤销</button>
                {/if}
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
              <span class="frow__name">{serviceNameOf(g.resource)}</span>
              <span class="frow__sub">{g.revoked ? "已撤销" : `有效 · ${remain(g.exp)}`}</span>
            </div>
          </li>
        {/each}
      </ul>
    {/if}
  </section>

  <section class="acct__block">
    <h2>共享目录</h2>
    <p class="acct__hint">
      目录属于属主,不跟着群走:挂到某个会话只是让该会话成员看见;也可以按授权给个人/别的群(多受众)。
    </p>
    {#if canMountDrive && app.shares.length > 0}
      <div class="acct__form">
        <select
          class="input"
          style="width:72px"
          aria-label="挂载盘符"
          value={driveLetter}
          onchange={(e) => setDrive((e.currentTarget as HTMLSelectElement).value)}
        >
          {#each DRIVE_LETTERS as dl (dl)}
            <option value={dl}>{dl}</option>
          {/each}
        </select>
        <button class="btn btn--sm" type="button" disabled={mountBusy} onclick={mountAll}>
          全部挂到 {driveLetter}
        </button>
        <button class="btn btn--text btn--sm" type="button" disabled={mountBusy} onclick={unmountAll}>断开 {driveLetter}</button>
        <span class="frow__sub">只占一个盘符;每个目录是 {driveLetter} 下的一个文件夹</span>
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
            {#if s.reason === "owner" || app.isAdmin}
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
                    <option value="">挂到会话…</option>
                    {#each app.convs as c (c.id)}
                      <option value={c.id}>{c.name}</option>
                    {/each}
                  </select>
                  <button
                    class="link"
                    type="button"
                    disabled={!bindTarget[s.id]}
                    onclick={() => app.bindShareToConv(s.id, bindTarget[s.id])}>绑定</button>
                {/if}
              </div>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  </section>

  <section class="acct__block acct__block--danger">
    <h2>登出</h2>
    {#if confirmLogout}
      <p class="acct__hint">登出会清除本机保存的登录凭据与本地缓存(消息、文件缓存);重新登录后会从服务器重新同步。</p>
      <div class="acct__form">
        <button class="btn btn--sm btn--danger" type="button" onclick={() => { confirmLogout = false; void app.logout(); }}>确认登出</button>
        <button class="btn btn--text btn--sm" type="button" onclick={() => (confirmLogout = false)}>算了</button>
      </div>
    {:else}
      <button class="btn btn--sm btn--quiet" style="align-self:flex-start" type="button" onclick={() => (confirmLogout = true)}>登出</button>
    {/if}
  </section>
</div>
