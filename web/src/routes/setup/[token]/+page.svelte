<script>
  import { onMount, tick } from "svelte";
  import Grain from "$lib/Grain.svelte";
  import Dawn from "$lib/flight/Dawn.svelte";
  import { showForm } from "$lib/flight/show-form.js";
  import DeadLink from "$lib/flight/DeadLink.svelte";
  import Identity from "$lib/flight/Identity.svelte";
  import { markLaunch } from "$lib/flight/arrival.js";
  import RingCard from "$lib/flight/RingCard.svelte";
  import { cardMessageFor, passwordHelpOf, renewStepAddress } from "$lib/flight/door-state.js";
  import { headingTakesFocus } from "$lib/flight/ring-closes.js";
  import { STAGED_PAGE_TIMEOUT_MS } from "$lib/data/staged-page.js";
  import "$lib/ringcard.css";
  import "$lib/flight/flight.css";
  import "$lib/flight/door-phone.css";

  /**
   * CHOOSING A PASSWORD (#914, plan §2.7 — the card's fourth mode).
   *
   * The owner's 2026-09-09 composition ruling: "the same card in a fourth
   * mode (password, password again) — shape of `web/src/routes/invite/
   * [token]/`". So this is the door's own surface — the dawn, the ring, the
   * card — rather than a form on a page, because it IS a way in: the reader
   * ends this screen signed in, exactly as they would ending the sign-in card.
   *
   * WHAT THIS SCREEN NEVER SAYS. Whose link it is: not the name, not the
   * address, not whether the account already had a password. A setup link
   * that reaches the wrong hands must tell them nothing they did not already
   * have — the same rule `/invite/[token]` follows, for the same reason. And
   * not why a link no longer works: the engine gives one answer for every
   * reason, and one card shows it, whether the link was dead on opening (the
   * page's load asked) or died under an open form (#2172).
   *
   * The chrome is off from the first frame (`showform`, set before the paint
   * that lights the sky), because there is no gate on this screen to hide
   * later: nobody arrives here to press Sign in.
   */
  /** @type {{ data: { token: string, live?: boolean, canReset?: boolean } }} */
  let { data } = $props();

  let password = $state("");
  let again = $state("");
  let busy = $state(false);
  let message = $state("");
  /* The link died after the page was opened, and whether a new one can be
     mailed, read at that moment. */
  let died = $state(false);
  let canResetNow = $state(false);
  const dead = $derived(died || data.live === false);
  const canReset = $derived(died ? canResetNow : data.canReset === true);

  onMount(showForm);

  /** Whether this Orbit can mail a new link. No readable answer in time is a no. */
  async function canMailALink() {
    try {
      const response = await fetch("/api/auth/availability", {
        cache: "no-store", credentials: "same-origin", signal: AbortSignal.timeout(STAGED_PAGE_TIMEOUT_MS),
      });
      return response.ok && passwordHelpOf(await response.json()) === "mail";
    } catch {
      return false;
    }
  }

  /**
   * Spends the link. Same-origin with no CSRF token, because there is no
   * session to derive one from — the token in the body is the whole
   * authorisation and the route asserts same-origin instead.
   *
   * On success the browser is already signed in as whoever the token named,
   * so it goes to the front door and the ratified landing plays: the arrival
   * decides home, the create card or the newcomer's climb, exactly as it does
   * after any other way in.
   */
  async function submit() {
    if (busy) return;
    busy = true;
    message = "";
    try {
      const response = await fetch("/api/auth/local/setup", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: data.token, password }),
      });
      if (response.ok) {
        password = "";
        again = "";
        /* Saved, but a refusal marked the account again in between (#1881):
           no session came with it, only the hold, so the way on is the
           door's renew step rather than a front door that would turn this
           reader away. */
        /** @type {{ state?: string, refusedAt?: string } | null} */
        let saved = null;
        try {
          saved = await response.json();
        } catch {
          saved = null;
        }
        if (saved?.state === "password_change_required") {
          location.assign(renewStepAddress(saved.refusedAt, "/"));
          return;
        }
        markLaunch();
        location.href = "/";
        return;
      }
      /* The envelope `authErrorResponse` writes is `{ error: { code, message } }`;
         only the code is read, never the message. */
      let code;
      try {
        code = (await response.json())?.error?.code;
      } catch {
        code = undefined;
      }
      if (code === "setup_token_invalid") {
        password = "";
        again = "";
        canResetNow = await canMailALink();
        died = true;
        await tick();
        headingTakesFocus();
        return;
      }
      message = cardMessageFor(code);
    } catch {
      message = cardMessageFor(undefined);
    } finally {
      busy = false;
    }
  }
</script>

<svelte:head>
  <title>{dead ? "Orbit — this link doesn’t work any more" : "Orbit — choose a password"}</title>
</svelte:head>

<main class="ringcard">
  <!-- One landmark, one heading. The visible title is carried by the card's
       own labels, so the heading names the screen for a reader who cannot see
       it rather than repeating text already on it — the arrival's own rule.
       The dead card's own heading is seen, so there it is the h1. -->
  {#if !dead}<h1 class="sr-only">Choose a password for your Orbit account</h1>{/if}

  <div class="signin-stage" aria-hidden="true"></div>
  <Dawn shown={true} heading={false} />
  <Grain slope={0.08} />

  <RingCard />
  {#if dead}
    <DeadLink {canReset} />
  {:else}
    <Identity mode="setup" bind:password bind:again {busy} {message} onsubmit={submit} />
  {/if}
</main>
