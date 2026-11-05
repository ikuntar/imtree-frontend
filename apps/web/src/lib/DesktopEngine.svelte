<script lang="ts">
  /**
   * DesktopEngine.svelte:桌面壳里的"引擎"卡片(浏览器里看不到 —— 没有 window.go)。
   *
   * 为什么单独一块:引擎是**独立会话**(独立 device_id + 独立 L1),与聊天无关;
   * 配对只需要一次口令,之后由状态文件(%APPDATA%\imtree\engine.json)续命。
   *
   * 交互按 DESIGN §11 的一致性来:一次性明文(口令)、说明破坏性后果(端口占用)、
   * 失败给下一步(证书不对 → 选自签根 CA)。
   */
  import { onDestroy } from "svelte";
  import { app } from "./state.svelte.ts";

  interface ShellStatus {
    running: boolean;
    cloud: string;
    mappings: Record<string, string> | null;
    state: string;
    lastErr: string;
  }

  interface ShellApi {
    EngineStatus(): Promise<ShellStatus>;
    StartEngine(cloud: string, caMode: string, caPath: string, code: string, mappings: Record<string, string>): Promise<ShellStatus>;
    StopEngine(): Promise<void>;
    PickCAFile(): Promise<string>;
    DefaultCloud(host: string): Promise<string>;
    OpenLocalMapping(port: number): Promise<void>;
  }

  const shell = $derived((globalThis as unknown as { go?: { main?: { App?: ShellApi } } }).go?.main?.App);

  let cloud = $state("");
  let caMode = $state<"public" | "self">("public");
  let caPath = $state("");
  let code = $state("");
  let mappingPorts = $state<Record<string, string>>({});
  let status = $state<ShellStatus | null>(null);
  let busy = $state(false);
  let err = $state<string | null>(null);

  /** 真实监听地址来自引擎事件(kind=mapping),状态里的 mappings 只是"请求的端口"。 */
  let localAddrs = $state<Record<string, string>>({});
  let timer: ReturnType<typeof setInterval> | undefined;
  let unsub: (() => void) | undefined;

  if (shell) {
    const host = location.hostname || "127.0.0.1";
    void shell.DefaultCloud(host).then((c) => (cloud = cloud || c));
    void shell.EngineStatus().then((s) => (status = s));
    timer = setInterval(() => {
      void shell.EngineStatus().then((s) => {
        status = s;
        if (!s.running) localAddrs = {};
      });
    }, 2000);

    type Rt = { EventsOn?: (n: string, cb: (p: unknown) => void) => () => void };
    const rt = (globalThis as unknown as { runtime?: Rt }).runtime;
    const off = rt?.EventsOn?.("engine:event", (payload) => {
      const ev = payload as { kind?: string; serviceId?: string; localAddr?: string; reason?: string };
      if (ev.kind === "mapping" && ev.serviceId && ev.localAddr) {
        localAddrs = { ...localAddrs, [ev.serviceId]: ev.localAddr };
      }
      if (ev.kind === "error" && ev.reason) err = ev.reason;
    });
    if (typeof off === "function") unsub = off;
  }

  onDestroy(() => {
    if (timer) clearInterval(timer);
    unsub?.();
  });

  const running = $derived(Boolean(status?.running));

  async function pickCA(): Promise<void> {
    if (!shell) return;
    const p = await shell.PickCAFile();
    if (p) {
      caPath = p;
      caMode = "self";
    }
  }

  async function start(): Promise<void> {
    if (!shell) return;
    err = null;
    if (!code.trim()) {
      err = "先填配对口令(在网页「发配对口令」里签发)。";
      return;
    }
    if (caMode === "self" && !caPath) {
      err = "自签路线要先选 root_ca.crt。";
      return;
    }
    const mappings: Record<string, string> = {};
    for (const [sid, port] of Object.entries(mappingPorts)) {
      if (port.trim()) mappings[sid] = port.trim();
    }
    busy = true;
    try {
      status = await shell.StartEngine(cloud.trim(), caMode, caPath, code.trim(), mappings);
      code = ""; // 一次性码:交给引擎后立刻从界面抹掉
    } catch (e) {
      err = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
    }
  }

  async function stop(): Promise<void> {
    if (!shell) return;
    busy = true;
    try {
      await shell.StopEngine();
      status = await shell.EngineStatus();
    } finally {
      busy = false;
    }
  }

  /** 从状态里解析出某个服务实际落到的本地端口(引擎事件里是 "127.0.0.1:18080")。 */
  function localAddrOf(sid: string): string | null {
    return localAddrs[sid] ?? null;
  }

  function localPortOf(sid: string): number | null {
    const a = localAddrOf(sid);
    if (!a) return null;
    const n = Number(a.split(":").pop());
    return Number.isFinite(n) && n > 0 ? n : null;
  }
