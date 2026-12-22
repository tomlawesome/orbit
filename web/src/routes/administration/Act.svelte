<script>
  /* One thing an administrator can do, with what it does under its name. */
  import Icon from "./Icon.svelte";
  import { useScreen } from "./screen.svelte.js";

  /** @type {{ id: string, name: string, what: string, risk?: boolean, plain?: boolean, onclick: () => unknown }} */
  let { id, name, what, risk = false, plain = false, onclick } = $props();
  const s = useScreen();
</script>

<button class="ad-act" class:ad-risk={risk} id={`ad-act-${id}`} type="button" aria-busy={s.busy(id)} {onclick}>
  <span class="ad-t"><b>{name}</b><span>{what}</span></span>{#if !risk && !plain}<Icon name="chevron" />{/if}
</button>
