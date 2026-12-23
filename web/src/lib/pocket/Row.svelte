<script>
  import { tick } from "svelte";
  import { dev } from "$app/env";
  import ArmButton from "./ArmButton.svelte";
  import { mountRow } from "./row.js";
  import { settleWithRow } from "./settled.js";
  /* First, with no comment of its own: Svelte hoists $props.id() and would
     carry a leading doc comment into the compiled declaration (#1120). */
  const uid = $props.id();

  /**
   * THE ROW (#1120, proposal §1.5; review round §1.1): one line of any
   * pocket list.
   *
   *   ●  Title in 16px ui, one line, ellipsis          T-16d
   *      meta in 13px, wraps                          29 Aug
   *   24px mark column · 12px gap · 56px min height · 16px side padding
   *
   * A row does one of three things with a tap on its face, never two:
   *   href        it navigates (a link)
   *   onactivate  it summons a sheet (a button)
   *   acts/detail it opens in place (row.js): the face grows a panel under
   *               it holding the `detail` snippet (.p-kv lines, kit.css),
   *               then the acts as pills, primary first and danger last,
   *               then the `after` snippet (a quiet link line). Where a row
   *               that opens also leads somewhere, the way onward is an
   *               act with `href` (`open →`), never the face.
   * Passing `href` or `onactivate` with acts or detail is a dev-time error.
   *
   * An act runs and then the row closes. A `danger` act arms on its first
   * tap, the row staying open, fires on its second, then the row closes.
   * Every act's `name` is its full accessible name, object included:
   * { label: "remove", name: "Remove Emma Harlow", onact, danger: true }.
   * An act's `tone` colours its pill the desk way (ok complete, up
   * reschedule, warm snooze, accent edit or open); danger is the red one.
   *
   * With `onmove`, Alt-↑/↓ on the face moves the row; the pills that do the
   * same (`move up`, `move down`) are acts the screen passes, and the long
   * press is the list's (reorder.js, `use:mountReorder` on the list).
   *
   * `bead` draws the trail as an accent count bead (the inbox waiting);
   * `trailName` is what a screen reader hears instead of the drawn trail.
   *
   * `end` draws a control in the trailing column instead of a value (the
   * household's section switch). It sits in the face, beside the button
   * that opens the row, so its own tap never opens the row.
   *
   * `meta` speaks mono, the desk's face for data (section · amount, date,
   * role). Set `metaFace="ui"` wherever the meta is words rather than data
   * (a failure's first clause): it then reads in the body face, untracked,
   * as kit.css's `.p-prose` (§5.2). Either way it is ONE line (round 3 §1,
   * R5, R8): at most 20 characters beside a trail, 34 without, fixed data
   * first and the elastic part (a file name, a person's name) last, so the
   * ellipsis guard trims the name and never the number. Two exceptions:
   * an email address alone (proposal §2.12) may wrap once, and `metaWraps`
   * lets a line whose every word matters take the lines it needs (#2108).
   *
   * `metaline` draws the meta line's words itself, when one of them wears
   * its own colour (#1319: the section word, option-colour.js); `meta`
   * still says what the line holds, for its length and its face.
   *
   * `heading` draws the title itself, live, while the row's item is being
   * edited (#1319; round 8 edits the title in the row's head at every
   * width): the face is then not a button but the same line with the
   * snippet in the title's place, so a press in the title never folds the
   * row. The button stays in the page, hidden, for row.js to keep hold of.
   *
   * `below` draws a line under the row that is always there, not behind a
   * tap (a knock's approve and decline, which are the point of the row).
   *
   * `ontoggle` hears the row open and close (home reads an item's papers
   * when its row first opens); `key` is written as data-row-key, so a
   * screen can find the row for a record and open it (row.js rowOf).
   * @typedef {{
   *   title: string,
   *   meta?: string,
   *   metaFace?: "mono" | "ui",
   *   metaWraps?: boolean,
   *   trail?: string,
   *   trailSub?: string,
   *   trailTone?: string,
   *   trailName?: string,
   *   bead?: boolean,
   *   href?: string,
   *   onactivate?: () => void,
   *   current?: boolean,
   *   acts?: import("./row.js").RowAct[],
   *   onmove?: (direction: -1 | 1) => void,
   *   mark?: import('svelte').Snippet,
   *   metaline?: import('svelte').Snippet,
   *   heading?: import('svelte').Snippet,
   *   end?: import('svelte').Snippet,
   *   detail?: import('svelte').Snippet,
   *   after?: import('svelte').Snippet,
   *   below?: import('svelte').Snippet,
   *   ontoggle?: (open: boolean) => void,
   *   key?: string,
   * }} Props
   */
  /** @type {Props} */
  let {
    title,
    meta = "",
    metaFace = "mono",
    metaWraps = false,
    trail = "",
    trailSub = "",
    trailTone = "",
    trailName = "",
    bead = false,
    href = undefined,
    onactivate = undefined,
    current = false,
    acts = [],
    onmove = undefined,
    mark = undefined,
    metaline = undefined,
    heading = undefined,
    end = undefined,
    detail = undefined,
    after = undefined,
    below = undefined,
    ontoggle = undefined,
    key = undefined,
  } = $props();

  const opens = $derived(acts.length > 0 || Boolean(detail));
  $effect(() => {
    if (dev && opens && (href || onactivate))
      throw new Error(`Row "${title}": a row that opens (acts, detail) cannot also navigate or summon (href, onactivate)`);
  });

  /** @type {HTMLElement | undefined} */
  let row = $state();
  /** @type {ReturnType<typeof mountRow> | undefined} */
  let control;
  /* The element that moves when the row opens; it wears data-settled once the
      opening motion (its own and its content's) has finished (#1964). */
  /** @type {HTMLElement | undefined} */
  let unfold = $state();
  $effect(() => {
    if (!row || !unfold || !opens) return;
    return settleWithRow(unfold, row);
  });
  $effect(() => {
    if (!row || !opens) return;
    control = mountRow(row, { onchange: (open) => ontoggle?.(open) });
    return () => control?.destroy();
  });

  /**
   * An act ran: the row folds away -- unless the act failed (#1319). An act
   * that answers `false`, or leaves an alert in the row's panel (the
   * screen's own refusal, said under the row's detail), keeps the row open
   * and puts focus on the alert, so the reason is seen and read out rather
   * than folded out of sight.
   * @param {import("./row.js").RowAct} act
   */
  async function run(act) {
    const result = await act.onact?.();
    await tick();
    const alert = /** @type {HTMLElement | null} */ (row?.querySelector("[data-row-panel] [role=alert]") ?? null);
    if (result === false || alert) {
      if (alert) {
        if (!alert.hasAttribute("tabindex")) alert.setAttribute("tabindex", "-1");
        alert.focus({ preventScroll: true });
      }
      return;
    }
    control?.close(true);
  }

  /** @param {KeyboardEvent} event */
  function onkeydown(event) {
    if (!onmove || !event.altKey) return;
    if (event.key === "ArrowUp") { event.preventDefault(); onmove(-1); }
    else if (event.key === "ArrowDown") { event.preventDefault(); onmove(1); }
  }
  /** @param {import("./row.js").RowAct} act */
  const tone = (act) => (act.tone === "filled" || act.tone === "danger" ? act.tone : act.tone ? `act-${act.tone}` : "");
  const tag = $derived(href ? "a" : opens || onactivate ? "button" : "div");
  /* An email address alone may wrap once (R5). */
  const EMAIL = /^[^\s@]+@[^\s@]+$/;
