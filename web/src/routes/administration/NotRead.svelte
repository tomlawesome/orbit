<script>
  /* A part of the page Orbit could not read, in that part's place. */
  import { notReadWords } from "./problems.js";
  import { useScreen } from "./screen.svelte.js";

  /** @type {{ name: string, what: string }} */
  let { name, what } = $props();
  const s = useScreen();
</script>

<div class="ad-needrow" data-severity="warn">
  <span class="ad-dot ad-warn"></span><span class="ad-t"><b>{name} can’t be shown</b><span>{notReadWords(what, s.again)}</span></span>
  <button class="ad-btn ad-main" type="button" aria-busy={s.retrying} onclick={s.retry}>try again</button>
</div>
