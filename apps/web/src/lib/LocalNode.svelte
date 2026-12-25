<script lang="ts">
  /**
   * LocalNode.svelte:应用内嵌资源节点配置页（服务 → 本机资源）。
   *
   * 桌面壳（Wails）与 Android 壳共用同一份 UI；浏览器无壳时只展示“网页不能作为节点”
   * 与当前账号已注册的远端自助节点清单（含两步确认吊销）。
   *
   * 安全边界：
   *  - Ed25519 私钥只在 Go 壳内生成并经 DPAPI/Keystore 加密落盘，绝不进入 WebView/JS；
   *  - LAN Relay（局域网加速转发）默认关闭，开启时显式提示风险并在缺证时自动补签 ServerAuth 证书。
   */
  import { app } from "./state.svelte.ts";
  import {
    deriveCloudAddr,
    friendlyServiceError,
    shellApp,
    type LocalNodeServiceCfg,
    type LocalNodeShareCfg,
    type LocalNodeStatus,
  } from "./stores/errors.ts";
  import { shortTime } from "./format.ts";

  const shell = $derived(shellApp());
  const hasNodeApi = $derived(
    typeof shell?.NodeStatus === "function" &&
      typeof shell?.NodePrepareCSR === "function" &&
      typeof shell?.NodeCompleteEnroll === "function" &&
      typeof shell?.NodeSaveConfig === "function" &&
      typeof shell?.NodeStart === "function",
  );
  const isAndroid = (globalThis as unknown as { __imtreeAndroid?: boolean }).__imtreeAndroid === true;

  let status = $state<LocalNodeStatus | null>(null);
  let cloudAddr = $state("");
  let nodeName = $state(isAndroid ? "Android 本机节点" : "桌面本机节点");
  let autoStart = $state(true);
  let services = $state<LocalNodeServiceCfg[]>([]);
  let shares = $state<LocalNodeShareCfg[]>([]);
  let lanEnabled = $state(false);
  let lanListen = $state("0.0.0.0:9443");
  let lanAdvertise = $state("");

  // 添加服务表单
  let svcKey = $state("");
  let svcName = $state("");
  let svcProto = $state<"http" | "tcp" | "udp">("http");
  let svcAddr = $state("127.0.0.1:8080");
  let svcBind = $state("");

  // 添加共享目录表单
  let shName = $state("");
  let shPath = $state("");
  let shReadOnly = $state(true);
  let shBind = $state("");

  let dirty = $state(false);
  let formHydrated = $state(false);
  let busy = $state(false);
  let err = $state<string | null>(null);
  let confirmReset = $state(false);
  let confirmRevokeRemote = $state<string | null>(null);

  function defaultNodeCloudFromStorage(): string {
    const raw = localStorage.getItem("imtree.lastServer");
    if (raw) {
      try {
        const last = JSON.parse(raw) as { backend?: string };
        if (last.backend) return deriveCloudAddr(last.backend, "8445");
      } catch {
        /* ignore */
      }
    }
    return app.engineCloud ? app.engineCloud.replace(/:8444$/, ":8445") : "";
  }

  function hydrateFromStatus(st: LocalNodeStatus, force = false): void {
    status = st;
    if (force || !formHydrated) {
      cloudAddr = st.cloudAddr || defaultNodeCloudFromStorage() || cloudAddr;
      if (st.name) nodeName = st.name;
      autoStart = Boolean(st.autoStart);
      services = (st.services ?? []).map((x) => ({ ...x }));
      shares = (st.shares ?? []).map((x) => ({ ...x }));
      lanEnabled = Boolean(st.lanRelay?.enabled);
      lanListen = st.lanRelay?.listen || "0.0.0.0:9443";
      lanAdvertise = st.lanRelay?.advertise || (st.suggestedLanIp ? `${st.suggestedLanIp}:9443` : "");
      dirty = false;
      formHydrated = true;
    } else if (!cloudAddr) {
      cloudAddr = st.cloudAddr || defaultNodeCloudFromStorage();
    }
  }

  async function refreshStatus(forceForm = false): Promise<void> {
    if (!hasNodeApi || !shell?.NodeStatus) return;
    try {
      const st = await shell.NodeStatus();
      hydrateFromStatus(st, forceForm);
      if (!cloudAddr && shell.DefaultNodeCloud) {
        const raw = localStorage.getItem("imtree.lastServer");
        if (raw) {
          try {
            const last = JSON.parse(raw) as { backend?: string };
            if (last.backend) cloudAddr = await shell.DefaultNodeCloud(last.backend);
          } catch {
            /* ignore */
          }
        }
      }
    } catch (e) {
      err = e instanceof Error ? e.message : String(e);
    }
  }

  $effect(() => {
    if (app.demo) return;
    void app.loadNodes();
    if (!hasNodeApi) return;
    void refreshStatus(true);
    const timer = setInterval(() => void refreshStatus(false), 2500);
    type Rt = { EventsOn?: (n: string, cb: (p: unknown) => void) => () => void };
    const rt = (globalThis as unknown as { runtime?: Rt }).runtime;
    const off = rt?.EventsOn?.("node:status", (payload) => {
      if (payload && typeof payload === "object") {
        hydrateFromStatus(payload as LocalNodeStatus, false);
      }
    });
    return () => {
      clearInterval(timer);
      if (typeof off === "function") off();
    };
  });

  function convLabel(id?: string): string {
    if (!id) return "";
    const g = app.groups.find((x) => x.id === id);
    return g ? `群「${g.name || "未命名群"}」` : `群 ${id.slice(0, 8)}…`;
  }

  function addService(): void {
    err = null;
    const key = svcKey.trim().toLowerCase();
    const addr = svcAddr.trim();
    if (!/^[a-z0-9._-]{1,32}$/.test(key) || key.startsWith("share:")) {
      err = "服务标识须为 1–32 位小写字母、数字、._-，且不能以 share: 开头。";
      return;
    }
    if (services.some((x) => x.key === key)) {
      err = `服务标识「${key}」已存在。`;
      return;
    }
    if (!addr || !addr.includes(":")) {
      err = "本机地址格式应为 host:port（如 127.0.0.1:8080）。";
      return;
    }
    services = [
      ...services,
      {
        key,
        name: svcName.trim() || key,
        proto: svcProto,
        localAddr: addr,
        bindConv: svcBind || undefined,
      },
    ];
    svcKey = "";
    svcName = "";
    svcBind = "";
    dirty = true;
  }

  function removeService(key: string): void {
    services = services.filter((x) => x.key !== key);
    dirty = true;
  }

  async function pickShareDir(): Promise<void> {
    if (!shell?.PickDirectory) return;
    err = null;
    try {
      const p = await shell.PickDirectory();
      if (p) shPath = p;
    } catch (e) {
      err = e instanceof Error ? e.message : String(e);
    }
  }

  function addShare(): void {
    err = null;
    const name = shName.trim();
    const path = shPath.trim();
    if (!name || name.length > 64 || /[\\/:]|\.\./.test(name)) {
      err = "共享目录名须为 1–64 字符，且不能包含 /、\\、: 或 ..。";
      return;
    }
    if (shares.some((x) => x.name === name)) {
      err = `共享目录「${name}」已存在。`;
      return;
    }
    if (!path) {
      err = "请填写或选择本机绝对目录路径。";
      return;
    }
    shares = [
      ...shares,
      {
        name,
        path,
        readOnly: shReadOnly,
        bindConv: shBind || undefined,
      },
    ];
    shName = "";
    shPath = "";
    shBind = "";
    dirty = true;
  }

  function removeShare(name: string): void {
    shares = shares.filter((x) => x.name !== name);
    dirty = true;
  }

  async function enrollInternal(wantLan: boolean): Promise<LocalNodeStatus> {
    if (!shell?.NodePrepareCSR || !shell?.NodeCompleteEnroll || !app.svc) {
      throw new Error("当前环境不支持节点注册");
    }
    const targetCloud = cloudAddr.trim() || defaultNodeCloudFromStorage();
    if (!targetCloud) {
      throw new Error("请先填写云端节点口地址(host:8445)");
    }
    const csr = await shell.NodePrepareCSR(wantLan);
    const res = await app.svc.enrollNode({
      name: nodeName.trim() || undefined,
      csr_pem: csr.csrPem,
      ...(csr.lanCsrPem ? { lan_csr_pem: csr.lanCsrPem } : {}),
    });
    const st = await shell.NodeCompleteEnroll(
      {
        nodeId: res.node_id,
        name: res.name,
        owner: res.owner,
        certPem: res.cert_pem,
        caPem: res.ca_pem,
        certSerial: res.cert_serial,
        certExpiresAt: res.cert_expires_at,
        lanCertPem: res.lan_cert_pem,
        lanCertSerial: res.lan_cert_serial,
        lanCertExpiresAt: res.lan_cert_expires_at,
      },
      targetCloud,
    );
    hydrateFromStatus(st, false);
    await app.loadNodes();
    return st;
  }

  async function renewInternal(wantLan: boolean): Promise<LocalNodeStatus> {
    if (!shell?.NodePrepareCSR || !shell?.NodeCompleteRenew || !app.svc || !status?.nodeId) {
      throw new Error("本机节点尚未注册");
    }
    const csr = await shell.NodePrepareCSR(wantLan);
    const res = await app.svc.renewNode(status.nodeId, {
      csr_pem: csr.csrPem,
      ...(csr.lanCsrPem ? { lan_csr_pem: csr.lanCsrPem } : {}),
    });
    const st = await shell.NodeCompleteRenew({
      nodeId: res.node_id,
      name: res.name,
      owner: res.owner,
      certPem: res.cert_pem,
      caPem: res.ca_pem,
      certSerial: res.cert_serial,
      certExpiresAt: res.cert_expires_at,
      lanCertPem: res.lan_cert_pem,
      lanCertSerial: res.lan_cert_serial,
      lanCertExpiresAt: res.lan_cert_expires_at,
    });
    hydrateFromStatus(st, false);
    await app.loadNodes();
    return st;
  }

  async function onEnroll(): Promise<void> {
    err = null;
    busy = true;
    try {
      await enrollInternal(lanEnabled);
      app.notice = "本机节点已注册，私钥已加密保存在本机。";
    } catch (e) {
      err = friendlyServiceError(e);
    } finally {
      busy = false;
    }
  }

  async function onRenew(wantLan?: boolean): Promise<void> {
    err = null;
    busy = true;
    try {
      await renewInternal(wantLan ?? Boolean(status?.hasLanCert || lanEnabled));
      app.notice = "节点证书已续期。";
    } catch (e) {
      err = friendlyServiceError(e);
    } finally {
      busy = false;
    }
  }

  async function saveInternal(): Promise<LocalNodeStatus | null> {
    if (!shell?.NodeSaveConfig) return null;
    let cur = status;
    if (!cur?.enrolled) {
      cur = await enrollInternal(lanEnabled);
    } else if (lanEnabled && !cur.hasLanCert) {
      cur = await renewInternal(true);
    }
    const next = await shell.NodeSaveConfig({
      cloudAddr: cloudAddr.trim() || cur.cloudAddr || defaultNodeCloudFromStorage(),
      autoStart,
      services,
      shares,
      lanRelay: {
        enabled: lanEnabled,
        listen: lanListen.trim(),
        advertise: lanAdvertise.trim(),
      },
    });
    hydrateFromStatus(next, true);
    if (app.svc) await app.loadServiceData();
    return next;
  }

  async function onSave(): Promise<void> {
    if (!shell?.NodeSaveConfig) return;
    err = null;
    busy = true;
    try {
      const next = await saveInternal();
      if (next) {
        app.notice = next.running
          ? "配置已保存，本机节点已自动重注册。"
          : "配置已保存。";
      }
    } catch (e) {
      err = friendlyServiceError(e);
    } finally {
      busy = false;
    }
  }

  async function onStart(): Promise<void> {
    if (!shell?.NodeStart) return;
    err = null;
    busy = true;
    try {
      if (dirty) {
        const saved = await saveInternal();
        if (!saved) return;
      }
      let cur = status;
      if (!cur?.enrolled) cur = await enrollInternal(lanEnabled);
      else if (lanEnabled && !cur.hasLanCert) cur = await renewInternal(true);
      const next = await shell.NodeStart(cloudAddr.trim() || cur.cloudAddr || defaultNodeCloudFromStorage());
      hydrateFromStatus(next, false);
      app.notice = "本机节点正在连接云端…";
      setTimeout(() => void app.loadServiceData(), 1500);
    } catch (e) {
      err = friendlyServiceError(e);
    } finally {
      busy = false;
    }
  }

  async function onStop(): Promise<void> {
    if (!shell?.NodeStop) return;
    err = null;
    busy = true;
    try {
      await shell.NodeStop();
      await refreshStatus(false);
      app.notice = "本机节点已停止。";
    } catch (e) {
      err = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
    }
  }

  async function onResetLocal(): Promise<void> {
    if (!shell?.NodeReset) return;
    confirmReset = false;
    err = null;
    busy = true;
    try {
      const id = status?.nodeId;
      if (id && app.svc) {
        await app.svc.revokeNode(id).catch(() => {});
      }
      await shell.NodeReset();
      formHydrated = false;
      await refreshStatus(true);
      await app.loadServiceData();
      app.notice = "本机节点已注销并清除本地证书。";
    } catch (e) {
      err = friendlyServiceError(e);
    } finally {
      busy = false;
    }
  }

  async function revokeRemote(id: string): Promise<void> {
    confirmRevokeRemote = null;
    if (status?.nodeId === id && shell?.NodeReset) {
      await onResetLocal();
      return;
    }
    await app.revokeNode(id);
  }
