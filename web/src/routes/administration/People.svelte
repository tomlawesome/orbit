<script>
  /*
   * Everybody on this Orbit. A row opens the person's card: beside the list on
   * the desk, on a page of its own on the phone (./PersonCard.svelte).
   */
  import { initials } from "$lib/format.js";
  import Icon from "./Icon.svelte";
  import InviteForm from "./InviteForm.svelte";
  import NotRead from "./NotRead.svelte";
  import OldProvider from "./OldProvider.svelte";
  import Said from "./Said.svelte";
  import { useScreen } from "./screen.svelte.js";
  import { freshInvite, inOrder } from "./words.js";

  /** Past this many people the list can be searched. */
  const FEW = 8;
  const s = useScreen();
  const people = $derived(inOrder(s.view?.users ?? [], s.view?.user?.id));
  const systemsOf = $derived((/** @type {string} */ id) => (s.view?.households ?? []).filter((system) => s.view?.rosters?.[system.id]?.some((member) => member.id === id)).map((system) => system.name));
  const found = $derived.by(() => {
    const q = s.q.trim().toLowerCase();
    return q ? people.filter((person) => [person.displayName, person.email ?? "", ...systemsOf(person.id)].join(" ").toLowerCase().includes(q)) : people;
  });
  const invite = () => {
    const draft = freshInvite();
    return s.openProven("local_user_create", "invite", draft, "invite", { local: draft });
  };

  /** The one word at the end of a row. @param {(typeof people)[number]} person @returns {[string, string]} */
  const endOf = (person) => person.disabledAt ? ["disabled", ""]
    : person.metadataStatus?.email ? ["address can’t be read", "ad-warnt"]
      : person.setupLinkEndsAt !== undefined ? ["hasn’t joined yet", "ad-warnt"]
        : person.isPrimaryAdministrator ? ["primary admin", "ad-acc"] : person.isInstanceAdmin ? ["admin", "ad-acc"] : ["", ""];
  /** @param {(typeof people)[number]} person */
  const addressOf = (person) => person.email ?? (person.metadataStatus?.email === "metadata_key_unavailable" || s.view?.metadata?.locked ? "Locked until the encryption key is back" : "Set it again to repair it");
</script>

<section class="ad-card ad-panel" aria-labelledby="ad-section">
  <div class="ad-head">
    <h2 class="ad-grow" id="ad-section" tabindex="-1">People</h2>
    {#if s.form !== "invite" && !s.view?.failed.users}
      <button class="ad-btn ad-main" id="ad-act-invite" type="button" onclick={invite}>invite someone</button>
    {/if}
  </div>
  {#if s.form === "invite"}<InviteForm />{/if}
  <Said place="invite" />
  {#if s.view?.failed.users}
    <NotRead name="People" what="the list of people" />
  {:else}
    {#if s.view && !s.view.user}
      <div class="ad-needrow" data-severity="warn">
        <span class="ad-dot ad-warn"></span><span class="ad-t"><b>Your own row can’t be shown.</b><span>Orbit couldn’t tell who is signed in, so nobody can be changed.{s.again ? " Tried again, still no answer." : ""}</span></span>
        <button class="ad-btn ad-main" type="button" aria-busy={s.retrying} onclick={s.retry}>try again</button>
      </div>
    {/if}
    {#if people.length > FEW}
      <div class="ad-search"><input class="ad-input" type="search" aria-label="Find a person" placeholder="Find a person or a system they’re in" bind:value={s.q} /></div>
    {/if}
    {#each found as person (person.id)}
      {@const [end, tone] = endOf(person)}
      {@const open = s.at.person === person.id}
      <button class="ad-row" id={`ad-row-${person.id}`} type="button" aria-current={open} onclick={() => (open ? s.back() : s.go("people", person.id))}>
        <span class="ad-av" class:ad-adm={person.isInstanceAdmin} class:ad-off={person.disabledAt} aria-hidden="true">{initials(person.displayName)}</span>
        <span class="ad-t"><b>{person.displayName}{person.id === s.view?.user?.id ? " · you" : ""}</b><span>{addressOf(person)}</span></span>
        {#if end}<span class={["ad-end", tone]}>{end}</span>{/if}<Icon name="chevron" />
      </button>
    {:else}
      <p class="ad-none">{s.q.trim() ? "Nobody matches that." : "Nobody is here yet."}</p>
    {/each}
    <OldProvider />
  {/if}
</section>
