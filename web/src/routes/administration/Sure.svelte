<script>
  /*
   * The second press for an act that is hard to take back: its question, what
   * will happen, and the two answers.
   */
  import { useScreen } from "./screen.svelte.js";

  /** @type {{ id: string, question: string, title?: string, what: string, go: string, keep?: string, ready?: boolean, onsubmit: () => unknown, children?: import("svelte").Snippet }} */
  let { id, question, title = question, what, go, keep = "keep as it is", ready = true, onsubmit, children } = $props();
  const s = useScreen();
  const problem = $derived(s.cards[id]?.problem);
  /** The second click of a double click is the hand that opened this, not an answer. @param {MouseEvent} event */
  const answer = (event) => { if (event.detail > 1) event.preventDefault(); };
</script>

<!-- Holds the keyboard itself, so a click on its words does not lose it. -->
<div class="ad-sure" role="alertdialog" aria-label={question} id={`ad-form-${id}`} tabindex="-1"
     onkeydown={(event) => { if (event.key === "Escape") { event.stopPropagation(); s.close(id); } }}>
  <form class="ad-sureform" aria-busy={s.busy(id)} onsubmit={(event) => { event.preventDefault(); onsubmit(); }}>
    <div><b>{title}</b><p>{what}</p></div>
    {@render children?.()}
    {#if problem}<p class="ad-problem" role="alert">{problem}</p>{/if}
    <div class="ad-btns">
      <button class="ad-btn ad-danger" type="submit" disabled={!ready} aria-busy={s.busy(id)} onclick={answer}>{go}</button>
      <button class="ad-btn" type="button" onclick={() => s.close(id)}>{keep}</button>
    </div>
  </form>
</div>
