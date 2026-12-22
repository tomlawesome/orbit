<script>
  /*
   * What came of an act, where it was done. The line is always on the page,
   * empty until there is something to say, so a screen reader hears it.
   */
  import LinkForm from "./LinkForm.svelte";
  import { useScreen } from "./screen.svelte.js";

  /** @type {{ place: string }} */
  let { place } = $props();
  const s = useScreen();
  const said = $derived(s.said[place]);
  /** The form that sends it again, by whom it is for. @param {string | undefined} person */
  const again = (person) => `again-${place}-${person}`;
</script>

<div class="ad-said" role="status">
  {#if said?.again}
    <div class="ad-needrow">
      <span class="ad-dot ad-bad"></span><span class="ad-t"><b>{said.text}</b><span>{said.why}</span></span>
      <button class="ad-btn ad-main" type="button" onclick={() => { const person = said.again; if (person) s.openLink(again(person.id), place, person); }}>send again</button>
    </div>
  {:else if said}
    <p class="ad-say ad-res">
      <span class="ad-dot" class:ad-bad={said.bad}></span>
      <span>{said.undo ? `${said.text} ` : said.text}{#if said.undo}<button class="ad-link" type="button" onclick={() => said?.undo?.()}>undo</button>{/if}</span>
    </p>
  {/if}
  {#if said?.note}<p class="ad-say ad-res"><span class="ad-dot ad-warn"></span><span>{said.note}</span></p>{/if}
</div>
{#if s.draft.person && s.form === again(s.draft.person.id)}<LinkForm id={s.form} {place} person={s.draft.person} />{/if}
