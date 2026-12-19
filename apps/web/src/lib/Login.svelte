<script lang="ts">
  import { app, shellApp } from "./state.svelte.ts";
  import { deriveCloudAddr } from "./stores/errors.ts";
  import Mark from "./Mark.svelte";

  const fromQuery = new URLSearchParams(location.search).get("server");
  /** 上次连过的后端(壳里反代端口每次启动都变,普通浏览器裸访 `/` 也用它自动恢复);坏了就当没有。 */
  function lastServer(): { backend: string; caMode?: "public" | "self"; caPath: string } | null {
    if (fromQuery) return null;
    try {
      const raw = localStorage.getItem("imtree.lastServer");
      if (!raw) return null;
      const v = JSON.parse(raw) as { backend?: unknown; caMode?: unknown; caPath?: unknown };
      if (typeof v.backend !== "string" || !v.backend) return null;
      return {
        backend: v.backend,
        caMode: v.caMode === "self" || v.caMode === "public" ? v.caMode : undefined,
        caPath: typeof v.caPath === "string" ? v.caPath : "",
      };
    } catch {
      return null;
    }
  }
  const stored = lastServer();
  const defaultWebServer = import.meta.env.DEV
    ? "dev"
    : location.origin.startsWith("http")
      ? location.origin
      : "";
  let server = $state(
    app.shellMode ? (fromQuery ?? stored?.backend ?? "") : (fromQuery ?? stored?.backend ?? defaultWebServer),
  );
  let mode = $state<"login" | "register">("login");
  let username = $state("");
  let password = $state("");
  let invite = $state("");
  // 桌面壳:界面不直连后端(Windows 证书库不收自签根),而是让壳起一个本地回环反代,
  // TLS 由 Go 用 pin 的根 CA 处理 —— 用户零操作,也不需要装任何证书。
  const shell = shellApp();
  let caMode = $state<"public" | "self">(
    // 预填优先;否则 Android 壳:自托管服务器多为自签 CA(安装包内置了开发根 CA),默认选自签;
    // 桌面壳/浏览器维持公网证书优先。
    stored?.caMode ??
      ((globalThis as unknown as { __imtreeAndroid?: boolean }).__imtreeAndroid ? "self" : "public"),
  );
  let caPath = $state(stored?.caPath ?? "");
  let busy = $state(false);

  /** 内部错误翻成人话(界面不把技术措辞丢给用户)。 */
  function friendly(msg: string): string {
    if (msg.includes("缺少可用凭证")) return "还没有登录。用用户名和口令登录一次,之后会自动续上。";
    if (msg.includes("RefreshReplayedError") || msg.includes("refresh 已提交过"))
      return "登录状态需要重建(网络中断过一次)。再登录一次即可。";
    if (msg.includes("ERR_NOT_AUTHENTICATED")) return "用户名或口令不对。";
    if (msg.includes("ERR_ACCOUNT_DISABLED")) return "账号已被管理员停用,请联系管理员。";
    if (msg.includes("ERR_CONFLICT")) return "这个用户名已经有人用了,换一个。";
    if (msg.includes("ERR_RATE_LIMITED")) return "试得太频繁了,等一分钟再试。";
    if (msg.includes("ERR_BAD_REQUEST") && mode === "register")
      return /口令|密码|password|长度|8\s*位|用户名|username/i.test(msg)
        ? msg
        : "邀请码无效、过期或已用完。找管理员再要一个。";
    if (msg.toLowerCase().includes("fetch") || msg.includes("ws "))
      return "连不上服务器。确认地址、端口,以及服务器是否在运行。";
    return msg;
  }

  /** 把输入的服务器地址归一化：dev 保持；缺协议补 https://；去掉末尾斜杠。
   * 裸 "IP:端口" 若不补协议会被浏览器当相对路径（变成当前站点的 /IP:端口/ws）。 */
  function normalizeServer(raw: string): string {
    const s = raw.trim();
    if (s === "" || s === "dev") return s;
    const withScheme = /^https?:\/\//i.test(s) ? s : `https://${s}`;
    return withScheme.replace(/\/+$/, "");
  }

  async function submit(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    app.error = null;
    if (mode === "register" && [...password].length < 8) {
      app.error = "口令至少需要 8 位字符。";
      return;
    }
    if (!server || !username || !password) return;
    if (mode === "register" && !invite) return;
    busy = true;
    try {
      server = normalizeServer(server);
      let target = server;
      // 逻辑服务器 = 用户填的真实后端地址(壳里 target 会被换成 127.0.0.1:<随机端口> 反代,
      // 按它分段本地库会导致每次启动都换库)
      const rawServer = target;
      // 记下真实的云端主机(给桌面引擎的默认帧口用):支持 IPv4/域名/IPv6
      const cloud = deriveCloudAddr(target);
      if (cloud) app.engineCloud = cloud;
      if (shell) {
        // 壳里:后端地址交给 Go 起本地反代,界面只连 127.0.0.1(证书由 Go 处理)
        target = await shell.StartProxy(target, caMode, caPath);
        // 反代起来后才记:下次启动自动复用同一后端(只存非机密配置)
        localStorage.setItem("imtree.lastServer", JSON.stringify({ backend: rawServer, caMode, caPath }));
      }
      if (mode === "register") await app.register(target, invite, username, password, rawServer);
      else await app.login(target, username, password, rawServer);
      if (!shell && rawServer) {
        localStorage.setItem("imtree.lastServer", JSON.stringify({ backend: rawServer }));
      }
    } catch (err) {
      // 壳的 StartProxy 等非门面错误也要让用户看见;门面已写入的更具体错误不覆盖
      if (!app.error) app.error = err instanceof Error ? err.message : String(err);
    } finally {
      busy = false;
    }
  }
