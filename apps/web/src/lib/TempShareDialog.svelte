<script lang="ts">
  /**
   * TempShareDialog.svelte:一次性临时服务分享（二维码/链接）。
   *
   * 规则：二维码只编码服务器地址 `https://host/s#ticket`；ticket 只在本组件
   * 内存里出现一次，关闭即清。别人用手机扫码；电脑/网页不扫手机。
   */
  import { onDestroy, tick } from "svelte";
  import qrcode from "qrcode-generator";
  import { app } from "./state.svelte.ts";

  let el: HTMLDialogElement | undefined = $state();
  let ttl = $state(600);
  let busy = $state(false);
  let copied = $state(false);
  let now = $state(Math.floor(Date.now() / 1000));

  const ticker = setInterval(() => {
    now = Math.floor(Date.now() / 1000);
  }, 1000);
  onDestroy(() => clearInterval(ticker));

  $effect(() => {
    if (el && !el.open) el.showModal();
  });

  const remaining = $derived(app.tempCreated ? Math.max(0, app.tempCreated.expires_at - now) : 0);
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

  async function generate(): Promise<void> {
    if (busy) return;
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

  async function stop(): Promise<void> {
    const id = app.tempCreated?.id;
    if (!id) return;
    await app.revokeTempShare(id);
    app.clearTempShare();
    close();
  }

  function close(): void {
    app.clearTempShare();
    app.dialog = null;
    el?.close();
  }
</script>

<dialog bind:this={el} class="dlg" onclose={() => { app.clearTempShare(); app.dialog = null; }}>
  <div class="dlg__head">
    <h2>临时分享「{app.tempFor?.name ?? ""}」</h2>
    <button class="dlg__x" type="button" aria-label="关闭" onclick={close}>×</button>
  </div>

  <p class="dlg__lede">
    用手机扫码或打开链接。对方有 imtree 时会打开 App；HTTP/WebDAV 服务也可直接用浏览器。
    临时分享会自动过期，也可随时停止。
  </p>

  <div class="dlg__row">
    <label class="tlabel" for="temp-ttl">有效时间</label>
    <select id="temp-ttl" class="input" bind:value={ttl} disabled={busy || Boolean(app.tempCreated)}>
      <option value={300}>5 分钟</option>
      <option value={600}>10 分钟</option>
      <option value={900}>15 分钟</option>
      <option value={1800}>30 分钟</option>
    </select>
    {#if !app.tempCreated}
      <button class="btn" type="button" disabled={busy} onclick={generate}>
        {busy ? "生成中…" : "生成二维码"}
      </button>
    {/if}
  </div>

  {#if app.tempCreated}
    <div class="tempshare__card">
      {#if qrDataUrl}
        <img class="tempshare__qr" src={qrDataUrl} alt="临时分享二维码，请用手机扫码" width="220" height="220" />
      {/if}
      <div class="tempshare__meta">
        <span class="frow__sub">服务：{app.tempCreated.service_name || app.tempCreated.service_id}</span>
        <span class="frow__sub">
          {#if remaining > 0}剩余 {fmt(remaining)}{:else}已过期，请重新生成{/if}
        </span>
      </div>
      <div class="dlg__row">
        <input class="input tempshare__url" readonly value={app.tempCreated.url} aria-label="临时分享链接" />
        <button class="btn btn--sm" type="button" onclick={copyLink}>{copied ? "已复制" : "复制链接"}</button>
      </div>
      <p class="dlg__foot">
        链接中的 ticket 只使用一次；关闭窗口后本页不再显示。
      </p>
      <div class="dlg__actions">
        <button class="btn btn--text" type="button" onclick={close}>关闭</button>
        <button class="btn btn--danger" type="button" onclick={stop}>停止分享</button>
      </div>
    </div>
  {:else}
    <p class="dlg__foot">
      二维码显示在本机；接收方用手机扫码。不会把用户名、口令或登录凭证放进二维码。
    </p>
    <div class="dlg__actions">
      <button class="btn btn--text" type="button" onclick={close}>取消</button>
    </div>
  {/if}
</dialog>
