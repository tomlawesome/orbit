<script>
  /*
   * A part of the page Orbit could not read, in that part's place. Something
   * else that is missing for want of a read gives its own `title` and `why`.
   */
  import { missingWords } from "./problems.js";
  import { useScreen } from "./screen.svelte.js";

  /** @type {{ name?: string, what?: string, title?: string, why?: string }} */
  let { name = "", what = "", title = `${name} can’t be shown`, why = `Orbit couldn’t read ${what}.` } = $props();
  const s = useScreen();
</script>

<div class="ad-needrow" data-severity="warn" role="alert">
  <span class="ad-dot ad-warn"></span><span class="ad-t"><b>{title}</b><span>{missingWords(why, s.again)}</span></span>
  <button class="ad-btn ad-main" type="button" aria-busy={s.retrying} onclick={s.retry}>try again</button>
</div>
