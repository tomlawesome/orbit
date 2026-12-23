<script>
  /*
   * Administration (#2131), built from design/v19/administration/round-2: a
   * list of five sections beside the one that is open, and whatever needs the
   * administrator above it. This file is the page and the desk's frame;
   * ./pocket.svelte is the phone's. Both draw the same sections from the same
   * state (./screen.svelte.js), and only one of them is on the page at a time.
   *
   * Admins see everything by design (§11). Requests to join a system do not
   * appear here (§15-2g): they belong to the system's owner.
   *
   * The living station behind it (#472/#475, §14) is $lib/backdrops/station.js.
   */
  import { onMount } from "svelte";
  import Chrome from "$lib/Chrome.svelte";
  import PageSky from "$lib/PageSky.svelte";
  import { mountStation } from "$lib/backdrops/station.js";
  import { galaxyOf } from "$lib/data/chart.js";
  import { rollSeed, seedFromWorkspace } from "$lib/sky.js";
  import Icon from "./Icon.svelte";
  import NeedsYou from "./NeedsYou.svelte";
  import NothingRead from "./NothingRead.svelte";
  import PersonCard from "./PersonCard.svelte";
  import Pocket from "./pocket.svelte";
  import Section from "./Section.svelte";
  import { SECTIONS, markOf, statusLine, worstOf } from "./problems.js";
  import { provideScreen } from "./screen.svelte.js";
  import "./administration.css";

  /** @type {{ data: { fixtures: boolean, user?: { displayName: string, isInstanceAdmin: boolean } } }} */
  let { data } = $props();
  const s = provideScreen();
  const view = $derived(s.view);
  const section = $derived(s.section ?? "people");
  const person = $derived(section === "people" ? view?.users?.find((one) => one.id === s.at.person) : undefined);
  /** The number beside People and Systems, while nothing there needs anybody. @param {string} id */
  const countOf = (id) => (id === "people" ? view?.users?.length : id === "systems" ? view?.households.length : undefined);

  /** @type {HTMLDivElement} */
  let backdropRoot;
  onMount(() => {
    let teardown = () => {};
    const stop = s.start({
      fixtures: Boolean(data?.fixtures),
      first: (screen) => {
        /* #1442: a failed mail read and a failed read of the people are passed
           on as unknown, never as "" or a crew of nobody. */
        teardown = mountStation(backdropRoot, {
          seed: data?.fixtures ? seedFromWorkspace(screen.primary ?? "") : rollSeed(),
          galaxy: galaxyOf({ households: screen.households, activeHouseholdId: screen.primary }, screen.today),
          primary: screen.primary,
          facts: {
            domain: screen.relay?.find(([label]) => label === "collection domain")?.[1] ?? null,
            systems: screen.households.length, crew: screen.users ? screen.users.length : null,
          },
        }) ?? teardown;
      },
    });
    return () => {
      stop();
      teardown();
    };
  });
  $effect(() => { if (s.pocket !== null) s.follow(); });
</script>

<svelte:head><title>Orbit — administration</title></svelte:head>

<div class="mission-page">
  <div class="station-backdrop" bind:this={backdropRoot} aria-hidden="true"></div>
  <PageSky stars={false} />
  <Chrome user={view?.user ?? s.confirmedUser ?? data.user} current="administration" household={view?.household} />

  {#if s.pocket}
    <Pocket />
  {:else}
    <main class="ad-page" data-administration="desk">
      {#if s.nothing}
        <NothingRead />
      {:else}
        <h1 id="ad-title" tabindex="-1">Administration</h1>
        {#if view}
          <p class="ad-sub"><span class="ad-dot" class:ad-bad={worstOf(s.needs) === "bad"} class:ad-warn={worstOf(s.needs) === "warn"}></span>{statusLine(s.needs)}</p>
          <div class="ad-split">
            <nav class="ad-nav ad-card" aria-label="Administration">
              {#each SECTIONS as { id, title } (id)}
                {@const mark = markOf(s.needs, id)}
                <button class="ad-tab" id={`ad-nav-${id}`} type="button" aria-current={section === id} onclick={() => s.go(id)}>
                  <Icon name={id} />{title}
                  {#if mark}<span class="ad-dot" class:ad-bad={mark === "bad"} class:ad-warn={mark === "warn"} role="img" aria-label="needs you"></span>
                  {:else if countOf(id) !== undefined}<span class="ad-n">{countOf(id)}</span>{/if}
                </button>
              {/each}
            </nav>
            <div>
              <NeedsYou {section} />
              {#key section}
                <div class={person ? "ad-duo" : "ad-solo"}>
                  <Section {section} />
                  {#if person}{#key person.id}<PersonCard {person} />{/key}{/if}
                </div>
              {/key}
            </div>
          </div>
        {/if}
      {/if}
    </main>
  {/if}
</div>
