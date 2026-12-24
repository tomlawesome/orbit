<script>
  /*
   * What needs the administrator, in one place at the top of the page: each
   * row says what is wrong, what it means, and has the one thing to press.
   * A row about something the open section says itself is left to that section.
   */
  import { tick } from "svelte";
  import { shownNeeds, worstOf } from "./problems.js";
  import { useScreen } from "./screen.svelte.js";

  /** @type {{ section: import("./problems.js").Section | null }} */
  let { section } = $props();
  const s = useScreen();
  const rows = $derived(shownNeeds(s.needs, section));
  let repairing = $state(false);

  const hide = async () => {
    await s.hideBundle();
    await tick();
    s.keepFocus(section ? "ad-section" : "ad-title");
  };
</script>

{#if rows.length}
  <section class="ad-need" class:ad-soft={worstOf(rows) !== "bad"} aria-label="Needs you">
    {#each rows as row (row.id)}
      <div class="ad-needrow" data-severity={row.severity} role={row.reread ? "alert" : null}>
        <span class="ad-dot" class:ad-bad={row.severity === "bad"} class:ad-warn={row.severity === "warn"}></span>
        <span class="ad-t"><b>{row.title}</b><span>{row.why}</span>
          {#if row.hide && s.form === "hide"}
            <span class="ad-hideit" id="ad-form-hide">Hide this until the next key change?
              <button class="ad-link" type="button" aria-busy={s.busy("hide")} onclick={hide}>hide it</button>
              <button class="ad-link" type="button" onclick={() => s.close("hide")}>keep it</button></span>
            {#if s.cards.hide?.problem}<p class="ad-problem" role="alert">{s.cards.hide.problem}</p>{/if}
          {/if}
        </span>
        {#if row.hide && s.form !== "hide"}<button class="ad-link ad-quiet" id="ad-act-hide" type="button" onclick={() => s.open("hide")}>hide</button>{/if}
        {#if row.href}
          <a class="ad-btn ad-main" href={row.href} target="_blank" rel="noopener noreferrer">{row.words}</a>
        {:else if row.repair}
          <button class="ad-btn ad-main" type="button" aria-expanded={repairing} onclick={() => { repairing = !repairing; }}>{repairing ? "close" : row.words}</button>
        {:else if row.reread}
          <button class="ad-btn ad-main" type="button" aria-busy={s.retrying} onclick={s.retry}>{row.words}</button>
        {:else if row.go !== section || s.at.person}
          <button class="ad-btn ad-main" type="button" onclick={() => { if (row.go) s.go(row.go); }}>{row.words}</button>
        {/if}
      </div>
      {#if row.repair && repairing}
        <div class="ad-more">
          <div class="ad-kv"><span>An item’s note or reference</span><b>type it again and save</b></div>
          <div class="ad-kv"><span>A mail message</span><b>forward it again</b></div>
          <div class="ad-kv"><span>A document</span><b>remove it, then attach it again</b></div>
          <p class="ad-foot">The log names each one. More can turn up as items are opened.</p>
        </div>
      {/if}
    {/each}
  </section>
{/if}
