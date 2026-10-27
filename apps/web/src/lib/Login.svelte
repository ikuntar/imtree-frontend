<script lang="ts">
  import { app } from "./state.svelte.ts";
  import Mark from "./Mark.svelte";

  const fromQuery = new URLSearchParams(location.search).get("server");
  let server = $state(!fromQuery || fromQuery === "dev" ? "dev" : fromQuery);
  let username = $state("");
  let password = $state("");
  let busy = $state(false);

  /** 内部错误翻成人话(界面不把技术措辞丢给用户)。 */
  function friendly(msg: string): string {
    if (msg.includes("缺少可用凭证")) return "还没有登录。用用户名和口令登录一次,之后会自动续上。";
    if (msg.includes("ERR_NOT_AUTHENTICATED")) return "用户名或口令不对。";
    if (msg.includes("ERR_RATE_LIMITED")) return "试得太频繁了,等一分钟再试。";
    if (msg.toLowerCase().includes("fetch") || msg.includes("ws ")) return "连不上服务器。确认地址、端口,以及服务器是否在运行。";
    return msg;
  }

  async function submit(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    if (!server || !username || !password) return;
    busy = true;
    try {
      await app.login(server.replace(/\/+$/, ""), username, password);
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
      消息、文件、服务都在你自己的服务器上。第一次用请先用邀请码注册,注册后在这里登录。
    </p>

    <label class="field">
      <span>服务器地址</span>
      <input bind:value={server} placeholder="dev(本机联调)或 https://你的服务器:8443" autocomplete="url" required />
    </label>
    <label class="field">
      <span>用户名</span>
      <input bind:value={username} autocomplete="username" required />
    </label>
    <label class="field">
      <span>口令</span>
      <input type="password" bind:value={password} autocomplete="current-password" required />
    </label>

    <div class="login__row">
      <button class="btn" type="submit" disabled={busy}>{busy ? "登录中…" : "登录"}</button>
      <button
        class="btn btn--text"
        type="button"
        onclick={() => {
          location.href = "?";
        }}>先用离线演示</button
      >
    </div>

    {#if app.error}
      <p class="login__err">{friendly(app.error)}</p>
    {/if}
  </form>
</div>
