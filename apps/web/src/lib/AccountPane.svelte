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
  import type { PushSubscriptionRow } from "@imtree/core/browser";
  import { app } from "./state.svelte.ts";
  import { demoOnly } from "./demoFlag.ts";
  import { shortTime } from "./format.ts";
  import { shellApp } from "./stores/errors.ts";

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
  /** 吊销设备 / 吊销节点都要点两次(误点一次不可逆)。 */
  let confirmDevice = $state<string | null>(null);
  let confirmNode = $state<string | null>(null);
  let localNodeId = $state("");

  /** 桌面/Android 壳 API。 */
  const shell = $derived(shellApp());
  let hasDesktopResident = $state(false);
  let closeToTray = $state(true);
  let autoStart = $state(false);
  let residentMsg = $state<Msg | null>(null);

  // ---- 离线唤醒推送(wake-only,永不含消息正文) ----
  let pushEnabled = $state(false);
  let pushVapidKey = $state("");
  let pushSubs = $state<PushSubscriptionRow[]>([]);
  let pushBusy = $state(false);
  let pushMsg = $state<Msg | null>(null);
  let advPushKind = $state<"unifiedpush" | "webhook">("webhook");
  let advPushEndpoint = $state("");
  let advPushSecret = $state("");
  const canWebPush = $derived(
    typeof window !== "undefined" && "serviceWorker" in navigator && "PushManager" in window && window.isSecureContext,
  );

  function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
    const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
    const raw = atob(base64);
    const buf = new ArrayBuffer(raw.length);
    const out = new Uint8Array(buf);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }

  function bytesToBase64Url(buf: ArrayBuffer | null): string {
    if (!buf) return "";
    const bytes = new Uint8Array(buf);
    let bin = "";
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  async function loadPushState(): Promise<void> {
    if (!app.svc) return;
    try {
      const k = await app.svc.getPushVapidKey();
      pushEnabled = Boolean(k.enabled);
      pushVapidKey = k.public_key || "";
      const list = await app.svc.listPushSubscriptions();
      pushSubs = list.subscriptions ?? [];
    } catch {
      pushEnabled = false;
    }
  }

  async function enableWebPush(): Promise<void> {
    if (!app.svc || !pushVapidKey || !canWebPush) return;
    pushBusy = true;
    pushMsg = null;
    try {
      const perm = await Notification.requestPermission();
      if (perm !== "granted") {
        pushMsg = { text: "浏览器未授予通知权限。", kind: "err" };
        return;
      }
      const reg = await navigator.serviceWorker.ready;
      let sub = await reg.pushManager.getSubscription();
      if (!sub) {
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(pushVapidKey),
        });
      }
      await app.svc.upsertPushSubscription({
        kind: "webpush",
        endpoint: sub.endpoint,
        p256dh: bytesToBase64Url(sub.getKey("p256dh")),
        auth_secret: bytesToBase64Url(sub.getKey("auth")),
      });
      await loadPushState();
      pushMsg = { text: "已开启浏览器离线唤醒推送（仅发送无正文唤醒信号）。", kind: "ok" };
    } catch (e) {
      pushMsg = { text: e instanceof Error ? e.message : String(e), kind: "err" };
    } finally {
      pushBusy = false;
    }
  }

  async function addAdvPush(): Promise<void> {
    if (!app.svc || !advPushEndpoint.trim()) return;
    pushBusy = true;
    pushMsg = null;
    try {
      await app.svc.upsertPushSubscription({
        kind: advPushKind,
        endpoint: advPushEndpoint.trim(),
        ...(advPushSecret.trim() ? { secret_token: advPushSecret.trim() } : {}),
      });
      advPushEndpoint = "";
      advPushSecret = "";
      await loadPushState();
      pushMsg = { text: "已保存推送端点。", kind: "ok" };
    } catch (e) {
      pushMsg = { text: e instanceof Error ? e.message : String(e), kind: "err" };
    } finally {
      pushBusy = false;
    }
  }

  async function testPush(id?: string): Promise<void> {
    if (!app.svc) return;
    pushBusy = true;
    pushMsg = null;
    try {
      const res = await app.svc.testPushNotification(id);
      pushMsg = res.ok
        ? { text: `测试唤醒已发出（HTTP ${res.status}）。`, kind: "ok" }
        : { text: `测试失败（HTTP ${res.status}）：${res.error ?? "未知错误"}`, kind: "err" };
    } catch (e) {
      pushMsg = { text: e instanceof Error ? e.message : String(e), kind: "err" };
    } finally {
      pushBusy = false;
    }
  }

  async function removePushSub(id: string): Promise<void> {
    if (!app.svc) return;
    pushBusy = true;
    pushMsg = null;
    try {
      await app.svc.deletePushSubscription(id);
      await loadPushState();
      pushMsg = { text: "已移除推送订阅。", kind: "ok" };
    } catch (e) {
      pushMsg = { text: e instanceof Error ? e.message : String(e), kind: "err" };
    } finally {
      pushBusy = false;
    }
  }

  $effect(() => {
    if (!app.demo && app.screen === "me") {
      void app.loadAccount();
      void loadPushState();
      if (typeof shell?.NodeStatus === "function") {
        void shell.NodeStatus().then((st) => (localNodeId = st?.nodeId ?? "")).catch(() => {});
      }
      if (typeof shell?.GetCloseToTray === "function" || typeof shell?.GetAutoStart === "function") {
        hasDesktopResident = true;
        if (typeof shell?.GetCloseToTray === "function") {
          void shell.GetCloseToTray().then((v) => (closeToTray = Boolean(v))).catch(() => {});
        }
        if (typeof shell?.GetAutoStart === "function") {
          void shell.GetAutoStart().then((v) => (autoStart = Boolean(v))).catch(() => {});
        }
      }
    }
  });

  async function toggleCloseToTray(v: boolean): Promise<void> {
    residentMsg = null;
    try {
      await shell?.SetCloseToTray?.(v);
      closeToTray = v;
      residentMsg = { text: v ? "已开启：关闭窗口时最小化到系统托盘。" : "已关闭：关闭窗口时直接退出。", kind: "ok" };
    } catch (e) {
      residentMsg = { text: `保存失败：${e instanceof Error ? e.message : String(e)}`, kind: "err" };
    }
  }

  async function toggleAutoStart(v: boolean): Promise<void> {
    residentMsg = null;
    try {
      await shell?.SetAutoStart?.(v);
      autoStart = v;
      residentMsg = { text: v ? "已开启开机自动启动（最小化到托盘）。" : "已关闭开机自动启动。", kind: "ok" };
    } catch (e) {
      residentMsg = { text: `保存失败：${e instanceof Error ? e.message : String(e)}`, kind: "err" };
    }
  }

  async function revokeMyNode(id: string): Promise<void> {
    confirmNode = null;
    await app.revokeNode(id);
    if (localNodeId && localNodeId === id && typeof shell?.NodeReset === "function") {
      await shell.NodeReset().catch(() => {});
      localNodeId = "";
    }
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
      {#if demoOnly()}
        <p class="acct__hint">这是公开演示站：纯前端示例数据，接入真实服务器请按 README 自行部署。</p>
      {:else}
        <button class="btn btn--sm btn--quiet" type="button" onclick={() => app.leaveDemo()}>返回登录</button>
      {/if}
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
      <p class="acct__hint">还没有自助注册的资源节点。可在桌面端/手机端「服务 → 本机设备」中注册。</p>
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
    <h2>共享与授权</h2>
    <p class="acct__hint">
      服务分享与授权记录统一收口在「服务 → 我分享的」，共享目录挂载与访问统一收口在「文件 → 共享目录」。
    </p>
    <div class="acct__form">
      <button class="btn btn--sm btn--quiet" type="button" onclick={() => { app.servicesTab = "grants"; app.screen = "services"; }}>管理服务分享</button>
      <button class="btn btn--sm btn--quiet" type="button" onclick={() => { app.filesTab = "shared"; app.screen = "files"; }}>打开共享目录</button>
      {#if !app.demo}
        <button class="btn btn--sm btn--quiet" type="button" onclick={() => (app.dialog = "qr-scan")}>扫一扫</button>
      {/if}
    </div>
  </section>

  {#if !app.demo}
    <section class="acct__block">
      <h2>消息通知与离线推送</h2>
      <p class="acct__hint">
        零成本 wake-only 推送：仅向推送通道发送 <code>conv_id</code> 与未读标记，绝不包含消息正文或附件名。
      </p>
      {#if !pushEnabled}
        <p class="acct__hint">服务端尚未启用离线推送（可在 config.json 设置 <code>push.enabled: true</code>）。</p>
      {:else}
        <div class="acct__form">
          {#if canWebPush}
            <button class="btn btn--sm" type="button" disabled={pushBusy} onclick={() => void enableWebPush()}>
              开启浏览器离线推送
            </button>
          {:else}
            <span class="frow__sub">当前环境不支持 Web Push（需 HTTPS 与浏览器 Push API）。</span>
          {/if}
          {#if pushSubs.length > 0}
            <button class="btn btn--sm btn--quiet" type="button" disabled={pushBusy} onclick={() => void testPush()}>
              发送测试通知
            </button>
          {/if}
        </div>
        {#if pushSubs.length > 0}
          <ul class="flist" style="margin-top:8px">
            {#each pushSubs as ps (ps.id)}
              <li class="frow" class:frow--dim={ps.disabled}>
                <div class="frow__meta">
                  <span class="frow__name">
                    {ps.kind}
                    {#if ps.disabled}<span class="badge badge--warn">已自动禁用</span>{/if}
                  </span>
                  <span class="frow__sub mono" style="word-break:break-all">{ps.endpoint}</span>
                </div>
                <div class="frow__act">
                  <button class="link" type="button" disabled={pushBusy} onclick={() => void testPush(ps.id)}>测试</button>
                  <button class="link link--danger" type="button" disabled={pushBusy} onclick={() => void removePushSub(ps.id)}>删除</button>
                </div>
              </li>
            {/each}
          </ul>
        {/if}
        <details style="margin-top:10px">
          <summary class="frow__sub" style="cursor:pointer">高级：UnifiedPush / Webhook 唤醒端点</summary>
          <form class="acct__form" style="margin-top:8px" onsubmit={(e) => { e.preventDefault(); void addAdvPush(); }}>
            <div class="acct__fields">
              <select class="input" bind:value={advPushKind} aria-label="推送类型">
                <option value="webhook">Webhook</option>
                <option value="unifiedpush">UnifiedPush</option>
              </select>
              <input class="input" type="url" bind:value={advPushEndpoint} placeholder="https://ntfy.example.com/..." aria-label="推送地址" required />
              <input class="input" bind:value={advPushSecret} placeholder="可选 HMAC / Bearer 密钥" aria-label="签名密钥" />
            </div>
            <button class="btn btn--sm" type="submit" disabled={pushBusy || !advPushEndpoint.trim()}>添加端点</button>
          </form>
        </details>
      {/if}
      {#if pushMsg}<p class="acct__msg" class:acct__msg--err={pushMsg.kind === "err"}>{pushMsg.text}</p>{/if}
    </section>
  {/if}

  {#if hasDesktopResident}
    <section class="acct__block">
      <h2>桌面端常驻设置</h2>
      <p class="acct__hint">控制 Windows 桌面客户端关闭窗口与开机启动行为。</p>
      <ul class="flist">
        {#if typeof shell?.GetCloseToTray === "function"}
          <li class="frow">
            <div class="frow__meta">
              <span class="frow__name">关闭窗口时最小化到托盘</span>
              <span class="frow__sub">保持后台收消息与资源节点转发</span>
            </div>
            <div class="frow__act">
              <input type="checkbox" checked={closeToTray} aria-label="关闭窗口时最小化到托盘" onchange={(e) => void toggleCloseToTray((e.currentTarget as HTMLInputElement).checked)} />
            </div>
          </li>
        {/if}
        {#if typeof shell?.GetAutoStart === "function"}
          <li class="frow">
            <div class="frow__meta">
              <span class="frow__name">开机自动启动</span>
              <span class="frow__sub">登录 Windows 后自动在系统托盘启动</span>
            </div>
            <div class="frow__act">
              <input type="checkbox" checked={autoStart} aria-label="开机自动启动" onchange={(e) => void toggleAutoStart((e.currentTarget as HTMLInputElement).checked)} />
            </div>
          </li>
        {/if}
      </ul>
      {#if typeof shell?.QuitApp === "function"}
        <div class="acct__form">
          <button class="btn btn--sm btn--quiet" type="button" onclick={() => void shell?.QuitApp?.()}>退出应用</button>
        </div>
      {/if}
      {#if residentMsg}<p class="acct__msg" class:acct__msg--err={residentMsg.kind === "err"}>{residentMsg.text}</p>{/if}
    </section>
  {/if}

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
