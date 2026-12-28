<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import qrcode from "qrcode-generator";
  import { ImtreeHttp, isReservedUserIdName } from "@imtree/core/browser";
  import { app, deviceName, shellApp } from "./state.svelte.ts";
  import { deriveCloudAddr } from "./stores/errors.ts";
  import { demoEnabled, demoOnly } from "./demoFlag.ts";
  import Mark from "./Mark.svelte";

  const demoOn = demoEnabled();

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
  const shellAtInit = Boolean(shellApp());
  const demoOnlyOn = demoOnly();
  const envDefaultServer = (import.meta.env.VITE_DEFAULT_SERVER ?? "").trim();
  const defaultWebServer = import.meta.env.DEV
    ? "dev"
    : demoOnlyOn
      ? ""
      : envDefaultServer || (location.origin.startsWith("http") ? location.origin : "");
  let server = $state(
    shellAtInit ? (fromQuery ?? stored?.backend ?? "") : (fromQuery ?? stored?.backend ?? defaultWebServer),
  );
  let mode = $state<"login" | "register" | "reset">("login");
  let loginMethod = $state<"password" | "email_code" | "qr">("password");
  let qrReqId = $state("");
  let qrPollSecret = $state("");
  let qrUrl = $state("");
  let qrStatus = $state<"idle" | "loading" | "pending" | "approved" | "confirm" | "rejected" | "expired">("idle");
  let qrExpiresAt = $state(0);
  let qrNow = $state(Math.floor(Date.now() / 1000));
  let qrPollTimer: ReturnType<typeof setInterval> | null = null;
  let qrTickTimer: ReturnType<typeof setInterval> | null = null;
  let qrRedeeming = false;
  let qrConfirming = $state(false);
  let qrTarget = $state("");
  let qrRawServer = $state("");
  /** 已核销待确认的临时登录凭证（只在内存；取消即清空，不落盘）。 */
  let qrPending = $state<null | {
    user_id: string;
    device_id: string;
    access_token: string;
    refresh_token: string;
    expires_at: string;
    session_max_exp: number;
  }>(null);

  const qrSvg = $derived.by(() => {
    if (!qrUrl) return "";
    const qr = qrcode(0, "M");
    qr.addData(qrUrl);
    qr.make();
    return qr.createSvgTag({ cellSize: 4, margin: 2 });
  });
  const qrRemaining = $derived(qrExpiresAt > 0 ? Math.max(0, qrExpiresAt - qrNow) : 0);

  function stopQrPolling(): void {
    if (qrPollTimer) {
      clearInterval(qrPollTimer);
      qrPollTimer = null;
    }
    if (qrTickTimer) {
      clearInterval(qrTickTimer);
      qrTickTimer = null;
    }
  }

  async function startQrFlow(): Promise<void> {
    stopQrPolling();
    qrStatus = "loading";
    qrUrl = "";
    qrRedeeming = false;
    qrConfirming = false;
    qrPending = null;
    app.error = null;
    const addr = normalizeServer(server);
    if (!addr) {
      qrStatus = "idle";
      app.error = "请先填写服务器地址。";
      return;
    }
    try {
      server = addr;
      const rawServer = addr;
      let target = addr;
      if (shell) {
        target = await shell.StartProxy(addr, caMode, caPath);
        localStorage.setItem("imtree.lastServer", JSON.stringify({ backend: rawServer, caMode, caPath }));
      }
      const httpBase = target === "dev" ? location.origin : target.replace(/\/+$/, "");
      const http = new ImtreeHttp({ baseUrl: httpBase, accessToken: () => undefined });
      const res = await http.startQrLogin({ device_name: deviceName(), ua: navigator.userAgent });
      qrReqId = res.request_id;
      qrPollSecret = res.poll_secret;
      qrUrl = res.qr_url;
      qrExpiresAt = res.expires_at;
      qrTarget = target;
      qrRawServer = rawServer;
      qrNow = Math.floor(Date.now() / 1000);
      qrStatus = "pending";
      qrTickTimer = setInterval(() => {
        qrNow = Math.floor(Date.now() / 1000);
        if (qrExpiresAt > 0 && qrNow >= qrExpiresAt && qrStatus === "pending") {
          qrStatus = "expired";
          stopQrPolling();
        }
      }, 1000);
      qrPollTimer = setInterval(async () => {
        if (!qrReqId || !qrPollSecret || qrRedeeming) return;
        try {
          const st = await http.pollQrLoginStatus(qrReqId, qrPollSecret);
          if (st.status === "approved") {
            qrRedeeming = true;
            qrStatus = "approved";
            stopQrPolling();
            try {
              // 安全契约：核销后先展示将登录的 user_id 并让用户确认，确认前不建链、不落凭证。
              qrPending = await http.redeemQrLogin(qrReqId, qrPollSecret);
              qrStatus = "confirm";
            } catch (e) {
              qrStatus = "expired";
              app.error = e instanceof Error ? e.message : String(e);
            }
          } else if (st.status === "rejected") {
            qrStatus = "rejected";
            stopQrPolling();
          } else if (st.status === "expired" || st.status === "consumed") {
            qrStatus = "expired";
            stopQrPolling();
          }
        } catch {
          /* ignore transient poll error */
        }
      }, 2000);
    } catch (e) {
      qrStatus = "expired";
      app.error = e instanceof Error ? e.message : String(e);
    }
  }

  /** 桌面端核销后的二次确认：只有用户确认是本人账号才建链落凭证（安全契约，防 QR 钓鱼）。 */
  async function confirmQrLogin(): Promise<void> {
    const pending = qrPending;
    if (!pending || qrConfirming) return;
    qrConfirming = true;
    app.error = null;
    try {
      const target = qrTarget || server;
      await app.completeQrLogin(target, pending, qrRawServer);
      qrPending = null;
      if (!shell && qrRawServer) {
        localStorage.setItem("imtree.lastServer", JSON.stringify({ backend: qrRawServer }));
      }
    } catch (e) {
      if (!app.error) app.error = e instanceof Error ? e.message : String(e);
      qrPending = null;
      qrStatus = "expired";
    } finally {
      qrConfirming = false;
    }
  }

  function cancelQrLogin(): void {
    stopQrPolling();
    qrPending = null;
    qrReqId = "";
    qrPollSecret = "";
    qrUrl = "";
    qrStatus = "idle";
    app.error = null;
  }

  let username = $state("");
  let password = $state("");
  let confirmPassword = $state("");
  let showPwd = $state(false);
  let email = $state("");
  let emailCode = $state("");
  let invite = $state("");
  let emailCodeEnabled = $state<boolean | null>(null);
  let emailLoginEnabled = $state<boolean | null>(null);
  let checkedServer = "";
  type ServerCheck = { state: "idle" | "checking" | "ok" | "error"; message: string };
  let serverCheck = $state<ServerCheck>({ state: "idle", message: "" });
  let serverCheckSeq = 0;
  let codeBusy = $state(false);
  let codeCooldown = $state(0);
  let codeHint = $state<string | null>(null);
  let infoHint = $state<string | null>(null);
  let cooldownTimer: ReturnType<typeof setInterval> | null = null;
  const isAndroid = (globalThis as unknown as { __imtreeAndroid?: boolean }).__imtreeAndroid === true;

  onDestroy(() => {
    if (cooldownTimer) clearInterval(cooldownTimer);
    stopQrPolling();
  });

  function startCooldown(secs: number): void {
    if (cooldownTimer) clearInterval(cooldownTimer);
    codeCooldown = Math.max(1, Math.floor(secs || 60));
    cooldownTimer = setInterval(() => {
      if (codeCooldown <= 1) {
        codeCooldown = 0;
        if (cooldownTimer) {
          clearInterval(cooldownTimer);
          cooldownTimer = null;
        }
      } else {
        codeCooldown -= 1;
      }
    }, 1000);
  }

  async function probeEmailCapability(): Promise<void> {
    const target = normalizeServer(server);
    if (!target || shell) return;
    if (checkedServer === target && emailCodeEnabled !== null) return;
    checkedServer = target;
    try {
      const caps = await app.fetchAuthCapabilities(target);
      emailCodeEnabled = Boolean(caps.email_code_enabled);
      emailLoginEnabled =
        typeof caps.email_login_enabled === "boolean"
          ? Boolean(caps.email_login_enabled)
          : Boolean(caps.email_code_enabled);
      if (mode === "login" && loginMethod === "email_code" && emailLoginEnabled === false) {
        loginMethod = "password";
      }
    } catch {
      emailCodeEnabled = null;
      emailLoginEnabled = null;
    }
  }
  // 桌面壳:界面不直连后端(Windows 证书库不收自签根),而是让壳起一个本地回环反代,
  // TLS 由 Go 用 pin 的根 CA 处理 —— 用户零操作,也不需要装任何证书。
  const shell = shellApp();

  onMount(() => {
    const hash = location.hash || "";
    const m = hash.match(/(?:^#|&)invite=([^&]+)/);
    if (m?.[1]) {
      invite = decodeURIComponent(m[1]).trim();
      mode = "register";
      history.replaceState(null, "", location.pathname + location.search);
    }
    if (!shell && server.trim()) void probeEmailCapability();
  });
  let caMode = $state<"public" | "self">(
    // 预填优先;否则 Android 壳:自托管服务器多为自签 CA(安装包内置了开发根 CA),默认选自签;
    // 桌面壳/浏览器维持公网证书优先。
    stored?.caMode ??
      ((globalThis as unknown as { __imtreeAndroid?: boolean }).__imtreeAndroid ? "self" : "public"),
  );
  let caPath = $state(stored?.caPath ?? "");
  let busy = $state(false);

  async function fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs = 5000): Promise<Response> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      return await fetch(url, { ...init, signal: ctrl.signal, cache: "no-store" });
    } finally {
      clearTimeout(timer);
    }
  }

  /** 填写完成时校验服务器地址：格式错误、地址/端口不通、不是 imtree、以及浏览器证书/CORS 拦截都给出可操作提示。 */
  async function validateServer(): Promise<void> {
    const raw = server.trim();
    const seq = ++serverCheckSeq;
    const commit = (state: ServerCheck["state"], message: string) => {
      if (seq === serverCheckSeq) serverCheck = { state, message };
    };
    if (!raw) {
      commit("error", "请填写服务器地址，例如 https://你的服务器:8443。");
      return;
    }
    const addr = normalizeServer(raw);
    if (shell && addr === "dev") {
      commit("error", "桌面/手机壳不支持 dev，请填写完整的服务器地址，例如 https://你的服务器:8443。");
      return;
    }
    if (/\s/.test(raw)) {
      commit("error", "服务器地址格式不正确，请填写类似 https://你的服务器:8443 的地址。");
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(addr === "dev" ? location.origin : addr);
    } catch {
      commit("error", "服务器地址格式不正确，请填写类似 https://你的服务器:8443 的地址。");
      return;
    }
    const host = parsed.hostname;
    const validHost = host.startsWith("[")
      ? /^\[[0-9a-fA-F:.]+\]$/.test(host)
      : /^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/.test(host);
    if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || !host || !validHost) {
      commit("error", "服务器地址格式不正确，请填写类似 https://你的服务器:8443 的地址。");
      return;
    }
    if (addr !== "dev" && location.protocol === "https:" && parsed.protocol === "http:") {
      commit("error", "当前页面是 HTTPS，不能连接 http:// 服务器（浏览器会拦截混合内容）。请改用 https:// 地址。");
      return;
    }

    commit("checking", "正在检查服务器连接…");
    try {
      let target = addr === "dev" ? location.origin : addr;
      if (shell) {
        target = await shell.StartProxy(addr, caMode, caPath);
      }
      const url = target.replace(/\/+$/, "") + "/v1/auth/capabilities";
      let res: Response | null = null;
      try {
        res = await fetchWithTimeout(url);
      } catch {
        res = null;
      }
      if (!res) {
        if (shell) {
          commit(
            "error",
            "连接失败：请检查服务器地址/端口、网络，以及证书设置。若使用自签 HTTPS 证书，请在「高级网络设置（自签证书）」选择「自签 CA」并指定根证书文件（或留空使用 %APPDATA%\\imtree\\root_ca.crt）。",
          );
          return;
        }
        let reachable = false;
        try {
          await fetchWithTimeout(url, { mode: "no-cors" }, 4000);
          reachable = true;
        } catch {
          /* no-cors 也失败:网络/地址不可达或证书不受信任 */
        }
        if (reachable) {
          commit(
            "error",
            `服务器可达，但浏览器拒绝了当前站点的跨源访问：请管理员确认后端 allowed_origins 已包含 ${location.origin}（HTTP/WS 同白名单），并检查 HTTPS 证书。`,
          );
        } else {
          commit(
            "error",
            "连接失败：请检查服务器地址/端口是否正确、服务器是否可达；如果服务器使用自签名 HTTPS 证书，浏览器不会信任它，需要在本机手动安装并信任该证书（或改用受信任证书）。",
          );
        }
        return;
      }
      if (shell && res.status === 502) {
        commit(
          "error",
          "连接失败（HTTP 502）：请检查服务器地址/端口；若使用自签 HTTPS 证书，请在「高级网络设置（自签证书）」选择「自签 CA」并指定根证书文件（或留空使用 %APPDATA%\\imtree\\root_ca.crt）。",
        );
        return;
      }
      if (res.status === 404) {
        commit("error", "地址可以访问，但不是 imtree 服务器（/v1/auth/capabilities 返回 404），请检查地址、端口或路径。");
        return;
      }
      if (!res.ok) {
        commit("error", `服务器返回 HTTP ${res.status}，无法确认是 imtree 服务器；请检查地址/端口或服务状态。`);
        return;
      }
      let caps: unknown;
      try {
        caps = await res.json();
      } catch {
        caps = null;
      }
      const obj = caps as { email_code_enabled?: unknown; email_login_enabled?: unknown } | null;
      if (!obj || typeof obj.email_code_enabled !== "boolean") {
        commit("error", "地址可以访问，但返回内容不是 imtree 服务响应；请检查地址、端口或反向代理。");
        return;
      }
      emailCodeEnabled = obj.email_code_enabled;
      emailLoginEnabled =
        typeof obj.email_login_enabled === "boolean" ? obj.email_login_enabled : obj.email_code_enabled;
      if (mode === "login" && loginMethod === "email_code" && emailLoginEnabled === false) {
        loginMethod = "password";
      }
      commit("ok", "连接正常");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (shell && /x509|certificate|证书|根 CA|TLS/i.test(msg)) {
        commit(
          "error",
          "证书校验失败：若服务器使用自签证书，请在「高级网络设置（自签证书）」选择「自签 CA」并指定根证书文件；或改用受信任证书。",
        );
      } else {
        commit("error", `连接检查失败：${msg}`);
      }
    }
  }

  /** 内部错误翻成人话(界面不把技术措辞丢给用户)。 */
  function friendly(msg: string): string {
    if (msg.includes("缺少可用凭证")) return "还没有登录。用用户名、用户 ID、邮箱和口令登录一次,之后会自动续上。";
    if (msg.includes("RefreshReplayedError") || msg.includes("refresh 已提交过"))
      return "登录状态需要重建(网络中断过一次)。再登录一次即可。";
    if (msg.includes("ERR_MAIL_UNAVAILABLE") || /邮件服务未配置|邮件服务暂不可用/.test(msg))
      return "服务器未配置邮件服务、暂不可用,或管理员关闭了邮箱验证码登录;请改用密码登录或联系管理员。";
    if (/邮箱已被占用/.test(msg) || (msg.includes("ERR_CONFLICT") && /email|邮箱/i.test(msg)))
      return "这个邮箱已经被其他账号使用了，换一个。";
    if (/验证码无效|验证码.*过期|验证码错误/.test(msg))
      return "验证码无效或已过期，请核对或重新获取。";
    if (/@/.test(msg) && /用户名|username/i.test(msg))
      return "用户名不能包含 @ 字符，请换一个。";
    if (/32\s*位十六进制|32-hex|hex/i.test(msg) && /用户名|username/i.test(msg))
      return "用户名不能是 32 位十六进制字符(保留给用户 ID)，请换一个。";
    if (msg.includes("ERR_NOT_AUTHENTICATED"))
      return loginMethod === "email_code" && mode === "login"
        ? "邮箱或验证码不对，或验证码已过期。"
        : "账号或口令不对。";
    if (msg.includes("ERR_ACCOUNT_DISABLED")) return "账号已被管理员停用,请联系管理员。";
    if (msg.includes("ERR_CONFLICT")) return "这个用户名已经有人用了,换一个。";
    if (msg.includes("ERR_RATE_LIMITED")) return "试得太频繁了,稍后再试。";
    if (msg.includes("ERR_BAD_REQUEST") && mode === "register")
      return /口令|密码|password|长度|8\s*位|用户名|username|邮箱|email|验证码/i.test(msg)
        ? msg
        : "邀请码无效、过期或已用完。找管理员再要一个。";
    if (msg.toLowerCase().includes("fetch") || msg.includes("ws "))
      return "连不上服务器。确认地址、端口和网络；如果服务器使用自签名 HTTPS 证书，浏览器需要在本机手动安装并信任该证书（或改用受信任证书）。";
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

  async function sendCode(): Promise<void> {
    app.error = null;
    codeHint = null;
    const addr = normalizeServer(server);
    const mail = email.trim().toLowerCase();
    if (!addr) {
      app.error = "请先填写服务器地址。";
      return;
    }
    if (!mail) {
      app.error = "请先填写邮箱地址。";
      return;
    }
    if (mode === "register" && !invite.trim()) {
      app.error = "注册发码需先填写邀请码。";
      return;
    }
    codeBusy = true;
    try {
      server = addr;
      let target = addr;
      if (shell) {
        target = await shell.StartProxy(addr, caMode, caPath);
        localStorage.setItem("imtree.lastServer", JSON.stringify({ backend: addr, caMode, caPath }));
      }
      const res =
        mode === "register"
          ? await app.sendRegisterEmailCode(target, mail, invite.trim())
          : mode === "reset"
            ? await app.sendResetPasswordEmailCode(target, mail)
            : await app.sendLoginEmailCode(target, mail);
      startCooldown(res.cooldown_secs);
      codeHint =
        mode === "login" || mode === "reset"
          ? "若该邮箱已绑定账号，验证码将在 1 分钟内送达。"
          : "验证码已发送，请查收邮箱。";
      emailCodeEnabled = true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("ERR_MAIL_UNAVAILABLE")) {
        emailCodeEnabled = false;
        if (mode === "login") emailLoginEnabled = false;
      }
      app.error = msg;
    } finally {
      codeBusy = false;
    }
  }

  async function submit(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    app.error = null;
    const addr = normalizeServer(server);
    if (!addr) return;
    if (mode === "reset") {
      if (!email.trim() || !emailCode.trim()) {
        app.error = "请填写邮箱和 6 位验证码。";
        return;
      }
      if ([...password].length < 8) {
        app.error = "新口令至少需要 8 位字符。";
        return;
      }
      if (password !== confirmPassword) {
        app.error = "两次输入的新口令不一致。";
        return;
      }
    } else if (mode === "register") {
      if (username.includes("@")) {
        app.error = "用户名不能包含 @ 字符，请换一个。";
        return;
      }
      if (isReservedUserIdName(username)) {
        app.error = "用户名不能是 32 位十六进制字符(保留给用户 ID)，请换一个。";
        return;
      }
      if ([...password].length < 8) {
        app.error = "口令至少需要 8 位字符。";
        return;
      }
      if (!invite.trim() || !username.trim() || !password) return;
      if (email.trim() && !emailCode.trim()) {
        app.error = "填写邮箱后请输入邮箱验证码，或清空邮箱稍后绑定。";
        return;
      }
    } else if (loginMethod === "email_code") {
      if (!email.trim() || !emailCode.trim()) {
        app.error = "请填写邮箱和 6 位验证码。";
        return;
      }
    } else {
      if (!username.trim() || !password) return;
    }
    busy = true;
    try {
      server = addr;
      let target = addr;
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
      if (mode === "reset") {
        await app.resetPasswordByEmailCode(target, email.trim().toLowerCase(), emailCode.trim(), password);
        infoHint = "口令已重设，请使用新口令登录（所有其他设备已下线）。";
        mode = "login";
        loginMethod = "password";
        username = email.trim().toLowerCase();
        password = "";
        confirmPassword = "";
        emailCode = "";
        codeHint = null;
        return;
      }
      if (mode === "register") {
        await app.register(
          target,
          invite.trim(),
          username.trim(),
          password,
          rawServer,
          email.trim() || undefined,
          emailCode.trim() || undefined,
        );
      } else if (loginMethod === "email_code") {
        await app.loginWithEmailCode(target, email.trim().toLowerCase(), emailCode.trim(), rawServer);
      } else {
        await app.login(target, username.trim(), password, rawServer);
      }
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
      <input bind:value={server} oninput={() => { if (serverCheck.state !== "idle") serverCheck = { state: "idle", message: "" }; }} onblur={() => void validateServer()} placeholder={import.meta.env.DEV ? "dev(本机联调)或 https://你的服务器:8443" : "https://你的服务器:8443"} autocomplete="url" required />
    </label>
    {#if serverCheck.state !== "idle"}
      <p class="login__lede" style={serverCheck.state === "ok" ? "color:var(--positive);font-size:12px;margin-top:-4px" : serverCheck.state === "error" ? "color:var(--negative);font-size:12px;margin-top:-4px" : "font-size:12px;margin-top:-4px"}>{serverCheck.message}</p>
    {/if}

    {#if shell}
      <details class="login__adv" open={Boolean(caPath)}>
        <summary class="frow__sub" style="cursor:pointer;margin-bottom:8px">高级网络设置（自签证书）</summary>
        <div class="login__cert">
          <div class="seg seg--full" role="group" aria-label="证书">
            <button
              class="seg__i"
              class:seg__i--on={caMode === "public"}
              type="button"
              aria-pressed={caMode === "public"}
              onclick={() => (caMode = "public")}
            >公网证书</button>
            <button
              class="seg__i"
              class:seg__i--on={caMode === "self"}
              type="button"
              aria-pressed={caMode === "self"}
              onclick={() => (caMode = "self")}
            >自签 CA</button>
          </div>
          {#if caMode === "self"}
            <button
              class="btn btn--quiet btn--sm"
              type="button"
              onclick={async () => { const p = await shell?.PickCAFile?.(); if (p) caPath = p; }}
            >
              选择 root_ca.crt
            </button>
            {#if caPath}
              <p class="login__lede" style="font-size:12px;margin:0">已选择：{caPath}</p>
            {:else if isAndroid}
              <p class="login__lede" style="font-size:12px;margin:0">留空则使用安装包内置的 root_ca.crt</p>
            {:else}
              <p class="login__lede" style="font-size:12px;margin:0">留空则使用 %APPDATA%\imtree\root_ca.crt</p>
            {/if}
          {/if}
        </div>
      </details>
    {/if}

    {#if mode === "login"}
      <div class="seg seg--full" role="tablist" aria-label="登录方式" style="margin-bottom:14px">
        <button
          class="seg__i"
          class:seg__i--on={loginMethod === "password"}
          type="button"
          role="tab"
          aria-selected={loginMethod === "password"}
          onclick={() => { stopQrPolling(); loginMethod = "password"; app.error = null; codeHint = null; }}
        >密码登录</button>
        {#if emailLoginEnabled !== false}
          <button
            class="seg__i"
            class:seg__i--on={loginMethod === "email_code"}
            type="button"
            role="tab"
            aria-selected={loginMethod === "email_code"}
            onclick={() => { stopQrPolling(); loginMethod = "email_code"; app.error = null; codeHint = null; void probeEmailCapability(); }}
          >邮箱验证码</button>
        {/if}
        <button
          class="seg__i"
          class:seg__i--on={loginMethod === "qr"}
          type="button"
          role="tab"
          aria-selected={loginMethod === "qr"}
          onclick={() => { loginMethod = "qr"; app.error = null; codeHint = null; void startQrFlow(); }}
        >扫码登录</button>
      </div>
    {/if}

    {#if mode === "reset"}
      <label class="field">
        <span>绑定邮箱</span>
        <input type="email" bind:value={email} placeholder="name@example.com" autocomplete="email" required />
      </label>
      <label class="field">
        <span>邮箱验证码</span>
        <div class="input-group">
          <input class="input" bind:value={emailCode} placeholder="6 位验证码" inputmode="numeric" autocomplete="one-time-code" maxlength={6} required />
          <button class="btn btn--quiet btn--sm" type="button" disabled={codeBusy || codeCooldown > 0 || emailCodeEnabled === false} onclick={() => void sendCode()}>
            {codeCooldown > 0 ? `${codeCooldown}s 后重发` : codeBusy ? "发送中…" : "获取验证码"}
          </button>
        </div>
      </label>
      <label class="field">
        <span>新口令（至少 8 位）</span>
        <input type="password" bind:value={password} autocomplete="new-password" minlength={8} required />
      </label>
      <label class="field">
        <span>确认新口令</span>
        <input type="password" bind:value={confirmPassword} autocomplete="new-password" minlength={8} required />
      </label>
      {#if codeHint}
        <p class="login__lede" style="font-size:12px">{codeHint}</p>
      {/if}
    {:else if mode === "register"}
      <label class="field">
        <span>邀请码</span>
        <input bind:value={invite} placeholder="管理员给你的那串" autocomplete="one-time-code" required />
      </label>
      <label class="field">
        <span>用户名（不含 @）</span>
        <input bind:value={username} autocomplete="username" required />
      </label>
      <label class="field">
        <span>口令</span>
        <div class="input-wrap">
          <input type={showPwd ? "text" : "password"} bind:value={password} autocomplete="new-password" minlength={8} required />
          <button
            type="button"
            class="input-eye"
            aria-label={showPwd ? "隐藏口令" : "显示口令"}
            onclick={() => (showPwd = !showPwd)}
          >
            {#if showPwd}
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M3 3l18 18" />
                <path d="M10.6 6.2A10.7 10.7 0 0 1 12 6c6.5 0 10 6 10 6a17.6 17.6 0 0 1-3.2 4.1" />
                <path d="M6.6 6.7A17.5 17.5 0 0 0 2 12s3.5 6 10 6a10.4 10.4 0 0 0 4.1-.8" />
                <path d="M9.9 9.9a3 3 0 0 0 4.2 4.2" />
              </svg>
            {:else}
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6Z" />
                <circle cx="12" cy="12" r="3" />
              </svg>
            {/if}
          </button>
        </div>
      </label>
      <label class="field">
        <span>邮箱（选填）</span>
        <input type="email" bind:value={email} placeholder="可用于验证码登录与找回" autocomplete="email" onfocus={() => void probeEmailCapability()} />
      </label>
      {#if email.trim() !== ""}
        <label class="field">
          <span>邮箱验证码</span>
          <div class="input-group">
            <input class="input" bind:value={emailCode} placeholder="6 位邮箱验证码" inputmode="numeric" autocomplete="one-time-code" maxlength={6} />
            <button class="btn btn--quiet btn--sm" type="button" disabled={codeBusy || codeCooldown > 0 || emailCodeEnabled === false} onclick={() => void sendCode()}>
              {codeCooldown > 0 ? `${codeCooldown}s 后重发` : codeBusy ? "发送中…" : "获取验证码"}
            </button>
          </div>
        </label>
        {#if emailCodeEnabled === false}
          <p class="login__lede" style="font-size:12px">服务器未配置邮件服务，暂不支持邮箱验证码；请清空邮箱先完成注册。</p>
        {:else if codeHint}
          <p class="login__lede" style="font-size:12px">{codeHint}</p>
        {/if}
      {/if}
    {:else if loginMethod === "qr"}
      <div class="qr-box">
        {#if qrStatus === "loading"}
          <p class="frow__sub">正在生成二维码…</p>
        {:else if qrSvg && qrStatus === "pending"}
          {@html qrSvg}
          <p class="frow__sub">请用已登录的手机 imtree「扫一扫」确认（剩余 {qrRemaining}s）</p>
        {:else if qrStatus === "approved"}
          <p class="frow__sub">手机已确认，正在核销登录请求…</p>
        {:else if qrStatus === "confirm" && qrPending}
          <p class="frow__sub" style="margin-bottom:6px">请核对将要登录的账号</p>
          <p class="frow__name mono" style="font-size:15px;word-break:break-all;margin-bottom:8px">{qrPending.user_id}</p>
          <p class="frow__sub" style="margin-bottom:10px">确认后将在这台设备创建独立临时会话，到期自动失效；不是你本人请取消。</p>
          <div style="display:flex;gap:8px;justify-content:center">
            <button class="btn btn--sm btn--quiet" type="button" disabled={qrConfirming} onclick={cancelQrLogin}>取消</button>
            <button class="btn btn--sm" type="button" disabled={qrConfirming} onclick={() => void confirmQrLogin()}>
              {qrConfirming ? "正在登录…" : "确认登录"}
            </button>
          </div>
        {:else if qrStatus === "idle"}
          <p class="frow__sub">已取消扫码登录</p>
          <button class="btn btn--sm" type="button" onclick={() => void startQrFlow()}>重新生成二维码</button>
        {:else if qrStatus === "rejected"}
          <p class="frow__name" style="color:var(--negative)">手机端已拒绝登录</p>
          <button class="btn btn--sm" type="button" onclick={() => void startQrFlow()}>刷新二维码</button>
        {:else}
          <p class="frow__sub">二维码已过期</p>
          <button class="btn btn--sm" type="button" onclick={() => void startQrFlow()}>刷新二维码</button>
        {/if}
      </div>
    {:else if loginMethod === "email_code" && emailLoginEnabled !== false}
      <label class="field">
        <span>邮箱</span>
        <input type="email" bind:value={email} placeholder="name@example.com" autocomplete="email" required />
      </label>
      <label class="field">
        <span>邮箱验证码</span>
        <div class="input-group">
          <input class="input" bind:value={emailCode} placeholder="6 位验证码" inputmode="numeric" autocomplete="one-time-code" maxlength={6} required />
          <button class="btn btn--quiet btn--sm" type="button" disabled={codeBusy || codeCooldown > 0 || emailCodeEnabled === false} onclick={() => void sendCode()}>
            {codeCooldown > 0 ? `${codeCooldown}s 后重发` : codeBusy ? "发送中…" : "获取验证码"}
          </button>
        </div>
      </label>
      {#if emailCodeEnabled === false}
        <p class="login__lede" style="font-size:12px">服务器未配置邮件服务，暂不支持邮箱验证码。</p>
      {:else}
        <p class="login__lede" style="font-size:12px">{codeHint ?? "若该邮箱已绑定账号，验证码将在 1 分钟内送达。"}</p>
      {/if}
    {:else}
      <label class="field">
        <span>用户名 / 用户 ID / 邮箱</span>
        <input bind:value={username} autocomplete="username" required />
      </label>
      <label class="field">
        <span>口令</span>
        <div class="input-wrap">
          <input type={showPwd ? "text" : "password"} bind:value={password} autocomplete="current-password" required />
          <button
            type="button"
            class="input-eye"
            aria-label={showPwd ? "隐藏口令" : "显示口令"}
            onclick={() => (showPwd = !showPwd)}
          >
            {#if showPwd}
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M3 3l18 18" />
                <path d="M10.6 6.2A10.7 10.7 0 0 1 12 6c6.5 0 10 6 10 6a17.6 17.6 0 0 1-3.2 4.1" />
                <path d="M6.6 6.7A17.5 17.5 0 0 0 2 12s3.5 6 10 6a10.4 10.4 0 0 0 4.1-.8" />
                <path d="M9.9 9.9a3 3 0 0 0 4.2 4.2" />
              </svg>
            {:else}
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6Z" />
                <circle cx="12" cy="12" r="3" />
              </svg>
            {/if}
          </button>
        </div>
      </label>
    {/if}

    {#if !(mode === "login" && loginMethod === "qr")}
      <div class="login__row">
        <button class="btn btn--full" type="submit" disabled={busy}>
          {busy
            ? mode === "register" ? "注册中…" : mode === "reset" ? "重置中…" : "登录中…"
            : mode === "register" ? "注册并登录" : mode === "reset" ? "重设口令" : "登录"}
        </button>
      </div>
    {/if}

    <div class="login__foot">
      <button class="btn btn--text" type="button" onclick={() => { mode = mode === "login" ? "register" : "login"; app.error = null; codeHint = null; infoHint = null; }}>
        {mode === "login" ? "有邀请码，先注册" : "已有账号，去登录"}
      </button>
      {#if mode === "login" && loginMethod === "password" && emailCodeEnabled !== false}
        <button class="btn btn--text" type="button" onclick={() => { mode = "reset"; app.error = null; codeHint = null; infoHint = null; password = ""; confirmPassword = ""; }}>
          忘记口令？
        </button>
      {/if}
      {#if demoOn}
        <button class="btn btn--text" type="button" onclick={() => app.enterDemo()}>查看离线演示</button>
      {/if}
    </div>

    {#if infoHint}
      <p class="login__lede" style="color:var(--positive);font-size:13px">{infoHint}</p>
    {/if}
    {#if app.error}
      <p class="login__err">{friendly(app.error)}</p>
    {/if}
  </form>
</div>