</script>

{#if !shell}
  <section class="acct__block">
    <h2>本地转发引擎</h2>
    <p class="acct__hint">
      网页不能监听本地端口(也不能挂盘符),这一步需要<b>桌面客户端</b>。
      桌面端装好后这里会多出"配对并启动引擎"。
    </p>
  </section>
{:else}
  <section class="acct__block">
    <h2>本地转发引擎</h2>
    <p class="acct__hint">
      引擎用独立的设备号与配对口令(与网页聊天分开),账号里能看到第二台"Windows 桌面端"。
    </p>

    {#if running}
      <p class="acct__msg">
        运行中 · {status?.state || "connecting"} · {status?.cloud}
        {#if status?.lastErr}<span class="att__gone"> · {status.lastErr}</span>{/if}
      </p>
      <div class="acct__form">
        <button class="btn btn--sm btn--quiet" type="button" disabled={busy} onclick={stop}>停止引擎</button>
      </div>
    {:else}
      <div class="acct__form">
        <input class="input" bind:value={cloud} placeholder="云端隧道地址 host:8445" aria-label="云端地址" />
        <div class="seg">
          <button class="seg__i" class:seg__i--on={caMode === "public"} type="button" onclick={() => (caMode = "public")}>公网证书</button>
          <button class="seg__i" class:seg__i--on={caMode === "self"} type="button" onclick={() => (caMode = "self")}>自签 CA</button>
        </div>
        {#if caMode === "self"}
          <button class="btn btn--quiet btn--sm" type="button" onclick={pickCA}>选择 root_ca.crt</button>
          <span class="frow__sub">{caPath || "未选择"}</span>
        {/if}
      </div>
      <div class="acct__form">
        <input class="input" bind:value={code} placeholder="配对口令(一次性)" aria-label="配对口令" />
        <button class="btn btn--sm" type="button" disabled={busy} onclick={start}>配对并启动</button>
      </div>
    {/if}

    {#if err}<p class="acct__msg att__gone">{err}</p>{/if}

    <ul class="flist">
      {#each app.services as s (s.serviceId)}
        <li class="frow">
          <div class="frow__meta">
            <span class="frow__name">{s.name}</span>
            <span class="frow__sub">{s.nodeId} · {s.proto}{#if s.directHint === "lan"} · 局域网 {s.lan}{/if}</span>
          </div>
          <div class="frow__act">
            {#if running}
              {#if localPortOf(s.serviceId)}
                <span class="frow__sub">{localAddrOf(s.serviceId)}</span>
                <button class="link" type="button" onclick={() => shell!.OpenLocalMapping(localPortOf(s.serviceId)!)}>打开</button>
              {:else}
                <span class="frow__sub">未映射</span>
              {/if}
            {:else}
              <input
                class="input input--port"
                bind:value={mappingPorts[s.serviceId]}
                placeholder="端口(空=自动)"
                aria-label={`${s.name} 的本地端口`}
              />
            {/if}
          </div>
        </li>
      {/each}
    </ul>
    <p class="acct__hint">映射只在桌面端本机可用;端口留空由系统分配。</p>
  </section>
{/if}
