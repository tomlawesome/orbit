<script>
  import { tick } from "svelte";
  import Calendar from "./Calendar.svelte";
  import Tiles from "./Tiles.svelte";
  import RepeatBand from "./RepeatBand.svelte";
  import PickList from "./PickList.svelte";
  import ImportanceTiles from "./ImportanceTiles.svelte";
  import DayChips from "./DayChips.svelte";
  import { settleWhenStill } from "$lib/pocket/settled.js";

  /**
   * THE CHOOSER CARD (#1319; owner-decisions §34; design/v19/belt-purpose/
   * round-8/m-colour-per-option.html, scenes `editing-date`,
   * `editing-section`, `editing-type`, `editing-period` and
   * `narrow-editing-section`; rounds 4-7 for the calendar, the tiles and
   * the band). While an item is edited in its drawer, pressing the due
   * date, the section, the type or the period stands this card beside the
   * drawer, in the column the document preview stands in on desk, or as
   * the bottom sheet under 1200px.
   *
   * The card is the reading card's twin and draws only itself: the glass
   * edged in the accent (the item card's open outline), its head (the
   * value's name, and close · esc) and its body. Where it stands is the
   * screen's: `layout` says which surface to wear ("beside" is the 356px
   * card; "sheet" the full-width sheet with its grab and square foot), and
   * the screen seats it in the column or fixes it to the foot.
   *
   * The body is the value's own chooser:
   *   · "due", "snooze", "done": the month calendar (Calendar.svelte);
   *   · "importance": P's three tiles with the line of why (round 7 S);
   *   · "section": the tiles, each in its colour (Tiles.svelte);
   *   · "months": the period band stood up (RepeatBand.svelte);
   *   · "reminders": day chips 1 / 3 / 7 / 14 / 30 / 60 / 90 and a field for any
   *     number of days (#1892), several at once, each
   *     press a toggle that leaves the card standing (DayChips.svelte,
   *     #1468; the `ask`'s `days` are the chosen ones, its `value` is null; the
   *     edit drawer's blank item carries the member's `settings` pair too, and
   *     `onsettings` is its `use Settings warnings`, shown once it has days
   *     of its own, #2084);
   *   · "timezone", "currency": a filter over the household's pick-list
   *     (PickList.svelte, #1338; the `ask`'s value is the stored one).
   *
   * A day, tile, cell or list row pressed (or Enter/Space on it; on a tile or a period cell an arrow only moves the highlight, #1494, #1930) hands its
   * value to `onpick`: a `YYYY-MM-DD` date, a section id, a type, the
   * period's months as a string, or a zone or currency code. Esc, anywhere while the card stands, calls
   * `onclose` before anything else hears it, so an open chooser takes Esc
   * before the edit does (the mockup's rule); the screen puts focus back on
   * the pressed value (EditSession.closeChooser). Focus lands on the chosen
   * value as the card opens, or on today's date when none is chosen.
   *
   * Beside, not a modal: the drawer stays live beside it, so the card is a
   * non-modal dialog (the pressed value carries aria-haspopup="dialog").
   * As the sheet it is modal (#1319): the screen makes the page behind it
   * inert while it stands, so it says so (aria-modal).
   *
   * @typedef {{
   *   ask: import('./item-draft.js').ChooserAsk,
   *   layout: "beside" | "sheet",
   *   onpick: (value: string) => void,
   *   onclose: () => void,
   *   onclear?: () => void,
   *   onsettings?: () => void,
   * }} Props
   */
  /** @type {Props} */
  let { ask, layout, onpick, onclose, onclear, onsettings } = $props();

  const CALENDAR = ["due", "snooze", "done"];
  /** What the body is for; a new one repaints it and moves focus into it. */
  const asked = $derived(`${ask.key}:${ask.value ?? ""}`);
  const kind = $derived(
    CALENDAR.includes(ask.key) ? "calendar"
      : ask.key === "months" ? "band"
      : ask.key === "timezone" || ask.key === "currency" ? "list"
      : ask.key === "importance" ? "importance"
      : ask.key === "reminders" ? "days"
      : "tiles");

  /** The tiles' and the period band's highlight: arrows stage a check here, a press, Enter or Space
      lands it through `onpick`, Esc drops it with the card (#1494, #1930). Starts from
      the ask's value each time the card opens or its ask changes. */
  let staged = $derived(ask.value);
  /** @param {string} v */
  const stage = (v) => { staged = v; };

  /** @type {HTMLDivElement | undefined} */
  let body = $state();
  /** @type {HTMLDivElement | undefined} */
  let card = $state();

  /* The card rises (the phone's sheet) or slides in beside as it mounts; it
     wears data-settled once that motion has finished, at once under reduced
     motion (settled.js, #1964). It leaves with the card. */
  $effect(() => {
    if (!card) return;
    return settleWhenStill(card);
  });

  /* focus moves in the frame the card is seen: a sheet the screen slides
     up is not focusable until then (the mockup's focusCurrent) */
  $effect(() => {
    void asked;
    const frame = requestAnimationFrame(() => {
      /** @type {HTMLElement | null | undefined} */
      const rest = body?.querySelector('[tabindex="0"]');
      rest?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  });

  /** #2084: back to the member's Settings; the button goes, so focus moves to the first enabled chip. */
  async function useSettings() {
    onsettings?.();
    await tick();
    /** @type {HTMLElement | null | undefined} */ (body?.querySelector(".chip:not(:disabled)"))?.focus({ preventScroll: true });
  }

  /** @param {KeyboardEvent} event */
  function escape(event) {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    onclose();
  }
</script>

<svelte:window onkeydowncapture={escape} />

<div class="chooser" class:sheet={layout === "sheet"} bind:this={card} role="dialog" aria-modal={layout === "sheet" ? "true" : undefined}
     aria-label={`Choose ${ask.heading}`}>
  <div class="head">
    <h3>{ask.heading}</h3>
    <button type="button" class="close" onclick={onclose}>close<span class="kb">&nbsp;· esc</span></button>
  </div>
  <div class="body" bind:this={body}>
    {#key asked}
      {#if kind === "calendar"}
        <Calendar value={ask.value} today={ask.today} {onpick} />
        {#if onclear && ask.value}
          <button type="button" class="clear" onclick={onclear}>clear date</button>
        {/if}
      {:else if kind === "band"}
        <RepeatBand choices={ask.choices} value={staged} label={ask.label} onpick={stage} oncommit={onpick} />
      {:else if kind === "list" && (ask.key === "timezone" || ask.key === "currency")}
        <PickList kind={ask.key} value={ask.value ?? ""} {onpick} />
      {:else if kind === "days"}
        <DayChips days={ask.days ?? []} due={ask.due ?? null} settings={ask.settings ?? null} {onpick} />
        {#if onsettings && ask.days?.length}
          <!-- #2084: the item's way back to its member's Settings warnings; the card stays -->
          <button type="button" class="clear" onclick={useSettings}>use Settings warnings</button>
        {/if}
      {:else if kind === "importance"}
        <ImportanceTiles value={staged} colour={ask.colour} onpick={stage} oncommit={onpick} />
        <p class="why">Shows as the planet's size when <b>planet size shows importance</b>. Under cost, the callout still says it.</p>
      {:else}
        <Tiles choices={ask.choices} value={staged} label={ask.label} cols={2} onpick={stage} oncommit={onpick} />
      {/if}
    {/key}
  </div>
</div>

<style>
  /* the reading card's glass, wearing the item card's open outline (round 5);
     356px wide: 320px inside for four 44px cells across */
  .chooser{box-sizing:border-box;width:356px;max-width:100%;padding:10px 18px 14px;
           background:var(--panel-raised);backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px);
           border:1px solid var(--accent);border-radius:18px;color:var(--ink);
           animation:beside .55s cubic-bezier(.4,.5,.15,1) both}
  .chooser :global(*){box-sizing:border-box}
  .head{display:flex;align-items:center;justify-content:space-between;gap:14px;min-height:44px;margin:-12px -8px -6px}
  /* tracked caps: the floor, 12px (pocket/tokens.css) */
  h3{margin:0;font:var(--p-type-caps) var(--mono);letter-spacing:var(--p-type-caps-track);text-transform:uppercase;
     color:var(--ink-quiet);font-weight:400}
  .close{flex:none;height:44px;padding:0 10px;margin-right:-2px;border:0;border-radius:999px;background:none;cursor:pointer;
         font:var(--p-type-caps) var(--mono);letter-spacing:.12em;text-transform:uppercase;color:var(--ink-mid)}
  .close:hover{color:var(--ink)}
  .close:focus-visible{outline:none;color:var(--ink);box-shadow:inset 0 0 0 1.5px var(--accent)}
  .kb{color:var(--ink-quiet)}
  /* #1738 W-F23: a picked date goes back to none; a 44px target under the month */
  .clear{display:block;min-height:44px;margin:6px auto 0;padding:0 14px;border:0;border-radius:999px;background:none;cursor:pointer;
         font:var(--p-type-caps) var(--mono);letter-spacing:.12em;text-transform:uppercase;color:var(--ink-mid)}
  .clear:hover{color:var(--ink)}
  .clear:focus-visible{outline:none;color:var(--ink);box-shadow:inset 0 0 0 1.5px var(--accent)}
  /* a pick-list is long: the card keeps to a screenful and the list scrolls */
  .body :global(.pick-options){max-height:min(46vh,360px);overflow-y:auto}
  .sheet .body :global(.pick-options){max-height:none}

  /* round 7 S: one line of why under the importance tiles */
  .why{font:var(--p-type-meta)/1.5 var(--mono);color:var(--ink-faint);margin:10px 0 0}
  .why b{color:var(--ink-mid);font-weight:500}
  .sheet .why{margin-top:12px}

  /* under 1200px: the phone's bottom sheet (CON-10) — full width, 18px
     shoulders, the grab, no sides or foot; the screen fixes it to the foot */
  /* the phone sheets share one dark panel (Sheet.svelte's) */
  .sheet{background:linear-gradient(var(--panel-raised), var(--panel-raised)), var(--bg);
         width:auto;max-width:none;max-height:88vh;overflow:auto;border-width:1px 0 0;border-radius:18px 18px 0 0;
         padding:10px 14px max(12px, env(safe-area-inset-bottom));backdrop-filter:blur(18px);-webkit-backdrop-filter:blur(18px);
         animation:rise .3s cubic-bezier(.3,.7,.3,1) both}
  .sheet::before{content:"";display:block;width:36px;height:4px;border-radius:2px;background:var(--line);margin:0 auto 4px}
  /* the head stops at its own foot: pulled 6px into the body, the
     calendar's next-month arrow lay over the close's lower edge (#1319) */
  .sheet .head{margin:-6px -6px 0}
  .sheet .kb{display:none}
  /* #1892: the typed-days field at the pocket's 16px floor, so the phone never zooms on it */
  .sheet .body :global(.own input){font-size:var(--p-type-input)}

  @keyframes beside{from{opacity:0;transform:translateX(-16px)}}
  @keyframes rise{from{transform:translateY(105%)}}
  @media (prefers-reduced-motion: reduce){
    .chooser,.sheet{animation:none}
  }
</style>