</script>

<div class="p-row" class:current class:opens data-row data-row-key={key} bind:this={row}>
  <div class="face">
    {#if heading}
      <!-- The live head: the face's own line, the title live (heading). -->
      <div class="hit live">
        <span class="mark" aria-hidden="true">{@render mark?.()}</span>
        <span class="text">
          <span class="title live">{@render heading()}</span>
          {#if meta}<span class="meta" class:ui={metaFace === "ui"} class:wraps={metaWraps} class:email={EMAIL.test(meta)}>{#if metaline}{@render metaline()}{:else}{meta}{/if}</span>{/if}
        </span>
        {#if trail || trailSub}
          <span class="trail" class:bead style:color={trailTone || undefined}><span aria-hidden={trailName ? "true" : undefined}>{trail}</span>{#if trailName}<span class="sr-only">{trailName}</span>{/if}{#if trailSub}<small>{trailSub}</small>{/if}</span>
        {/if}
      </div>
    {/if}
    <!-- One face whatever the row does: a link when it navigates, a button
         when it summons a sheet or opens in place, else inert. A dynamic
         element rather than three branches sharing a snippet: a snippet
         here is hoisted by the compiler and drags the script's doc comments
         into a declaration the production bundler cannot parse. -->
    <!-- The key handler only ever acts on a row with `onmove`, and every
         row that moves opens, so its face is a button then. -->
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <svelte:element this={tag} class="hit" data-row-face hidden={heading ? true : undefined}
        href={href || undefined}
        type={tag === "button" ? "button" : undefined}
        aria-current={href && current ? "page" : undefined}
        aria-expanded={opens ? "false" : undefined}
        aria-controls={opens ? `${uid}-panel` : undefined}
        aria-keyshortcuts={onmove ? "Alt+ArrowUp Alt+ArrowDown" : undefined}
        onclick={opens ? undefined : onactivate}
        {onkeydown}>
      <span class="mark" aria-hidden="true">{@render mark?.()}</span>
      <span class="text">
        <span class="title">{title}</span>
        {#if meta}<span class="meta" class:ui={metaFace === "ui"} class:wraps={metaWraps} class:email={EMAIL.test(meta)}>{#if metaline}{@render metaline()}{:else}{meta}{/if}</span>{/if}
      </span>
      {#if trail || trailSub}
        <span class="trail" class:bead style:color={trailTone || undefined}><span aria-hidden={trailName ? "true" : undefined}>{trail}</span>{#if trailName}<span class="sr-only">{trailName}</span>{/if}{#if trailSub}<small>{trailSub}</small>{/if}</span>
      {/if}
    </svelte:element>
    {#if end}<span class="end">{@render end()}</span>{/if}
  </div>
  {#if opens}
    <div class="unfold" bind:this={unfold}>
      <!-- `hidden` until opened (row.js), so its pills are in the Tab order
           only while it shows. -->
      <div class="p-row-open" id="{uid}-panel" data-row-panel hidden>
        <div class="p-row-in">
          {@render detail?.()}
          {#if acts.length}
            <div class="p-pills" data-row-acts>
              {#each acts as act (act.name)}
                {#if act.href}
                  <!-- The screen resolves the act's address; this only draws it. -->
                  <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -->
                  <a class="p-pill {tone(act)}" href={act.href} aria-label={act.name}
                     onclick={() => act.onact?.()}>{act.label}</a>
                {:else if act.danger || act.arms}
                  <ArmButton label={act.label} name={act.name} danger={Boolean(act.danger)} class={tone(act)}
                             onfire={() => run(act)} />
                {:else}
                  <button class="p-pill {tone(act)}" aria-label={act.name} onclick={() => run(act)}>{act.label}</button>
                {/if}
              {/each}
            </div>
          {/if}
          {@render after?.()}
        </div>
      </div>
    </div>
  {/if}
</div>
{#if below}<div class="p-row-below">{@render below()}</div>{/if}

<style>
  /* clip, not hidden: the open row's corners are its own, and clip never
     makes a scroller. */
  .p-row{position:relative;overflow:clip;border-radius:12px}
  .face{position:relative;z-index:1;display:flex;align-items:stretch;
    min-height:var(--p-row-min);box-sizing:border-box;border-radius:12px;
    background:transparent;transition:background-color 120ms}
  .hit{flex:1;min-width:0;display:flex;align-items:center;gap:var(--p-row-gap);box-sizing:border-box;
    min-height:var(--p-row-min);margin:0;padding:6px var(--p-gutter);border:0;border-radius:inherit;
    background:none;color:var(--ink);font:inherit;text-align:left;text-decoration:none;
    -webkit-tap-highlight-color:transparent}
  .face:has(> .end) > .hit{padding-right:0}
  a.hit,button.hit{cursor:pointer}
  .face:has(> :is(a, button).hit:active){background:var(--panel-raised)}
  .hit:focus-visible{outline:2px solid var(--accent);outline-offset:-2px}
  .mark{flex:none;width:var(--p-row-mark);display:grid;place-items:center;color:var(--ink-mid)}
  .mark:empty{display:none}
  .text{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
  .title{font:500 var(--p-type-body)/1.3 var(--ui);color:var(--ink);
    white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .current .title{color:var(--accent-text)}
  /* the live title may wrap: it is being written, not read at a glance */
  .title.live{white-space:normal;overflow:visible}
  .hit[hidden]{display:none}
  /* One line, guarded (R8): the words are the fix, the ellipsis only the
     guard. An address may wrap once, anywhere, and no further. */
  .meta{font:var(--p-type-meta)/1.4 var(--mono);color:var(--ink-quiet);
    white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .meta.wraps{white-space:normal;overflow:visible;overflow-wrap:anywhere}
  .meta.ui{font:var(--p-type-meta)/1.5 var(--ui);letter-spacing:normal}
  /* #1180: at large text the meta line wraps rather than truncate; the
     ellipsis is kept for titles and file names only. */
  :global(html:is([data-text-size=large],[data-text-size=extra-large])) .meta{white-space:normal;overflow:visible;overflow-wrap:anywhere}
  .meta.email{white-space:normal;overflow-wrap:anywhere;display:-webkit-box;
    -webkit-box-orient:vertical;-webkit-line-clamp:2;line-clamp:2}
  .trail{flex:none;text-align:right;font:500 var(--p-type-meta)/1.3 var(--mono);color:var(--ink-mid)}
  .trail.bead{min-width:22px;height:22px;padding:0 6px;box-sizing:border-box;border-radius:11px;
    display:grid;place-items:center;background:var(--accent);color:var(--bg);font-weight:600}
  :global([data-theme=retrograde]) .trail.bead{box-shadow:0 0 9px var(--bloom)}
  :global(:is([data-theme=dawn],[data-theme=clouds])) .trail.bead{color:#fff}
  .trail small{display:block;font-size:var(--p-type-meta);color:var(--ink-quiet);font-weight:400}
  .end{flex:none;display:flex;align-items:center;padding:0 var(--p-gutter) 0 var(--p-row-gap)}

  /* ON THE CARD'S GLASS (§5.2): the face is transparent at rest, so a row
     is a line on its card, not a strip one tone darker. Rows after the
     first draw a hairline from the text edge, so the mark column reads as
     a rail, as the desk's members list does. An open row's panel draws
     none below it: the next row's own hairline does that job. */
  :global(:is(.p-row, .p-row-below)) + .p-row > .face::before{content:"";position:absolute;top:0;right:0;
    left:calc(var(--p-gutter) + var(--p-row-mark) + var(--p-row-gap));border-top:1px solid var(--line-soft)}
  :global(:is(.p-row, .p-row-below)) + .p-row > .face:has(.mark:empty)::before{left:var(--p-gutter)}
  /* CARDS OF THEIR OWN (#1157): a group that wraps `[data-row-cards]` around
     rows already outlined individually (home's manifest and signals) draws
     its own top edge, so the hairline above would double it there. Turn it
     off; a group with no such wrapper keeps it, drawing one joined list.
     Wholly :global: the compiler cannot see past `[data-row-cards]` on an
     ancestor outside this component to prove the rest still matches, and
     drops the rule as unused if only the ancestor is escaped. */
  :global([data-row-cards] :is(.p-row, .p-row-below) + .p-row > .face::before){content:none}

  /* OPEN (review round §1.1; owner-decisions §29): the raised plane, the
     face's bottom corners handed to the panel, and no accent rail -- the
     desk draws none, and on a phone it read as a card edge. A row that
     wears an outline of its own (home's manifest and signals) turns it the
     desk's thin solid accent line; a row on a card's glass has no outline
     and this sets nothing. The trail and meta stay. The attribute is
     :global because row.js sets it. */
  .p-row:global([data-open]){border-color:var(--accent)}
  .p-row:global([data-open]) > .face{background:var(--panel-raised);border-radius:12px 12px 0 0}

  /* The unfold: the desk's ivopen (home.css), verbatim. The panel's rows
     grow 0fr → 1fr over 200ms; its content arrives from 6px up over 300ms.
     Close is the reverse at 200ms. */
  .unfold{display:grid;grid-template-rows:0fr;transition:grid-template-rows 200ms var(--p-ease)}
  .p-row:global([data-open]) > .unfold{grid-template-rows:1fr}
  .p-row-open{min-height:0;overflow:hidden}
  .p-row-in{opacity:0;transform:translateY(-6px);
    transition:opacity 200ms cubic-bezier(.2,.7,.2,1),transform 200ms cubic-bezier(.2,.7,.2,1)}
  .p-row:global([data-open]) .p-row-in{opacity:1;transform:none;transition-duration:300ms}

  /* Long-press lift (reorder.js). */
  .p-row:global([data-lifted]){z-index:3;overflow:visible;box-shadow:0 10px 28px rgb(0 0 0 / .35);
    transition:none}
  /* Picked up off the glass. */
  .p-row:global([data-lifted]) > .face{background:linear-gradient(var(--panel-raised), var(--panel-raised)), var(--bg)}
  :global([data-reordering]) .face{-webkit-user-select:none;user-select:none;-webkit-touch-callout:none}
  .p-row-below{display:flex;flex-wrap:wrap;gap:var(--p-pill-gap);padding:0 var(--p-gutter) 12px
    calc(var(--p-gutter) + var(--p-row-mark) + var(--p-row-gap))}
  .p-row-below > :global(*){flex:1 1 40%}
  /* Reduced motion: the panel appears and goes. */
  @media (prefers-reduced-motion:reduce){ .unfold,.p-row-in{transition:none} }
</style>
