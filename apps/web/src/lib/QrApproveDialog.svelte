<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import Dialog from "./Dialog.svelte";
  import { app } from "./state.svelte.ts";

  type InspectData = {
    request_id: string;
    device_name: string;
    ua: string;
    ip: string;
    status: string;
    expires_at: number;
  };

  let info = $state<InspectData | null>(null);
  let loading = $state(true);
  let busy = $state(false);
  let err = $state("");
  let ttlSecs = $state(7200);
  let now = $state(Math.floor(Date.now() / 1000));
  const timer = setInterval(() => {
    now = Math.floor(Date.now() / 1000);
  }, 1000);
  onDestroy(() => clearInterval(timer));

  const remaining = $derived(info ? Math.max(0, info.expires_at - now) : 0);

  onMount(async () => {
    if (!app.svc || !app.qrApproveId) {
      err = "当前未登录或二维码无效。";
      loading = false;
      return;
    }
    try {
      info = await app.svc.inspectQrLogin(app.qrApproveId);
    } catch (e) {
      err = e instanceof Error ? e.message : String(e);
    } finally {
      loading = false;
    }
  });

  async function approve(): Promise<void> {
    if (!app.svc || !app.qrApproveId) return;
    busy = true;
    err = "";
    try {
      await app.svc.approveQrLogin(app.qrApproveId, ttlSecs);
      app.notice = "已批准该设备临时登录，可随时在「我的 → 设备」中吊销。";
      app.qrApproveId = "";
      app.dialog = null;
    } catch (e) {
      err = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
    }
  }

  async function reject(): Promise<void> {
    if (!app.svc || !app.qrApproveId) return;
    busy = true;
    err = "";
    try {
      await app.svc.rejectQrLogin(app.qrApproveId);
      app.notice = "已拒绝该扫码登录请求。";
      app.qrApproveId = "";
      app.dialog = null;
    } catch (e) {
      err = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
    }
  }

  function close(): void {
    app.qrApproveId = "";
    app.dialog = null;
  }
</script>

<Dialog title="确认扫码临时登录" dismissOnBackdrop={false} onclose={close}>
  {#if loading}
    <p class="dlg__lede">正在读取登录请求信息…</p>
  {:else if err}
    <p class="dlg__lede" style="color:var(--negative)">{err}</p>
    <div class="dlg__actions">
      <button class="btn" type="button" onclick={close}>关闭</button>
    </div>
  {:else if info}
    <p class="dlg__lede">请核对发起登录的设备信息。批准后将签发独立临时设备会话，到期自动失效，也可随时在手机端吊销。</p>
    <ul class="flist" style="margin-bottom:12px">
      <li class="frow">
        <div class="frow__meta">
          <span class="frow__sub">请求设备</span>
          <span class="frow__name">{info.device_name || "未知设备"}</span>
        </div>
      </li>
      <li class="frow">
        <div class="frow__meta">
          <span class="frow__sub">客户端 / 浏览器</span>
          <span class="frow__name" style="font-size:13px">{info.ua || "—"}</span>
        </div>
      </li>
      <li class="frow">
        <div class="frow__meta">
          <span class="frow__sub">来源 IP</span>
          <span class="frow__name mono" style="font-size:13px">{info.ip || "—"}</span>
        </div>
      </li>
      <li class="frow">
        <div class="frow__meta">
          <span class="frow__sub">请求状态</span>
          <span class="frow__name">
            {#if info.status === "pending" && remaining > 0}
              等待确认（剩余 {remaining}s）
            {:else if info.status === "approved"}
              已批准
            {:else if info.status === "rejected"}
              已拒绝
            {:else}
              已过期或已使用
            {/if}
          </span>
        </div>
      </li>
    </ul>

    {#if info.status === "pending" && remaining > 0}
      <label class="field" style="margin-bottom:12px">
        <span>临时会话有效期</span>
        <select class="input" bind:value={ttlSecs}>
          <option value={1800}>30 分钟</option>
          <option value={7200}>2 小时（默认）</option>
          <option value={28800}>8 小时</option>
          <option value={86400}>24 小时</option>
        </select>
      </label>
      <div class="dlg__actions">
        <button class="btn btn--quiet" type="button" disabled={busy} onclick={() => void reject()}>拒绝</button>
        <button class="btn" type="button" disabled={busy} onclick={() => void approve()}>
          {busy ? "处理中…" : "确认登录"}
        </button>
      </div>
    {:else}
      <div class="dlg__actions">
        <button class="btn" type="button" onclick={close}>关闭</button>
      </div>
    {/if}
  {/if}
</Dialog>
