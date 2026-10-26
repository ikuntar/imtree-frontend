<script lang="ts">
  import { onMount } from "svelte";
  import { app } from "./lib/state.svelte.ts";
  import Rail from "./lib/Rail.svelte";
  import ChatList from "./lib/ChatList.svelte";
  import Conversation from "./lib/Conversation.svelte";
  import TabBar from "./lib/TabBar.svelte";
  import Login from "./lib/Login.svelte";

  onMount(() => {
    void app.boot();
  });

  const view = $derived(app.activeId ? "chat" : "list");
</script>

{#if app.needLogin}
  <Login />
{:else if app.screen === "chats"}
  <div class="shell" data-view={view}>
    <Rail />
    <ChatList />
    <section class="chat" aria-label="会话">
      <Conversation />
    </section>
  </div>
  <TabBar />
{:else}
  <div class="shell" data-view="section">
    <Rail />
    <section class="chat" aria-label={app.screen}>
      <header class="chat__head">
        <h1 class="chat__name">{app.screen === "files" ? "文件" : app.screen === "services" ? "服务" : "我的"}</h1>
      </header>
      <div class="msgs">
        <div class="empty">
          <h2>{app.screen === "files" ? "文件在 M3 接入" : app.screen === "services" ? "服务在 M4 接入" : "账号与设备在 M4 接入"}</h2>
          <p>
            {app.screen === "files"
              ? "云盘会在这里:上传、断点续传、下载与缩略图。"
              : app.screen === "services"
                ? "服务清单、配对口令、授权与共享目录会在这里。"
                : "设备列表、吊销、改密与登出会在这里。"}
          </p>
        </div>
      </div>
    </section>
  </div>
  <TabBar />
{/if}
