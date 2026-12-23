<script>
  /* What is needed less often, kept shut under one line. */
  import Icon from "./Icon.svelte";
  import { useScreen } from "./screen.svelte.js";

  /** @type {{ id: string, name: string, children: import("svelte").Snippet }} */
  let { id, name, children } = $props();
  const s = useScreen();
  const open = $derived(Boolean(s.folds[id]));
</script>

<button class="ad-fold" type="button" aria-expanded={open} aria-controls={open ? `ad-fold-${id}` : undefined} onclick={() => { s.folds[id] = !open; }}>
  <Icon name="chevron" />{name}
</button>
{#if open}<div class="ad-folded" id={`ad-fold-${id}`}>{@render children()}</div>{/if}
