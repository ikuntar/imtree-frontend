<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import Dialog from "./Dialog.svelte";
  import { app } from "./state.svelte.ts";

  let manual = $state("");
  let camSupported = $state(false);
  let camActive = $state(false);
  let camErr = $state("");
  let videoEl: HTMLVideoElement | undefined = $state();
  let stream: MediaStream | null = null;
  let scanTimer: ReturnType<typeof setInterval> | null = null;

  type DetectorCtor = new (opts: { formats: string[] }) => {
    detect(src: HTMLVideoElement): Promise<Array<{ rawValue?: string }>>;
  };

  function stopCamera(): void {
    if (scanTimer) {
      clearInterval(scanTimer);
      scanTimer = null;
    }
    if (stream) {
      for (const t of stream.getTracks()) t.stop();
      stream = null;
    }
    camActive = false;
  }

  async function startCamera(): Promise<void> {
    camErr = "";
    const Detector = (globalThis as unknown as { BarcodeDetector?: DetectorCtor }).BarcodeDetector;
    if (!navigator.mediaDevices?.getUserMedia || !Detector) {
      camSupported = false;
      return;
    }
    camSupported = true;
    try {
      const detector = new Detector({ formats: ["qr_code"] });
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
      if (videoEl) {
        videoEl.srcObject = stream;
        await videoEl.play();
      }
      camActive = true;
      scanTimer = setInterval(async () => {
        if (!videoEl || !camActive) return;
        try {
          const codes = await detector.detect(videoEl);
          const raw = codes.find((c) => c.rawValue)?.rawValue;
          if (raw) {
            stopCamera();
            app.dialog = null;
            app.handleQrLink(raw);
          }
        } catch {
          /* ignore transient frame errors */
        }
      }, 350);
    } catch (e) {
      camErr = e instanceof Error ? `无法打开摄像头：${e.message}` : "无法打开摄像头。";
      stopCamera();
    }
  }

  function submitManual(): void {
    const raw = manual.trim();
    if (!raw) return;
    stopCamera();
    app.dialog = null;
    app.handleQrLink(raw);
  }

  onMount(() => {
    const hasDetector = "BarcodeDetector" in globalThis;
    camSupported = Boolean(navigator.mediaDevices?.getUserMedia && hasDetector);
    if (camSupported) void startCamera();
  });

  onDestroy(() => {
    stopCamera();
  });
</script>

<Dialog title="扫一扫" onclose={() => { stopCamera(); app.dialog = null; }}>
  <p class="dlg__lede">
    支持扫描或粘贴 <strong>imtree 扫码登录链接</strong>（<code>/qr#…</code>）和<strong>临时分享链接</strong>（<code>/s#…</code>）。
  </p>

  {#if camActive}
    <div class="qr-box" style="margin-bottom:12px">
      <video bind:this={videoEl} playsinline muted style="width:100%;max-height:240px;border-radius:6px;background:#000"></video>
      <button class="btn btn--sm btn--quiet" type="button" onclick={stopCamera}>停止摄像头</button>
    </div>
  {:else if camSupported}
    <div style="margin-bottom:12px">
      <button class="btn btn--sm btn--quiet" type="button" onclick={() => void startCamera()}>启用摄像头扫码</button>
    </div>
  {:else}
    <p class="frow__sub" style="margin-bottom:10px">当前浏览器/环境不支持摄像头直接解码，可直接粘贴二维码链接。</p>
  {/if}

  {#if camErr}
    <p class="frow__sub" style="color:var(--negative);margin-bottom:10px">{camErr}</p>
  {/if}

  <form onsubmit={(e) => { e.preventDefault(); submitManual(); }} style="display:flex;flex-direction:column;gap:8px">
    <label class="field">
      <span>粘贴二维码链接或扫码内容</span>
      <input bind:value={manual} placeholder="https://host/qr#... 或 https://host/s#..." />
    </label>
    <div class="dlg__actions">
      <button class="btn btn--text" type="button" onclick={() => { stopCamera(); app.dialog = null; }}>取消</button>
      <button class="btn" type="submit" disabled={!manual.trim()}>识别并打开</button>
    </div>
  </form>
</Dialog>
