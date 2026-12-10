<script lang="ts">
  /**
   * PairCodeDialog.svelte:发一次性配对口令(DESIGN §11.3)。
   *
   * 明文只出现这一次:服务端只存 hash,关掉对话框就从内存抹掉。所以这里不做"再看一眼",
   * 只给"复制"和"再发一个"。
   */
  import { onDestroy } from "svelte";
  import { app } from "./state.svelte.ts";

  const TTLS = [
    { secs: 900, label: "15 分钟" },
    { secs: 1800, label: "30 分钟" },
    { secs: 3600, label: "1 小时" },
    { secs: 7200, label: "2 小时" },
  ];

  let ttl = $state(900);
  let busy = $state(false);
  let now = $state(Date.now());
  let copied = $state(false);
  let el: HTMLDialogElement | undefined = $state();

  const timer = setInterval(() => (now = Date.now()), 1000);
  onDestroy(() => {
    clearInterval(timer);
    app.clearPairCode();
  });

  $effect(() => {
    if (el && !el.open) el.showModal();
  });

  const left = $derived(app.pair ? Math.max(0, Math.floor((app.pair.expiresAt * 1000 - now) / 1000)) : 0);
  const expired = $derived(Boolean(app.pair) && left <= 0);
  const mmss = $derived(`${String(Math.floor(left / 60)).padStart(2, "0")}:${String(left % 60).padStart(2, "0")}`);

  /** 显示用分组(每 4 字符一个空格);复制给原文。 */
  const grouped = $derived(app.pair ? app.pair.code.replace(/(.{4})/g, "$1 ").trim() : "");

  async function issue(): Promise<void> {
    busy = true;
    copied = false;
    await app.issueCode(ttl);
    busy = false;
  }

  async function copy(): Promise<void> {
    if (!app.pair) return;
    try {
      await navigator.clipboard.writeText(app.pair.code);
      copied = true;
    } catch {
      app.error = "浏览器不让复制:请手动选中这串码。";
    }
  }

  function close(): void {
    app.clearPairCode();
    app.dialog = null;
    el?.close();
  }
</script>

<dialog bind:this={el} class="dlg" onclose={() => { app.clearPairCode(); app.dialog = null; }}>
  <div class="dlg__head">
    <h2>发配对口令</h2>
    <button class="dlg__x" type="button" aria-label="关闭" onclick={close}>×</button>
  </div>

  {#if !app.pair}
    <p class="dlg__lede">
      给要配对的设备(桌面端/手机端)用。口令有效期到了就自动作废,用一次也作废。
    </p>
    <div class="dlg__row">
      <span class="dlg__label">有效期</span>
      <div class="seg">
        {#each TTLS as t (t.secs)}
          <button
            class="seg__i"
            class:seg__i--on={ttl === t.secs}
            type="button"
            onclick={() => (ttl = t.secs)}
          >{t.label}</button>
        {/each}
      </div>
    </div>
    <div class="dlg__actions">
      <button class="btn" type="button" disabled={busy} onclick={issue}>{busy ? "签发中…" : "签发口令"}</button>
    </div>
  {:else}
    <div class="pair">
      <div class="pair__code" class:pair__code--dead={expired}>{grouped}</div>
      <p class="pair__note">
        {#if expired}
          这串已经过期了。
        {:else}
          这串只显示这一次(服务端只存它的 hash),关掉就没了。
        {/if}
      </p>
      <p class="pair__left">
        {#if expired}<b>已过期</b>{:else}剩余 <b>{mmss}</b>{/if}
      </p>
    </div>
    <div class="dlg__actions">
      {#if !expired}
        <button class="btn btn--quiet" type="button" onclick={copy}>{copied ? "已复制" : "复制"}</button>
      {/if}
      <button class="btn" type="button" disabled={busy} onclick={issue}>{expired ? "再发一个" : "重新签发"}</button>
      <button class="btn btn--text" type="button" onclick={close}>关闭</button>
    </div>
    <p class="dlg__foot">
      口令只显示这一次:复制后粘贴到桌面端/手机端的“本机引擎”里即可(也可在引擎页直接“一键自动配对”)。
    </p>
  {/if}

  {#if app.error}
    <p class="dlg__foot" style="color:var(--negative)">{app.error}</p>
  {/if}
</dialog>
