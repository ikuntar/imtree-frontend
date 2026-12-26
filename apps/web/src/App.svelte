<script lang="ts">
  import { onMount } from "svelte";
  import { app } from "./lib/state.svelte.ts";
  import Rail from "./lib/Rail.svelte";
  import ChatList from "./lib/ChatList.svelte";
  import Conversation from "./lib/Conversation.svelte";
  import FilesPane from "./lib/FilesPane.svelte";
  import ServicesPane from "./lib/ServicesPane.svelte";
  import AccountPane from "./lib/AccountPane.svelte";
  import AdminPane from "./lib/AdminPane.svelte";
  import PairCodeDialog from "./lib/PairCodeDialog.svelte";
  import GrantDialog from "./lib/GrantDialog.svelte";
  import TempShareDialog from "./lib/TempShareDialog.svelte";
  import ShareDialog from "./lib/ShareDialog.svelte";
  import QrScannerDialog from "./lib/QrScannerDialog.svelte";
  import QrApproveDialog from "./lib/QrApproveDialog.svelte";
  import TabBar from "./lib/TabBar.svelte";
  import Login from "./lib/Login.svelte";
  import NewChat from "./lib/NewChat.svelte";
  import GroupManage from "./lib/GroupManage.svelte";
  import ForwardOnly from "./lib/ForwardOnly.svelte";

  const forwardMode = new URLSearchParams(location.search).get("forward") === "1";

  onMount(() => {
    if (!forwardMode) void app.boot();
  });

  const view = $derived(app.activeId ? "chat" : "list");

  const connectionLabel = $derived(
    app.demo
      ? "离线演示"
      : app.connectionShown === "online"
        ? "在线"
        : app.connectionShown === "connecting"
          ? "连接中"
          : app.connectionShown === "relogin"
            ? "需要重新登录"
            : "离线 · 自动重连",
  );
</script>

{#if forwardMode}
  <ForwardOnly />
{:else if app.leaderBlocked}
  <div class="login">
    <div class="login__card">
      <div class="login__brand">已在另一个标签页打开</div>
      <p class="login__lede">
        同一个账号在两处同时连接会互相顶号(服务端按设备判定),消息也会重复补拉。
        建议关掉另一个标签页;确实要在这里用,可以接管。
      </p>
      <div class="login__row">
        <button class="btn" type="button" onclick={() => app.forceTakeOver()}>在这里接管</button>
        <button class="btn btn--text" type="button" onclick={() => location.reload()}>重新检查</button>
      </div>
      {#if app.error}
        <p class="login__err">{app.error}</p>
      {/if}
    </div>
  </div>
{:else if app.needLogin}
  <Login />
{:else}
  {#if app.screen === "chats"}
    <div class="shell" data-view={view}>
      <Rail />
      <ChatList />
      <section class="chat" aria-label="会话">
        <Conversation />
      </section>
    </div>
  {:else}
    <div class="shell" data-view="section">
      <Rail />
      <section class="chat" aria-label={app.screen}>
        <header class="chat__head">
          <h1 class="chat__name">
            {app.screen === "files" ? "文件" : app.screen === "services" ? "服务" : app.screen === "admin" ? "管理台" : "我的"}
          </h1>
          <div class="chat__right">
            <span
              class="status"
              class:status--offline={app.connectionShown === "offline" || app.connectionShown === "connecting"}
              class:status--error={app.connectionShown === "relogin"}
            >
              <span class="status__dot"></span>
              {connectionLabel}
            </span>
          </div>
        </header>
        {#if app.connection === "relogin"}
          <div class="notice notice--warn">
            登录已失效,消息暂存本地不会丢。
            <button class="btn btn--text" type="button" onclick={() => location.reload()}>去登录</button>
          </div>
        {/if}
        {#if app.error}
          <div class="notice notice--error">
            {app.error}
            <button class="btn btn--text" type="button" onclick={() => (app.error = null)}>知道了</button>
          </div>
        {/if}
        {#if app.notice}
          <div class="notice notice--info">
            {app.notice}
            <button class="btn btn--text" type="button" onclick={() => (app.notice = "")}>知道了</button>
          </div>
        {/if}
        {#if app.download}
          <div class="progress progress--inline" role="status">
            <div class="progress__row">
              <span class="progress__name">{app.download.name}</span>
              <span class="progress__pct">
                {Math.min(100, Math.round((app.download.done / Math.max(1, app.download.total)) * 100))}%
              </span>
            </div>
            <div class="progress__bar">
              <i style={`width:${Math.min(100, Math.round((app.download.done / Math.max(1, app.download.total)) * 100))}%`}></i>
            </div>
          </div>
        {/if}
        {#if app.screen === "admin"}
          <div class="chat__pane">
            <AdminPane />
          </div>
        {:else if app.screen === "files"}
          <div class="chat__pane">
            <FilesPane />
          </div>
        {:else if app.screen === "services"}
          <div class="chat__pane">
            <ServicesPane />
          </div>
        {:else}
          <div class="chat__pane">
            <AccountPane />
          </div>
        {/if}
      </section>
    </div>
  {/if}
  <TabBar />
  {#if app.dialog === "new"}
    <NewChat />
  {:else if app.dialog === "group"}
    <GroupManage />
  {:else if app.dialog === "pair"}
    <PairCodeDialog />
  {:else if app.dialog === "grant"}
    <GrantDialog />
  {:else if app.dialog === "temp"}
    <TempShareDialog />
  {:else if app.dialog === "share"}
    <ShareDialog />
  {:else if app.dialog === "qr-scan"}
    <QrScannerDialog />
  {:else if app.dialog === "qr-approve"}
    <QrApproveDialog />
  {/if}
{/if}
