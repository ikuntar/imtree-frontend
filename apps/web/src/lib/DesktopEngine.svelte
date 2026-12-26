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
  import { app } from "./state.svelte.ts";

  interface ShellStatus {
    running: boolean;
    cloud: string;
    mappings: Record<string, string> | null;
    state: string;
    lastErr: string;
    addrs?: Record<string, string>;
  }

  interface ShellApi {
    EngineStatus(): Promise<ShellStatus>;
    StartEngine(cloud: string, caMode: string, caPath: string, code: string, mappings: Record<string, string>): Promise<ShellStatus>;
    MapService(serviceId: string, port: number, lan?: boolean): Promise<string>;
    UnmapService(serviceId: string): Promise<void>;
    StopEngine(): Promise<void>;
    PickCAFile(): Promise<string>;
    DefaultCloud(host: string): Promise<string>;
    OpenLocalMapping(port: number): Promise<void>;
  }

  const shell = $derived((globalThis as unknown as { go?: { main?: { App?: ShellApi } } }).go?.main?.App);
  /** 只有 Android 壳的 MapService 接受第三个参数(桌面 Wails 绑定保持两参)。 */
  const isAndroid = (globalThis as unknown as { __imtreeAndroid?: boolean }).__imtreeAndroid === true;
  /** 显式局域网开关:默认关;开启后「映射」监听 0.0.0.0,同网段设备可访问。 */
  let lanListen = $state(localStorage.getItem("imtree.engine.lan") === "1");
  function setLan(v: boolean): void {
    lanListen = v;
    localStorage.setItem("imtree.engine.lan", v ? "1" : "0");
  }

  let cloud = $state(localStorage.getItem("imtree.engineCloud") || "");
  let autoEngine = $state(localStorage.getItem("imtree.autoEngine") !== "0");
  function setAutoEngine(v: boolean): void {
    autoEngine = v;
    localStorage.setItem("imtree.autoEngine", v ? "1" : "0");
  }
  // Android 壳:自托管服务器多为自签 CA(安装包内置开发根 CA),默认自签;桌面壳维持公网证书优先。
  /** 沿用登录页已保存的证书模式:同一台自托管服务器,网页和引擎用同一套 CA 设置。 */
  function loginCaMode(): "public" | "self" {
    try {
      const raw = localStorage.getItem("imtree.lastServer");
      if (raw) {
        const v = JSON.parse(raw) as { caMode?: unknown };
        if (v.caMode === "self" || v.caMode === "public") return v.caMode;
      }
    } catch {
      /* ignore */
    }
    return (globalThis as unknown as { __imtreeAndroid?: boolean }).__imtreeAndroid ? "self" : "public";
  }
  let caMode = $state<"public" | "self">(loginCaMode());
  let caPath = $state("");
  let code = $state("");
  let mappingPorts = $state<Record<string, string>>({});
  let status = $state<ShellStatus | null>(null);
  let busy = $state(false);
  let err = $state<string | null>(null);

  /** 真实监听地址来自引擎事件(kind=mapping),状态里的 mappings 只是"请求的端口"。 */
  let localAddrs = $state<Record<string, string>>({});

  $effect(() => {
    const s = shell;
    if (!s) return;
    const host = location.hostname || "127.0.0.1";
    if (app.engineCloud && !cloud) cloud = app.engineCloud;
    else if (!cloud) void s.DefaultCloud(host).then((c) => (cloud = cloud || c));
    void s.EngineStatus().then((st) => (status = st));
    const timer = setInterval(() => {
      void s.EngineStatus().then((st) => {
        status = st;
        if (!st.running) localAddrs = {};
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
    return () => {
      clearInterval(timer);
      if (typeof off === "function") off();
    };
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
    if (!cloud.trim()) {
      err = "先填云端帧地址(host:8444)。";
      return;
    }
    // 自签路线允许不选文件:壳会退到 %APPDATA%\\imtree\\root_ca.crt(便于预置/自动化)
    // **按需映射**:启动时不预开任何端口,用到哪个服务再点「映射」(见 mapOne)。
    // 口令可以留空:引擎有 engine.json 持久凭据时能直接续上。
    const mappings: Record<string, string> = {};
    busy = true;
    try {
      localStorage.setItem("imtree.engineCloud", cloud.trim());
      status = await shell.StartEngine(cloud.trim(), caMode, caPath, code.trim(), mappings);
      code = ""; // 一次性码:交给引擎后立刻从界面抹掉
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      err = msg.includes("缺少配对口令")
        ? "首次需要配对口令:点“一键自动配对”,或到网页“发配对口令”后粘贴到这里。"
        : msg;
    } finally {
      busy = false;
    }
  }

  /** 一次点完:网页侧签发口令 → 直接交给本机引擎启动(口令不落到输入框)。 */
  async function autoPair(): Promise<void> {
    const svc = app.svc;
    if (!shell || !svc) return;
    err = null;
    if (!cloud.trim()) {
      err = "先填云端帧地址(host:8444)。";
      return;
    }
    busy = true;
    try {
      localStorage.setItem("imtree.engineCloud", cloud.trim());
      const pair = await svc.issuePairCode(900);
      status = await shell.StartEngine(cloud.trim(), caMode, caPath, pair.code, {});
      code = "";
    } catch (e) {
      err = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
    }
  }

  /** 按需映射:给某个服务开一个本地端口(空=自动)。端口冲突等错误直接显示,不动已有映射。 */
  async function mapOne(sid: string): Promise<void> {
    if (!shell) return;
    err = null;
    const raw = (mappingPorts[sid] ?? "").trim();
    const port = raw ? Number(raw) : 0;
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      err = "端口要写 1-65535,留空=自动分配。";
      return;
    }
    busy = true;
    try {
      const addr = await shell.MapService(sid, port, isAndroid && lanListen);
      localAddrs = { ...localAddrs, [sid]: addr };
      status = await shell.EngineStatus();
    } catch (e) {
      err = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
    }
  }

  async function unmapOne(sid: string): Promise<void> {
    if (!shell) return;
    err = null;
    busy = true;
    try {
      await shell.UnmapService(sid);
      const next = { ...localAddrs };
      delete next[sid];
      localAddrs = next;
      status = await shell.EngineStatus();
    } catch (e) {
      err = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
    }
  }

  async function stop(): Promise<void> {
    if (!shell) return;
    err = null;
    busy = true;
    try {
      await shell.StopEngine();
      status = await shell.EngineStatus();
    } catch (e) {
      err = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
    }
  }

  /** 从状态里解析出某个服务实际落到的本地端口(引擎事件里是 "127.0.0.1:18080")。 */
  function localAddrOf(sid: string): string | null {
    // 状态里的 addrs 由壳维护(轮询可见);本地事件缓存作为补充
    return status?.addrs?.[sid] ?? localAddrs[sid] ?? null;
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
    <p class="acct__msg">
      <span class="status status--offline"><span class="status__dot" aria-hidden="true"></span>未运行</span>
    </p>
    <p class="acct__hint">
      网页不能监听本地端口(也不能挂盘符),这一步需要<b>桌面客户端</b>。
      桌面端装好后这里会多出"配对并启动引擎"。
    </p>
  </section>
{:else}
  <section class="acct__block">
    <h2>本地转发引擎</h2>
    <p class="acct__hint">
      引擎用独立的设备号与配对口令(与网页聊天分开),账号里能看到第二台设备(桌面端 / 手机端)。
    </p>
    <p class="acct__msg">
      <span class="status" class:status--offline={!running}>
        <span class="status__dot" aria-hidden="true"></span>
        {running ? "运行中" : "已停止"}
      </span>
      {#if running}
        <span class="mono"> · {status?.state || "connecting"} · {status?.cloud}</span>
        {#if status?.lastErr}<span class="att__gone"> · {status.lastErr}</span>{/if}
      {/if}
    </p>

    {#if running}
      <div class="acct__form">
        <button class="btn btn--sm btn--quiet" type="button" disabled={busy} onclick={stop}>停止引擎</button>
      </div>
    {:else}
      {#if !app.demo && app.svc && !running}
        <div class="acct__form">
          <button class="btn btn--sm" type="button" disabled={busy} onclick={autoPair}>一键配对并启动代理</button>
          <span class="frow__sub">自动签发一次性配对凭证交给本机代理，无需手抄。</span>
        </div>
      {/if}
      <details style="margin:6px 0">
        <summary class="frow__sub" style="cursor:pointer">高级连接设置（手动配对 / 证书）</summary>
        <div class="acct__form" style="margin-top:8px">
          <input class="input" bind:value={cloud} placeholder="云端帧地址 host:8444" aria-label="云端地址" />
          <div class="seg">
            <button class="seg__i" class:seg__i--on={caMode === "public"} type="button" onclick={() => (caMode = "public")}>公网证书</button>
            <button class="seg__i" class:seg__i--on={caMode === "self"} type="button" onclick={() => (caMode = "self")}>自签 CA</button>
          </div>
          {#if caMode === "self"}
            <button class="btn btn--quiet btn--sm" type="button" onclick={pickCA}>选择 root_ca.crt</button>
            <span class="frow__sub">{caPath || (isAndroid ? "留空使用安装包内置的 root_ca.crt" : "留空则用 %APPDATA%\\imtree\\root_ca.crt")}</span>
          {/if}
        </div>
        <div class="acct__form">
          <input class="input" bind:value={code} placeholder="配对口令（已有本机凭据可留空）" aria-label="配对口令" />
          <button class="btn btn--sm btn--quiet" type="button" disabled={busy} onclick={start}>手动启动</button>
        </div>
      </details>
    {/if}

    <label class="frow__sub" style="display:flex;gap:8px;align-items:center;margin:8px 0">
      <input type="checkbox" checked={autoEngine} onchange={(e) => setAutoEngine(e.currentTarget.checked)} />
      登录后自动启动本机引擎（登出时自动停止并清除本机引擎凭据）
    </label>

    {#if err}<p class="acct__msg att__gone">{err}</p>{/if}

    {#if isAndroid && running}
      <label class="frow__sub" style="display:flex;gap:8px;align-items:center;margin:8px 0">
        <input type="checkbox" checked={lanListen} onchange={(e) => setLan(e.currentTarget.checked)} aria-label="允许局域网访问映射端口" />
        允许局域网访问映射端口(0.0.0.0;同网段设备可连,注意服务自身鉴权)
      </label>
      <p class="acct__hint">改这个开关后,已映射的服务要先「停止」再「映射」才生效。</p>
    {/if}

    {#if app.services.length > 0}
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
                  <span class="frow__sub">{localAddrOf(s.serviceId)?.startsWith("0.0.0.0:") ? `局域网 ${localAddrOf(s.serviceId)}` : localAddrOf(s.serviceId)}</span>
                  <button class="link" type="button" onclick={() => shell!.OpenLocalMapping(localPortOf(s.serviceId)!)}>打开</button>
                  <button class="link" type="button" onclick={() => unmapOne(s.serviceId)}>停止</button>
                {:else}
                  <input
                    class="input input--port"
                    bind:value={mappingPorts[s.serviceId]}
                    placeholder="端口(空=自动)"
                    aria-label={`${s.name} 的本地端口`}
                  />
                  <button class="link" type="button" disabled={busy} onclick={() => mapOne(s.serviceId)}>映射</button>
                {/if}
              {:else}
                <span class="frow__sub">启动引擎后可映射</span>
              {/if}
            </div>
          </li>
        {/each}
      </ul>
    {:else}
      <p class="acct__hint">还没有可映射的服务。</p>
    {/if}
    <p class="acct__hint">
      映射默认只在本机可用,且按需开端口:启动引擎不占用任何端口,点「映射」才监听;留空由系统分配。Android 打开上面的局域网开关后监听 0.0.0.0,用 http://手机IP:端口 访问。
    </p>
  </section>
{/if}
