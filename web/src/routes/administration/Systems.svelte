<script>
  /*
   * Every system on this Orbit, and the deleted ones that can still come back
   * (ADR-0026): restored with one press, or deleted for good by typing the name.
   */
  import { NAME_LIMIT } from "$lib/arrival/stage.js";
  import { deletionNameMatches } from "$lib/data/household.js";
  import { plural } from "$lib/format.js";
  import ActForm from "./ActForm.svelte";
  import Choice from "./Choice.svelte";
  import Field from "./Field.svelte";
  import NotRead from "./NotRead.svelte";
  import Password from "./Password.svelte";
  import Said from "./Said.svelte";
  import Sure from "./Sure.svelte";
  import { deleteSystemNow, makeSystem, restoreSystem } from "./acts.svelte.js";
  import { spoken } from "./problems.js";
  import { useScreen } from "./screen.svelte.js";
  import { dayLong, expired, inOrder, knownAs, systemDotsOf } from "./words.js";

  const s = useScreen();
  const view = $derived(/** @type {import("./words.js").AdminView} */ (s.view));
  const people = $derived((view.users ?? []).filter((person) => !person.disabledAt));
  const PLACE = "systems";
  /** @type {{ cx: number, cy: number, r: number, tone: string }[]} */
  const NO_DOTS = [];

  /** What the way to the sign-in provider carries. */
  const held = () => ({ systemName: s.draft.name ?? "", systemOwner: s.draft.owner ?? "" });
  /** The owner a new system starts with: the reader, or the first person listed. */
  const usual = $derived(inOrder(people, view.user?.id)[0]?.id ?? "");
  const openNew = () => s.openProven("system_create", "newsys", { name: "", owner: usual }, PLACE, { systemName: "", systemOwner: usual });
  /** Why no system can be made now, when a read that needs didn't come. */
  const noNew = $derived(!view.user ? "Orbit couldn’t tell who is signed in."
    : view.failed.users ? "Orbit couldn’t read the list of people, so there’s nobody to pick as its owner." : "");
  /* A form that came back from the provider with no owner gets the usual one. */
  $effect(() => {
    if (s.form === "newsys" && !noNew && !s.draft.owner) s.draft.owner = usual;
  });
  const make = () => {
    const { name, owner, password } = s.draft;
    return s.send("system_create", "newsys", PLACE, held(), (card, _say, quiet, put) => makeSystem(name, { id: owner }, password, {
      card, actorHasPassword: s.actorHasPassword, reread: s.reread, wake: quiet,
      landed: () => {
        s.close("newsys");
        put({ text: `${name.trim()} is ready`, bad: false });
      },
    }));
  };

  /** @typedef {(typeof s.recoverable)[number]} Doomed */
  /** @param {Doomed} row */
  const restore = (row) => {
    /** @type {Record<string, { ok: boolean, text: string }>} */
    const said = {};
    return s.run(`restore-${row.id}`, PLACE, async (_card, _say, _quiet, put) => {
      await restoreSystem(row, said, s.reread);
      const answer = said[row.id];
      if (answer) put({ text: spoken(answer.text.replace(/^restored · /, "")), bad: !answer.ok });
    });
  };
  /** @param {Doomed} row */
  const destroy = (row) => {
    const id = `doom-${row.id}`;
    return s.run(id, PLACE, (card, _say, quiet) => deleteSystemNow(row, s.draft.typed, {
      gone: s.gone, reread: s.reread, wake: quiet, landed: () => { s.close(id); }, refused: (words) => { card.problem = words; },
    }));
  };
</script>

