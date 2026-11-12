<script lang="ts">
  import { app } from "./state.svelte.ts";
  import Mark from "./Mark.svelte";

  const fromQuery = new URLSearchParams(location.search).get("server");
  // 壳里没有 ?server=:默认留空让用户填(本地联调一般是 https://127.0.0.1:8443)
  let server = $state(
    app.shellMode ? (fromQuery ?? "") : !fromQuery || fromQuery === "dev" ? "dev" : fromQuery,
  );
  let mode = $state<"login" | "register">("login");
  let username = $state("");
  let password = $state("");
  let invite = $state("");
  let busy = $state(false);

  /** 内部错误翻成人话(界面不把技术措辞丢给用户)。 */
  function friendly(msg: string): string {
    if (msg.includes("缺少可用凭证")) return "还没有登录。用用户名和口令登录一次,之后会自动续上。";
    if (msg.includes("RefreshReplayedError") || msg.includes("refresh 已提交过"))
      return "登录状态需要重建(网络中断过一次)。再登录一次即可。";
    if (msg.includes("ERR_NOT_AUTHENTICATED")) return "用户名或口令不对。";
    if (msg.includes("ERR_CONFLICT")) return "这个用户名已经有人用了,换一个。";
    if (msg.includes("ERR_RATE_LIMITED")) return "试得太频繁了,等一分钟再试。";
    if (msg.includes("ERR_BAD_REQUEST") && mode === "register")
      return "邀请码无效、过期或已用完。找管理员再要一个。";
    if (msg.toLowerCase().includes("fetch") || msg.includes("ws "))
      return "连不上服务器。确认地址、端口,以及服务器是否在运行。";
    return msg;
  }

  async function submit(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    if (!server || !username || !password) return;
    if (mode === "register" && !invite) return;
    busy = true;
    try {
      if (mode === "register") await app.register(server.replace(/\/+$/, ""), invite, username, password);
      else await app.login(server.replace(/\/+$/, ""), username, password);
    } catch {
      /* 错误已写进 app.error */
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
      <input bind:value={server} placeholder="dev(本机联调)或 https://你的服务器:8443" autocomplete="url" required />
    </label>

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
      <input type="password" bind:value={password} autocomplete={mode === "register" ? "new-password" : "current-password"} required />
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
      <button class="btn btn--text" type="button" onclick={() => { location.href = "?"; }}>先用离线演示</button>
    </div>

    {#if app.error}
      <p class="login__err">{friendly(app.error)}</p>
    {/if}
  </form>
</div>
