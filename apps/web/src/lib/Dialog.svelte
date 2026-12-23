<script lang="ts">
  /**
   * Dialog: 唯一的浮层容器(菜单/对话框才允许阴影;底色压暗但不做毛玻璃)。
   * 用原生 <dialog> 拿到焦点陷阱与 Esc 关闭;样式统一来自全局 app.css(.dlg*)。
   */
  import { onMount } from "svelte";

  let {
    title,
    onclose,
    dismissOnBackdrop = true,
    children,
  }: {
    title: string;
    onclose: () => void;
    dismissOnBackdrop?: boolean;
    children?: import("svelte").Snippet;
  } = $props();

  let el: HTMLDialogElement | undefined = $state();
  let closed = false;

  onMount(() => {
    el?.showModal();
  });

  function close(): void {
    el?.close();
  }

  function handleClose(): void {
    if (closed) return;
    closed = true;
    onclose();
  }
</script>

<dialog
  class="dlg"
  bind:this={el}
  onclose={handleClose}
  oncancel={(e) => {
    e.preventDefault();
    close();
  }}
  onclick={(e) => {
    if (dismissOnBackdrop && e.target === el) close();
  }}
>
  <header class="dlg__head">
    <h2>{title}</h2>
    <button class="dlg__x" type="button" aria-label="关闭" onclick={close}>×</button>
  </header>
  <div class="dlg__body">
    {@render children?.()}
  </div>
</dialog>
