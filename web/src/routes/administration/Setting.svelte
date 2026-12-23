<script>
  /* One setting: its name, its value, one way to change it, and its form. */
  import { useScreen } from "./screen.svelte.js";

  /** @type {{ id: string, name: string, what: string, value: string, words?: string, label: string, draft: () => Record<string, any>, children: import("svelte").Snippet }} */
  let { id, name, what, value, words = "change…", label, draft, children } = $props();
  const s = useScreen();
</script>

<div class="ad-set">
  <span class="ad-t"><b>{name}</b><span>{what}</span></span><span class="ad-v">{value}</span>
  <button class="ad-btn" id={`ad-act-${id}`} type="button" aria-label={label} aria-expanded={s.form === id} onclick={() => s.open(id, draft(), id)}>{words}</button>
</div>
{#if s.form === id}{@render children()}{/if}