</script>

<div class="login">
  <form class="login__card" onsubmit={submit}>
    <div class="login__brand"><Mark size={22} /> imtree</div>
    <p class="login__lede">
      消息、文件、服务都在你自己的服务器上。第一次用需要一张邀请码。
    </p>

    <label class="field">
      <span>服务器地址</span>
      <input bind:value={server} placeholder={import.meta.env.DEV ? "dev(本机联调)或 https://你的服务器:8443" : "https://你的服务器:8443"} autocomplete="url" required />
    </label>

    {#if shell}
      <div class="login__row">
        <span class="frow__sub">证书</span>
        <button class="btn btn--text" type="button" onclick={() => (caMode = "public")} aria-pressed={caMode === "public"}>
          {caMode === "public" ? "● 公网证书" : "○ 公网证书"}
        </button>
        <button class="btn btn--text" type="button" onclick={() => (caMode = "self")} aria-pressed={caMode === "self"}>
          {caMode === "self" ? "● 自签 CA" : "○ 自签 CA"}
        </button>
        {#if caMode === "self"}
          <button class="btn btn--text" type="button" onclick={async () => { const p = await shell?.PickCAFile(); if (p) caPath = p; }}>
            选择 root_ca.crt
          </button>
        {/if}
      </div>
      {#if caMode === "self"}
        <p class="login__lede" style="font-size:12px">留空则用安装包内置的 root_ca.crt(Android)或 %APPDATA%\imtree\root_ca.crt</p>
      {/if}
    {/if}

    {#if mode === "register"}
      <label class="field">
        <span>邀请码</span>
        <input bind:value={invite} placeholder="管理员给你的那串" autocomplete="one-time-code" required />
      </label>
    {/if}

    <label class="field">
      <span>用户名</span>
      <input bind:value={username} autocomplete="username" required />
    </label>
    <label class="field">
      <span>口令</span>
      <input type="password" bind:value={password} autocomplete={mode === "register" ? "new-password" : "current-password"} minlength={mode === "register" ? 8 : undefined} required />
    </label>

    <div class="login__row">
      <button class="btn" type="submit" disabled={busy}>
        {busy ? (mode === "register" ? "注册中…" : "登录中…") : mode === "register" ? "注册并登录" : "登录"}
      </button>
      <button class="btn btn--text" type="button" onclick={() => { mode = mode === "login" ? "register" : "login"; app.error = null; }}>
        {mode === "login" ? "有邀请码,先注册" : "已有账号,去登录"}
      </button>
    </div>

    <div class="login__row">
      <button class="btn btn--text" type="button" onclick={() => app.enterDemo()}>查看离线演示</button>
    </div>

    {#if app.error}
      <p class="login__err">{friendly(app.error)}</p>
    {/if}
  </form>
</div>
