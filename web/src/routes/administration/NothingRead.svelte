<script>
  /* The whole page, when none of it could be read or this account may not see it. */
  import { useScreen } from "./screen.svelte.js";

  const s = useScreen();
</script>

<h1 id="ad-title" tabindex="-1">Administration</h1>
<div class="ad-solo ad-alone">
  <section class="ad-card ad-panel" aria-label="Administration can’t be shown">
    <div class="ad-needrow" data-severity="warn">
      {#if s.refused}
        <span class="ad-dot ad-warn"></span><span class="ad-t"><b>Administration can’t be shown</b><span>This account no longer has administrator access.</span></span>
      {:else}
        <span class="ad-dot ad-warn"></span><span class="ad-t"><b>Administration can’t be shown</b><span>Orbit couldn’t read any of it.{s.again ? " Tried again, still no answer." : ""} Nothing has changed.</span></span>
        <button class="ad-btn ad-main" type="button" aria-busy={s.retrying} onclick={s.retry}>try again</button>
      {/if}
    </div>
  </section>
</div>
