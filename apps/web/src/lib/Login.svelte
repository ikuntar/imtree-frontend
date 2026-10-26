<script lang="ts">
  import { app } from "./state.svelte.ts";
  import Mark from "./Mark.svelte";

  let server = $state(new URLSearchParams(location.search).get("server") ?? "");
  let username = $state("");
  let password = $state("");
  let busy = $state(false);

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
      <input bind:value={server} placeholder="https://你的服务器:8443" autocomplete="url" required />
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
      <p class="login__err">{app.error}</p>
    {/if}
  </form>
</div>
