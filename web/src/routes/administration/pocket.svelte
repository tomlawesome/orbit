<script>
  /*
   * Administration on a phone (#2131): the list of sections with what each has
   * to say for itself, a page for the one that is open, and a page for a
   * person. The page and its state are ./+page.svelte's.
   */
  import Icon from "./Icon.svelte";
  import NeedsYou from "./NeedsYou.svelte";
  import NothingRead from "./NothingRead.svelte";
  import PersonCard from "./PersonCard.svelte";
  import Section from "./Section.svelte";
  import { SECTIONS, markOf, statusLine, summaryOf, worstOf } from "./problems.js";
  import { useScreen } from "./screen.svelte.js";
  import "./pocket.css";

  const s = useScreen();
  const view = $derived(s.view);
  const person = $derived(s.section === "people" ? view?.users?.find((one) => one.id === s.at.person) : undefined);
</script>

<main class="ad-page" data-administration="phone">
  {#if s.nothing}
    <NothingRead />
  {:else if view && s.section}
    <button class="ad-back" type="button" onclick={s.back}>‹ {person ? "People" : "Administration"}</button>
    {#if person}
      <PersonCard {person} />
    {:else}
      {#key s.section}<Section section={s.section} />{/key}
    {/if}
  {:else}
    <h1 id="ad-title" tabindex="-1">Administration</h1>
    {#if view}
      <p class="ad-sub"><span class="ad-dot" class:ad-bad={worstOf(s.needs) === "bad"} class:ad-warn={worstOf(s.needs) === "warn"}></span>{statusLine(s.needs)}</p>
      <NeedsYou section={null} />
      <nav class="ad-nav ad-card" aria-label="Administration">
        {#each SECTIONS as { id, title } (id)}
          {@const mark = markOf(s.needs, id)}
          <button class="ad-row" id={`ad-nav-${id}`} type="button" onclick={() => s.go(id)}>
            <Icon name={id} /><span class="ad-t"><b>{title}</b><span>{summaryOf(view, id, { retried: s.retried, recoverable: s.recoverable })}</span></span>
            {#if mark}<span class="ad-dot" class:ad-bad={mark === "bad"} class:ad-warn={mark === "warn"} aria-hidden="true"></span>{/if}<Icon name="chevron" />
          </button>
        {/each}
      </nav>
    {/if}
  {/if}
</main>