<section class="ad-card ad-panel" aria-labelledby="ad-section">
  {#snippet ring(dots = NO_DOTS, ink = "chart-ink", dashed = false)}
    <svg class="ad-ring" width="32" height="32" viewBox="0 0 34 34" aria-hidden="true">
      <circle cx="17" cy="17" r="13" fill="none" stroke={`var(--${ink})`} stroke-opacity={dashed ? 1 : 0.6} stroke-dasharray={dashed ? "3 3" : null} />
      <circle cx="17" cy="17" r="2.6" fill={dashed ? `var(--${ink})` : "var(--ink-mid)"} />
      {#each dots as dot, index (index)}<circle cx={dot.cx} cy={dot.cy} r={dot.r} fill={`var(${dot.tone})`} />{/each}
    </svg>
  {/snippet}

  <div class="ad-head">
    <h2 class="ad-grow" id="ad-section" tabindex="-1">Systems</h2>
    {#if s.form !== "newsys" && !noNew}
      <button class="ad-btn ad-main" id="ad-act-newsys" type="button" onclick={openNew}>new system</button>
    {/if}
  </div>
  {#if noNew}
    <!-- An open form waits behind this, with what was typed. -->
    <NotRead title="A new system can’t be made just now." why={noNew} />
  {:else if s.form === "newsys"}
    <ActForm id="newsys" go="create it" going="creating…" intro="The owner can add people and documents straight away." onsubmit={make}>
      <div class="ad-two">
        <label class="ad-field">Name<input class="ad-input" id="newsystem-name" maxlength={NAME_LIMIT} bind:value={s.draft.name} placeholder="Seaside Cottage" autocomplete="off" required /></label>
        <Choice label="Owner" bind:value={s.draft.owner} choices={inOrder(people, view.user?.id).map((person) => ({ value: person.id, words: knownAs(person) }))} />
      </div>
      <Password />
    </ActForm>
  {/if}
  <Said place={PLACE} />
  {#if view.failed.owners}<NotRead name="Systems" what="who is in each system" />{/if}
  {#each view.households as system (system.id)}
    {@const owner = view.failed.owners ? "" : view.owners[system.id]}
    <div class="ad-row">
      {@render ring(systemDotsOf(system, view.today), "chart-ink", false)}
      <span class="ad-t"><b>{system.name}</b><span class:ad-whole={system.importInProgress}>{system.importInProgress ? "Being imported. Its people show once it’s done." : [
        ...(owner ? [s.pocket ? owner : `Owned by ${owner}`] : []), plural(system.memberCount, "member"), plural(system.items?.length ?? 0, "item"),
      ].join(" · ")}</span></span>
    </div>
  {:else}
    <p class="ad-none">There are no systems yet.</p>
  {/each}
  {#each s.recoverable as row (row.id)}
    {@const id = `doom-${row.id}`}
    <div class="ad-row ad-doomed">
      {@render ring([], "overdue", true)}
      {#if expired(row, view.now)}
        <span class="ad-t"><b>{row.name}</b><span>Deleted. It can’t come back, and Orbit is removing it now</span></span>
      {:else}
        <span class="ad-t"><b>{row.name}</b><span>Deleted. Gone for good on {dayLong(row.deleteAfter)}</span></span>
        <span class="ad-btns">
          <button class="ad-btn" type="button" aria-busy={s.busy(`restore-${row.id}`)} onclick={() => restore(row)}>restore</button>
          <button class="ad-link ad-over" id={`ad-act-${id}`} type="button" onclick={() => s.open(id, { typed: "" }, PLACE)}>delete now…</button>
        </span>
      {/if}
    </div>
    {#if s.form === id}
      <Sure {id} question={`Delete ${row.name} now?`} what="Its documents and history go for good. This can’t be undone." go="delete for good" keep="keep it for now"
            ready={deletionNameMatches(s.draft.typed ?? "", row.name)} onsubmit={() => destroy(row)}>
        <Field label={`Type ${row.name} to confirm`} bind:value={s.draft.typed} autocomplete="off" />
      </Sure>
    {/if}
  {/each}
  <div role="status">
    {#each Object.entries(s.gone) as [id, text] (id)}
      <p class="ad-say ad-res"><span class="ad-dot ad-off"></span><span>{spoken(text.replace(/^deleted · /, ""))}</span></p>
    {/each}
  </div>
</section>
