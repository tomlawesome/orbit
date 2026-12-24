<script>
  /*
   * A form opened where its button was: what it does, what it needs, and the
   * two ways out. What went wrong is said in it, above its buttons.
   */
  import { useScreen } from "./screen.svelte.js";

  /** `going` is what the button says while the act is out. @type {{ id: string, go: string, going?: string, onsubmit: () => unknown, intro?: string, wide?: boolean, children?: import("svelte").Snippet, extra?: import("svelte").Snippet }} */
  let { id, go, going = go, onsubmit, intro = "", children, extra } = $props();
  const s = useScreen();
  /** The second click of a double click is the hand that pressed something else here a moment ago, not an answer. @param {MouseEvent} event */
  const once = (event) => { if (event.detail > 1) event.preventDefault(); };
  const problem = $derived(s.cards[id]?.problem);
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<form class="ad-actform" id={`ad-form-${id}`} aria-busy={s.busy(id)}
      onsubmit={(event) => { event.preventDefault(); onsubmit(); }}
      onkeydown={(event) => { if (event.key === "Escape") { event.stopPropagation(); s.close(id); } }}>
  {#if intro}<p>{intro}</p>{/if}
  {@render children?.()}
  {#if problem}<p class="ad-problem" role="alert">{problem}</p>{/if}
  <div class="ad-btns">
    <button class="ad-btn ad-main" type="submit" aria-busy={s.busy(id)} onclick={once}>{s.busy(id) ? going : go}</button>
    {@render extra?.()}
    <button class="ad-btn" type="button" onclick={() => s.close(id)}>cancel</button>
  </div>
</form>
