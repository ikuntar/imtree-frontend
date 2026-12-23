<script lang="ts">
  /**
   * ForwardOnly.svelte:Android App 仅转发模式界面（?forward=1）。
   *
   * 由 imtree://share 深链触发：Kotlin 已先向本机壳兑换 ticket 并启动单服务引擎，
   * 本页只展示本次临时转发（服务名/本地地址/倒计时/停止），不加载聊天、文件或管理台。
   * 地址和过期时间来自本机壳 /__shell/ForwardStatus（不含 agent token）。
   */
  interface ForwardStatus {
    active: boolean;
    serviceId: string;
    serviceName: string;
    proto: string;
    localAddr: string;
    state: string;
    lastErr: string;
    expiresAt: number;
    server: string;
  }

  interface ShellApi {
    ForwardStatus(): Promise<ForwardStatus>;
    ForwardStop(): Promise<{ stopped: boolean }>;
    OpenLocalMapping(port: number): Promise<void>;
  }

  const shell = (globalThis as unknown as { go?: { main?: { App?: ShellApi } } }).go?.main?.App;
  const params = new URLSearchParams(location.search);
  const initialError = params.get("error") || "";

  let status = $state<ForwardStatus | null>(null);
  let stopped = $state(false);
  let busy = $state(false);
  let error = $state(initialError);
  let copied = $state(false);
  let nowSec = $state(Math.floor(Date.now() / 1000));
  let hadActive = $state(false);

  const remain = $derived(
    status && status.expiresAt > 0 ? Math.max(0, status.expiresAt - nowSec) : 0,
  );
  const countdown = $derived(
    `${String(Math.floor(remain / 60)).padStart(2, "0")}:${String(remain % 60).padStart(2, "0")}`,
  );
  const active = $derived(Boolean(status?.active) && !stopped && remain > 0);
  const protoLabel = $derived(
    status?.proto === "http" ? "HTTP / WebDAV" : (status?.proto || "").toUpperCase(),
  );
  const displayAddr = $derived(
    status?.localAddr
      ? status.proto === "http"
        ? `http://${status.localAddr}/`
        : status.localAddr
      : "",
  );
  const stateText = $derived.by(() => {
    if (!active) return stopped ? "已停止" : hadActive ? "转发已结束" : "未在转发";
    if (!status?.localAddr) {
      if (status?.state === "connecting" || status?.state === "offline") return "正在连接服务器…";
      return "正在建立本地映射…";
    }
    if (status.state === "online") return "已就绪";
    if (status.state === "offline") return "连接断开，正在重连…";
    if (status.state === "auth_failed") return "临时凭证已失效";
    return "正在连接服务器…";
  });

  const statusTone = $derived.by(() => {
    if (!active || stopped) return "offline";
    if (status?.state === "auth_failed") return "error";
    if (status?.state === "connecting" || status?.state === "offline") return "offline";
    return "";
  });

  $effect(() => {
    if (!shell) {
      error = "当前环境不支持仅转发模式（需要 Android App）。";
      return;
    }
    let alive = true;
    const refresh = () => {
      nowSec = Math.floor(Date.now() / 1000);
      void shell
        .ForwardStatus()
        .then((st) => {
          if (!alive) return;
          status = st;
          if (st.active) hadActive = true;
        })
        .catch((e) => {
          if (alive) error = e instanceof Error ? e.message : String(e);
        });
    };
    refresh();
    const slow = setInterval(refresh, 1500);
    const tick = setInterval(() => (nowSec = Math.floor(Date.now() / 1000)), 1000);
    return () => {
      alive = false;
      clearInterval(slow);
      clearInterval(tick);
    };
  });

  async function openLocal(): Promise<void> {
    if (!shell || !status?.localAddr) return;
    const port = Number(status.localAddr.split(":").pop());
    if (!Number.isInteger(port) || port < 1 || port > 65535) return;
    try {
      await shell.OpenLocalMapping(port);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
  }

  async function copyAddr(): Promise<void> {
    if (!displayAddr) return;
    try {
      await navigator.clipboard.writeText(displayAddr);
      copied = true;
      setTimeout(() => (copied = false), 1500);
    } catch {
      error = "浏览器不让复制，请手动选中地址。";
    }
  }

  async function stopForward(): Promise<void> {
    if (!shell || busy) return;
    busy = true;
    error = "";
    try {
      await shell.ForwardStop();
      stopped = true;
      if (status) status = { ...status, active: false };
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
    }
  }
</script>

<main class="forward" aria-label="临时转发">
  <div class="forward__card">
    <header class="forward__head">
      <p class="forward__eyebrow">imtree · 仅转发模式</p>
      <h1 class="forward__title">临时转发</h1>
      <p class="forward__sub">本次只转发一个服务；不登录聊天账号，到期或停止后自动失效。</p>
    </header>

    {#if error}
      <p class="forward__err" role="alert">{error}</p>
    {/if}

    {#if status && (active || status.serviceId)}
      <section class="forward__svc" aria-label="本次转发服务">
        <div class="forward__row">
          <span class="forward__label">服务</span>
          <span class="forward__name">{status.serviceName || status.serviceId}</span>
        </div>
        <div class="forward__row">
          <span class="forward__label">协议</span>
          <span class="forward__value"><span class="badge">{protoLabel}</span></span>
        </div>
        <div class="forward__row">
          <span class="forward__label">状态</span>
          <span class="forward__value" role="status">
            <span class="status" class:status--offline={statusTone === "offline"} class:status--error={statusTone === "error"}>
              <span class="status__dot"></span>{stateText}
            </span>
          </span>
        </div>
        {#if status.lastErr && active}
          <p class="forward__hint">{status.lastErr}</p>
        {/if}
        {#if displayAddr}
          <div class="forward__addr">
            <span class="forward__label">本地地址</span>
            <code class="forward__code">{displayAddr}</code>
          </div>
          <div class="forward__actions">
            {#if status.proto === "http"}
              <button class="btn" type="button" onclick={openLocal} disabled={!active}>
                在浏览器打开
              </button>
            {/if}
            <button class="btn btn--quiet" type="button" onclick={copyAddr}>
              {copied ? "已复制" : "复制地址"}
            </button>
          </div>
        {:else if active}
          <p class="forward__hint">正在分配本地回环端口…</p>
        {/if}
        {#if active}
          <p class="forward__count" aria-live="off">
            剩余 <span class="mono">{countdown}</span>
          </p>
        {/if}
      </section>
    {:else}
      <section class="forward__empty" aria-label="状态">
        <p class="forward__state">
          <span class="status" class:status--offline={statusTone === "offline"} class:status--error={statusTone === "error"}>
            <span class="status__dot"></span>{stateText}
          </span>
        </p>
        {#if !error}
          <p class="forward__hint">
            {stopped ? "本次临时转发已停止。" : "没有正在进行的临时转发。请重新扫描分享二维码，或在浏览器中打开分享链接。"}
          </p>
        {/if}
      </section>
    {/if}

    <footer class="forward__foot">
      <button
        class="btn btn--danger"
        type="button"
        onclick={stopForward}
        disabled={!active || busy}
      >
        {busy ? "停止中…" : "停止转发"}
      </button>
    </footer>
  </div>
</main>
