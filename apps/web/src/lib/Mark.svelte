<script lang="ts">
  /** 品牌标记:同心年轮(imtree = 树的年轮;自建、可数、可查)。纯 ink 描边,无底色。 */
  let { size = 22 }: { size?: number } = $props();
</script>

<svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
  <circle cx="12" cy="12" r="9.25" stroke="currentColor" stroke-width="1.4" />
  <circle cx="12" cy="12" r="5.75" stroke="currentColor" stroke-width="1.4" />
  <circle cx="12" cy="12" r="2.25" fill="currentColor" />
</svg>
