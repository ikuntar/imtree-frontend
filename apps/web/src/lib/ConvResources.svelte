<script lang="ts">
  /**
   * ConvResources.svelte:会话资源抽屉(DESIGN §13)。
   *
   * 数据来自 `GET /v1/convs/{id}/resources`(服务端求并集:绑定到本会话的服务/目录 + `conv:` 授权)。
   * 生命周期不跟随会话:这里只是"本会话能用到的东西"的视图,删群不影响资源与授权本身。
   *
   * 网页只做控制面:真正的转发/挂载在桌面壳或手机端(引擎),这里如实说明,不假装能连。
   */
  import { app } from "./state.svelte.ts";

  let { open, onclose }: { open: boolean; onclose: () => void } = $props();

  const res = $derived(app.convRes);
  const total = $derived(res.services.length + res.shares.length);

  $effect(() => {
    if (open && app.activeId && app.convRes.convId !== app.activeId) {
      void app.loadConvResources(app.activeId);
    }
  });

  function viaLabel(via: string): string {
    if (!via) return "";
    if (via === "bind") return "绑定在本会话";
    if (via.startsWith("conv:")) return "本会话";
    if (via.startsWith("grant:")) return "授权";
    return via;
  }

  function goServices(): void {
    app.screen = "services";
    onclose();
  }
</script>

{#if open && app.active}
  <aside class="cfiles" aria-label="会话资源">
    <div class="cfiles__head">
      <strong>资源 · {total}</strong>
      <button class="dlg__x" type="button" aria-label="关闭" onclick={onclose}>×</button>
    </div>

    {#if res.loading && total === 0}
      <p class="acct__hint" style="padding:0 12px">正在取本会话的资源…</p>
    {:else if total === 0}
      <p class="acct__hint" style="padding:0 12px">
        本会话还没有挂服务或目录。属主可以在「服务」页把服务分享给这个群,或在「我的 → 共享目录」里挂载。
      </p>
    {:else}
      {#if res.services.length > 0}
        <div class="cfiles__group">服务 · {res.services.length}</div>
        <ul class="cfiles__list" style="flex:0 0 auto">
          {#each res.services as s (s.id)}
            <li class="cfiles__row">
              <span class="cfiles__ic cfiles__ic--ph">S</span>
              <div class="cfiles__meta">
                <span class="cfiles__name" title={s.id}>{s.name}</span>
                <span class="frow__sub">
                  {s.proto} · {s.nodeId}
                  {#if viaLabel(s.via)}· {viaLabel(s.via)}{/if}
                  {#if s.hint === "lan"}· 局域网{/if}
                </span>
              </div>
              <button class="link" type="button" onclick={goServices}>服务页</button>
            </li>
          {/each}
        </ul>
      {/if}

      {#if res.shares.length > 0}
        <div class="cfiles__group">目录 · {res.shares.length}</div>
        <ul class="cfiles__list" style="flex:0 0 auto">
          {#each res.shares as d (d.id)}
            <li class="cfiles__row" class:frow--dim={!d.online}>
              <span class="cfiles__ic cfiles__ic--ph">目</span>
              <div class="cfiles__meta">
                <span class="cfiles__name" title={d.id}>{d.name}</span>
                <span class="frow__sub">
                  {d.path || d.node}
                  {#if d.reason === "bind_conv"}· 挂在本会话{:else if d.reason === "grant"}· 授权可见{:else if d.reason === "owner"}· 我的目录{:else if d.reason === "public"}· 公共目录{/if}
                  {#if !d.online}· 节点离线{/if}
                </span>
              </div>
              {#if d.reason === "bind_conv"}
                <button class="link" type="button" onclick={() => app.unbindShare(d.id)}>解绑</button>
              {:else}
                <button class="link" type="button" onclick={() => app.bindShareToConv(d.id, app.activeId!)}>挂到会话</button>
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
    {/if}

    <p class="acct__hint" style="padding:8px 12px">
      网页只做控制面:转发与挂盘符在桌面端/手机端执行;这里的资源与会话解耦,删群不会删掉它们。
    </p>
  </aside>
{/if}
