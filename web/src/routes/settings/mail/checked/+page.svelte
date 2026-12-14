<script>
  import { onMount } from "svelte";
  import Grain from "$lib/Grain.svelte";
  import Dawn from "$lib/flight/Dawn.svelte";
  import RingCard from "$lib/flight/RingCard.svelte";
  import { showForm } from "$lib/flight/show-form.js";
  import { signOut } from "$lib/data/workspace.js";
  import "$lib/ringcard.css";
  import "$lib/flight/flight.css";
  import "../../../approve/[token]/approve.css";
  import "$lib/flight/door-phone.css";
  import "./check.css";

  /**
   * THE CHECK'S LANDING (#2077; design/v19/check-landing/round-1, direction V,
   * ratified by the owner, 53).
   *
   * The link in a sending-address check mail lands here, on the approve link's
   * own surface: the dawn, the ring, one card in it. A link from an Orbit mail
   * always opens the same kind of place. Each outcome is one heading, one
   * sentence and one way on.
   *
   * WHAT THE NOT-VALID SCREEN NEVER SAYS (53b): which reason applied, the
   * address, or any other member. It says who is signed in instead, and offers
   * the way out, so a reader signed in as the wrong person sees it for
   * themselves while Orbit confirms nothing about the link.
   *
   * @type {{ data: {
   *   state: "checked" | "invalid",
   *   address: string | null,
   *   released: number,
   *   displayName: string,
   * } }}
   */
  let { data } = $props();

  onMount(showForm);

  const checked = $derived(data.state === "checked" && Boolean(data.address));
  const released = $derived(Number.isInteger(data.released) && data.released > 0 ? data.released : 0);
  const heading = $derived(checked ? "Checked" : "This link is no longer any good");
  const note = $derived(
    released === 1
      ? "The message that was waiting on this check can be added now."
      : released > 1
        ? `The ${released} messages that were waiting on this check can be added now.`
        : "Mail you send from this address now goes into your Orbit.",
  );
  const firstName = $derived(data.displayName.trim().split(/\s+/u)[0] ?? "");

  let leaving = $state(false);

  /** The invitation landing's way out: end the session, then the goodbye. */
  async function leave() {
    if (leaving) return;
    leaving = true;
    try {
      const providerLogout = await signOut();
      location.replace(providerLogout ?? "/logout");
    } catch {
      location.replace("/logout");
    }
  }
</script>

<svelte:head>
  <title>Orbit — checking a sending address</title>
</svelte:head>

<main class="ringcard">
  <div class="signin-stage" aria-hidden="true"></div>
  <Dawn shown={true} heading={false} />
  <Grain slope={0.08} />
  <RingCard stroke="pocketstroke" />

  <div id="formlayer">
    <div class="card approve check" aria-label={heading}>
      <!-- The screen's one heading is the card's own: the outcome it names. -->
      <h1 class="approve-head ask">{heading}</h1>

      {#if checked}
        <ul class="approve-facts"><li><b>{data.address}</b></li></ul>
        <p class="note">{note}</p>
        {#if released > 0}
          <a class="act" href="/inbox">Open inbox</a>
          <p class="check-who"><a class="quietline" href="/settings#mail">mail settings</a></p>
        {:else}
          <a class="act" href="/settings#mail">Mail settings</a>
        {/if}
      {:else}
        <p class="note">It has been used already, it has expired, or its address is off your list. Mail settings shows where each one stands.</p>
        <a class="act" href="/settings#mail">Mail settings</a>
        <p class="check-who">
          {#if firstName}<span>signed in as {data.displayName}</span>{/if}
          <span class="quietline check-out">not {firstName || "you"}? <button type="button" disabled={leaving}
            onclick={leave}>sign out</button></span>
        </p>
      {/if}
    </div>
  </div>
</main>
