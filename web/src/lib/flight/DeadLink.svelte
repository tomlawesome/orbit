<script>
  import { resolve } from "$app/paths";

  /**
   * A SETUP LINK THAT NO LONGER WORKS (#2172, ADR-0055 §11). One card for every
   * reason: it never says whether the link was used, expired or never existed.
   * Its heading is the page's `h1`, because the card is all the page is for.
   *
   * @type {{ canReset?: boolean }}
   */
  let {
    /* whether the reader can have a new link mailed; if not, somebody has to send one */
    canReset = false,
  } = $props();
</script>

<div id="formlayer">
  <section class="card waiting" aria-labelledby="cardask">
    <h1 class="waiting-head ask" id="cardask" tabindex="-1">This link doesn’t work any more</h1>
    {#if canReset}
      <p class="note tight"><a class="quietline" href={resolve("/login?password=forgot")}>send me a new one</a></p>
    {:else}
      <p class="note" role="status">Ask your administrator for a new one.</p>
    {/if}
    <p class="note tight"><a class="quietline" href={resolve("/login")}>sign in</a></p>
  </section>
</div>