</script>

{#if app.demo}
  <section class="acct__block">
    <h2>本机资源节点</h2>
    <p class="acct__hint">当前是离线演示模式，不会注册节点或暴露本机服务与目录。</p>
  </section>
{:else}
  {#if !hasNodeApi}
    <section class="acct__block">
      <h2>本机资源节点</h2>
      <p class="acct__hint">
        网页浏览器不能作为资源节点（无法监听本机端口或读取本地目录）。请在 <b>桌面端</b> 或 <b>Android 客户端</b> 中配置本机服务与共享目录；下方可查看和吊销你已注册的节点。
      </p>
    </section>
  {:else}
    <section class="acct__block">
      <h2>本机资源节点</h2>
      <p class="acct__hint">
        将当前设备注册为你账号下的资源节点，在软件内直接声明要分享的本机服务与共享目录。Ed25519 私钥仅保存在本机加密存储中，不会上传到服务器。
      </p>

      <p class="acct__msg">
        <span class="status" class:status--offline={!status?.connected}>
          <span class="status__dot" aria-hidden="true"></span>
          {#if status?.connected}
            在线
          {:else if status?.running}
            连接中
          {:else if status?.enrolled}
            已停止
          {:else}
            未注册
          {/if}
        </span>
        {#if status?.nodeId}
          <span class="mono"> · {status.nodeId}</span>
        {/if}
        {#if status?.needsRenew}
          <span class="badge badge--warn">证书临近过期</span>
        {/if}
      </p>

      {#if status?.lastErr}
        <p class="acct__msg acct__msg--err">{status.lastErr}</p>
      {/if}
      {#if err}
        <p class="acct__msg acct__msg--err">{err}</p>
      {/if}

      <div class="acct__fields">
        <label class="field">
          <span>节点云端地址（mTLS 节点口 8445）</span>
          <input class="input" bind:value={cloudAddr} oninput={() => (dirty = true)} placeholder="host:8445" />
        </label>
        <label class="field">
          <span>节点显示名</span>
          <input class="input" bind:value={nodeName} disabled={Boolean(status?.enrolled)} placeholder="例如：家里的电脑" />
        </label>
      </div>

      {#if status?.enrolled}
        <p class="frow__sub">
          属主：{status.owner} · 证书到期：{status.certExpiresAt ? shortTime(Date.parse(status.certExpiresAt)) : "—"}
          {#if status.hasLanCert && status.lanCertExpiresAt}
            · LAN 证书到期：{shortTime(Date.parse(status.lanCertExpiresAt))}
          {/if}
        </p>
      {/if}

      <label class="admin__check">
        <input type="checkbox" bind:checked={autoStart} onchange={() => (dirty = true)} />
        登录后自动启动本机节点（证书不足 30 天时自动静默续期）
      </label>

      <div class="acct__form">
        {#if !status?.enrolled}
          <button class="btn btn--sm" type="button" disabled={busy} onclick={onEnroll}>注册本机节点</button>
        {:else}
          {#if status.running}
            <button class="btn btn--sm btn--quiet" type="button" disabled={busy} onclick={onStop}>停止节点</button>
          {:else}
            <button class="btn btn--sm" type="button" disabled={busy} onclick={onStart}>启动节点</button>
          {/if}
          <button class="btn btn--sm btn--quiet" type="button" disabled={busy} onclick={() => onRenew()}>
            续期证书
          </button>
          {#if confirmReset}
            <button class="btn btn--sm btn--danger" type="button" disabled={busy} onclick={onResetLocal}>确认注销</button>
            <button class="btn btn--sm btn--text" type="button" onclick={() => (confirmReset = false)}>取消</button>
          {:else}
            <button class="btn btn--sm btn--text link--danger" type="button" disabled={busy} onclick={() => (confirmReset = true)}>注销本机节点</button>
          {/if}
        {/if}
      </div>
    </section>

    <section class="acct__block">
      <h2>本机服务（{services.length}）</h2>
      <p class="acct__hint">
        暴露当前设备或内网可达的 TCP/HTTP/UDP 服务。服务 ID 会自动加上本机节点前缀，避免与他人冲突。
      </p>

      {#if services.length > 0}
        <ul class="flist">
          {#each services as s (s.key)}
            <li class="frow">
              <div class="frow__meta">
                <span class="frow__name">
                  {s.name}
                  <span class="badge">{s.proto.toUpperCase()}</span>
                </span>
                <span class="frow__sub mono">
                  {status?.nodeId || "<本机节点>"}:{s.key} → {s.localAddr}
                  {#if s.bindConv} · {convLabel(s.bindConv)}{/if}
                </span>
              </div>
              <div class="frow__act">
                <button class="link link--danger" type="button" onclick={() => removeService(s.key)}>移除</button>
              </div>
            </li>
          {/each}
        </ul>
      {/if}

      <div class="acct__fields">
        <label class="field">
          <span>短标识（小写字母/数字/._-）</span>
          <input class="input" bind:value={svcKey} placeholder="例如：nas" />
        </label>
        <label class="field">
          <span>展示名</span>
          <input class="input" bind:value={svcName} placeholder="例如：家庭 NAS" />
        </label>
        <label class="field">
          <span>协议</span>
          <select class="input" bind:value={svcProto}>
            <option value="http">HTTP</option>
            <option value="tcp">TCP</option>
            <option value="udp">UDP</option>
          </select>
        </label>
        <label class="field">
          <span>本机地址</span>
          <input class="input" bind:value={svcAddr} placeholder="127.0.0.1:8080" />
        </label>
        <label class="field">
          <span>绑定到群（可选）</span>
          <select class="input" bind:value={svcBind}>
            <option value="">不绑定（仅本人或授权可见）</option>
            {#each app.groups as g (g.id)}
              <option value={g.id}>{g.name || g.id.slice(0, 8)}</option>
            {/each}
          </select>
        </label>
      </div>
      <div class="acct__form">
        <button class="btn btn--sm btn--quiet" type="button" onclick={addService}>添加服务</button>
      </div>
    </section>

    <section class="acct__block">
      <h2>共享目录（{shares.length}）</h2>
      <p class="acct__hint">
        每个共享目录会在节点内启动独立的 WebDAV 服务（仅监听本机回环）。
        {#if isAndroid}Android 的系统目录选择器（SAF DocumentsProvider）尚未落地，可先使用应用共享目录或填写应用可读的绝对路径。{/if}
      </p>

      {#if shares.length > 0}
        <ul class="flist">
          {#each shares as sh (sh.name)}
            <li class="frow">
              <div class="frow__meta">
                <span class="frow__name">
                  {sh.name}
                  <span class="badge">{sh.readOnly ? "只读" : "读写"}</span>
                </span>
                <span class="frow__sub mono">
                  {sh.path}
                  {#if sh.bindConv} · {convLabel(sh.bindConv)}{/if}
                </span>
              </div>
              <div class="frow__act">
                <button class="link link--danger" type="button" onclick={() => removeShare(sh.name)}>移除</button>
              </div>
            </li>
          {/each}
        </ul>
      {/if}

      <div class="acct__fields">
        <label class="field">
          <span>目录名称</span>
          <input class="input" bind:value={shName} placeholder="例如：docs" />
        </label>
        <label class="field">
          <span>本机绝对路径</span>
          <div class="input-group">
            <input class="input" bind:value={shPath} placeholder={isAndroid ? "点右侧按钮取应用共享目录" : "选择或输入目录绝对路径"} />
            {#if shell?.PickDirectory}
              <button class="btn btn--sm btn--quiet" type="button" onclick={pickShareDir}>
                {isAndroid ? "应用目录" : "选择目录"}
              </button>
            {/if}
          </div>
        </label>
        <label class="field">
          <span>绑定到群（可选）</span>
          <select class="input" bind:value={shBind}>
            <option value="">不绑定</option>
            {#each app.groups as g (g.id)}
              <option value={g.id}>{g.name || g.id.slice(0, 8)}</option>
            {/each}
          </select>
        </label>
      </div>
      <label class="admin__check">
        <input type="checkbox" bind:checked={shReadOnly} />
        只读共享（禁止远端写入或删除文件）
      </label>
      <div class="acct__form">
        <button class="btn btn--sm btn--quiet" type="button" onclick={addShare}>添加共享目录</button>
      </div>
    </section>

    <section class="acct__block">
      <h2>局域网加速转发（可选，默认关闭）</h2>
      <label class="admin__check">
        <input type="checkbox" bind:checked={lanEnabled} onchange={() => (dirty = true)} />
        启用 LAN Relay（同局域网客户端经一次性票据直连本节点，失败自动回落云端）
      </label>
      {#if lanEnabled}
        <p class="acct__hint">
          风险提示：启用后局域网转发流量不经过云端，因此<b>没有云端逐字节限速与实时断流</b>；仅支持 TCP/HTTP 服务，UDP 与网页 <code>/proxy</code> 仍走云端。若当前没有 LAN 证书，保存或启动时会自动补签。
        </p>
        <div class="acct__fields">
          <label class="field">
            <span>监听地址</span>
            <input class="input" bind:value={lanListen} oninput={() => (dirty = true)} placeholder="0.0.0.0:9443" />
          </label>
          <label class="field">
            <span>通告地址（局域网可达 IP:端口）</span>
            <input class="input" bind:value={lanAdvertise} oninput={() => (dirty = true)} placeholder={status?.suggestedLanIp ? `${status.suggestedLanIp}:9443` : "192.168.1.10:9443"} />
          </label>
        </div>
      {/if}
      <div class="acct__form">
        <button class="btn btn--sm" type="button" disabled={busy} onclick={onSave}>
          {dirty ? "保存并生效（有未保存修改）" : "保存配置"}
        </button>
        {#if status?.enrolled && !status.hasLanCert && lanEnabled}
          <button class="btn btn--sm btn--quiet" type="button" disabled={busy} onclick={() => onRenew(true)}>
            立即补签 LAN 证书
          </button>
        {/if}
      </div>
    </section>
  {/if}

  <section class="acct__block">
    <h2>我的自助节点（{app.nodes.length} / 8）</h2>
    {#if app.nodes.length === 0}
      <p class="acct__hint">账号下还没有自助注册的资源节点。</p>
    {:else}
      <ul class="flist">
        {#each app.nodes as n (n.id)}
          <li class="frow" class:frow--dim={!n.online}>
            <div class="frow__meta">
              <span class="frow__name">
                {n.name || n.id}
                {#if status?.nodeId === n.id}<span class="badge badge--own">本机</span>{/if}
                <span class="badge">{n.online ? "在线" : "离线"}</span>
              </span>
              <span class="frow__sub mono">
                {n.id} · 到期 {n.cert_expires_at ? shortTime(n.cert_expires_at) : "—"}
                {#if n.last_seen} · 最后活跃 {shortTime(n.last_seen)}{/if}
              </span>
            </div>
            <div class="frow__act">
              {#if confirmRevokeRemote === n.id}
                <button class="link link--danger" type="button" onclick={() => revokeRemote(n.id)}>确认吊销</button>
                <button class="link" type="button" onclick={() => (confirmRevokeRemote = null)}>取消</button>
              {:else}
                <button class="link link--danger" type="button" onclick={() => (confirmRevokeRemote = n.id)}>吊销</button>
              {/if}
            </div>
          </li>
        {/each}
      </ul>
    {/if}
  </section>
{/if}
