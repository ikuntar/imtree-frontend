<script lang="ts">
  /**
   * Dialog:唯一的浮层容器(菜单/对话框才允许阴影;底色压暗但不做毛玻璃)。
   * 用原生 <dialog> 拿到焦点陷阱与 Esc 关闭,不引第三方库。
   */
  import { onMount } from "svelte";

  let { title, onclose, children }: { title: string; onclose: () => void; children?: import("svelte").Snippet } =
    $props();

  let el: HTMLDialogElement | undefined = $state();

  onMount(() => {
    el?.showModal();
  });

  function close(): void {
    el?.close();
    onclose();
  }
</script>

<dialog class="dlg" bind:this={el} onclose={() => onclose()} oncancel={(e) => { e.preventDefault(); close(); }}>
  <header class="dlg__head">
    <h2>{title}</h2>
    <button class="dlg__x" type="button" aria-label="关闭" onclick={close}>×</button>
  </header>
  <div class="dlg__body">
    {@render children?.()}
  </div>
</dialog>

<style>
  .dlg {
    width: min(420px, calc(100vw - 32px));
    max-height: min(560px, calc(100vh - 64px));
    padding: 0;
    border: 1px solid var(--border);
    border-radius: var(--radius-card);
    background: var(--surface);
    color: var(--text);
    box-shadow: 0 12px 32px rgb(0 0 0 / 12%);
  }

  .dlg::backdrop {
    background: rgb(10 10 10 / 28%);
  }

  .dlg__head {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 12px 14px 10px 16px;
    border-bottom: 1px solid var(--rule);
  }

  .dlg__head h2 {
    margin: 0;
    font-size: var(--fs-section);
    font-weight: 500;
    letter-spacing: -0.01em;
  }

  .dlg__x {
    margin-left: auto;
    width: 28px;
    height: 28px;
    border: 0;
    border-radius: var(--radius-control);
    background: transparent;
    color: var(--muted);
    font-size: 18px;
    line-height: 1;
  }

  .dlg__x:hover {
    background: var(--raised);
    color: var(--text);
  }

  .dlg__body {
    padding: 14px 16px 16px;
    overflow-y: auto;
  }
</style>
