<script>
  /*
   * One choice in a form, made in Orbit's own chooser (#2131, owner decision
   * 43): a button that shows what is chosen, and the chooser card it opens,
   * under it on the desk and as the bottom sheet on a phone.
   */
  import { tick } from "svelte";
  import ChooserCard from "$lib/editing/ChooserCard.svelte";
  import { inertPage } from "$lib/pocket/focus.js";
  import { portal } from "$lib/pocket/portal.js";
  import Icon from "./Icon.svelte";
  import { useScreen } from "./screen.svelte.js";

  const id = $props.id();
  /** @type {{ label: string, value: string, choices: { value: string, words: string }[] }} */
  let { label, value = $bindable(), choices } = $props();
  const s = useScreen();

  let open = $state(false);
  /** @type {HTMLButtonElement} */
  let button;
  const ask = $derived({ key: /** @type {const} */ ("section"), label, heading: label.toLowerCase(), value, today: "",
    choices: choices.map((one) => ({ ...one, colour: null })) });

  /** @param {boolean} refocus false when a press elsewhere has taken the keyboard */
  function close(refocus) {
    open = false;
    if (refocus) tick().then(() => button?.focus({ preventScroll: true }));
  }
  /** @param {string} picked */
  function pick(picked) {
    value = picked;
    close(true);
  }

  $effect(() => {
    if (!open) return;
    /** @param {PointerEvent} event */
    const press = (event) => {
      const at = event.target instanceof Element ? event.target : null;
      if (!at?.closest("[data-chooser-card]") && !button.contains(at)) close(false);
    };
    window.addEventListener("pointerdown", press, true);
    return () => window.removeEventListener("pointerdown", press, true);
  });

  /* The sheet leaves the page's cards for <body>: their blur would hold a
     fixed sheet inside them. The page behind it is inert while it stands. */
  /** @param {HTMLElement} seat */
  function hold(seat) {
    const seated = portal(seat);
    const restore = inertPage(seat);
    return { destroy: () => { restore(); seated.destroy(); } };
  }
  /** A list longer than its card follows the keyboard through it. @param {FocusEvent} event */
  const follow = (event) => { if (event.target instanceof HTMLElement) event.target.scrollIntoView?.({ block: "nearest" }); };
</script>

<div class="ad-field ad-choice">
  <label for={id}>{label}</label>
  <button class="ad-input" {id} bind:this={button} type="button" aria-haspopup="dialog" aria-expanded={open}
          aria-describedby={`${id}-now`} onclick={() => { open = !open; }}>
    <span id={`${id}-now`}>{choices.find((one) => one.value === value)?.words ?? ""}</span><Icon name="chevron" />
  </button>
  {#if open && !s.pocket}
    <div class="ad-seat" data-chooser-card onfocusin={follow}>
      <ChooserCard {ask} layout="beside" onpick={pick} onclose={() => close(true)} />
    </div>
  {/if}
</div>
{#if open && s.pocket}
  <div class="ad-sheet" data-chooser-card use:hold onfocusin={follow}>
    <div class="ad-scrim" aria-hidden="true" onclick={() => close(false)}></div>
    <ChooserCard {ask} layout="sheet" onpick={pick} onclose={() => close(true)} />
  </div>
{/if}
