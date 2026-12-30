<script>
  import { onMount, tick } from "svelte";
  import Grain from "$lib/Grain.svelte";
  import { image } from "$lib/door-host.js";
  import Dawn from "./Dawn.svelte";
  import Claim from "./Claim.svelte";
  import Identity from "./Identity.svelte";
  import Forgot from "./Forgot.svelte";
  import Waiting from "./Waiting.svelte";
  import { clearLaunch, markLaunch } from "./arrival.js";
  import { fetchFlightAhead } from "./fetch-ahead.js";
  import { isFirstVisit } from "./door-seen.js";
  import { checkDoorLine } from "./check-door.js";
  import {
    APPROVAL_BACKSTOP_MS, CLAIM, RENEW_HOLD_MS, DOOR, LOCAL, LOCKED, STARTING, STARTING_BACKSTOP_MS, STARTING_POLL_MS, UNREACHED,
    applyStartingBackstop, availabilityOf, cardMessageFor, claimFromHash, doorMessageFor,
    doorModeOf, nextDoorState, passwordHelpOf, phaseOf, readinessOf,
  } from "./door-state.js";
  import { headingTakesFocus } from "./ring-closes.js";
  import { STAGED_PAGE_TIMEOUT_MS } from "$lib/data/staged-page.js";
  import RingCard from "./RingCard.svelte";
  import "$lib/ringcard.css";
  import { prefersReducedMotion } from "$lib/motion.js";
  import "./flight.css";
  import "./door-phone.css";

  /**
   * THE SIGN-IN (#410, §15).
   *
   * The owner ratified the login/logout flight verbatim on 2026-08-16 —
   * "nothing short of amazing... Ship these in that exact form" — and ruled in
   * the same breath that they are NOT first-run dressing: they ship as THE
   * login and logout screens for every user, every time; first-run just
   * happens to use them. So this screen is design/v19/first-run.html's login
   * layer, drawn as it draws it: the dawn limb, and — since the owner's
   * 2026-08-17 correction, applied to sheet and app together — the 2026-08-14
   * lockup on top of it: the ring large and centred, `orbit` inside it, the
   * small gold pill inside the ring beneath the word, and no ribbon and no
   * footer anywhere on the screen.
   *
   * THE HONEST DEVIATION, stated where it happens. The mockup's flight runs
   * unbroken from this button. Pressing it in the product leaves Orbit for the
   * identity provider, so the journey is cut at the departure and nowhere
   * else: the gate flashes as it does on orbit-site's door (at the press) and
   * this page hands over to /api/auth/login at once (#1222, owner 2026-10-07:
   * no waiting gap — it used to flash at 420 ms and leave at 900 ms). The climb itself, whole and
   * unaltered, plays on the authenticated return (see Flight.svelte and the
   * launch overlay on /home). A one-shot marker written here and consumed
   * there is what tells the landing that a genuine sign-in just happened; see
   * arrival.js for why that is honest and why it cannot replay.
   */
  let {
    /*
     * WHERE THE JOURNEY LANDS. The front door is the arrival's switchboard
     * (#410, §15: "first-run sits ON TOP of the login screen, not its own
     * page"), so a reader coming back from the identity provider comes back
     * to "/" and it decides what they are looking at: home, the create card,
     * or the newcomer's climb. /login hands the same decision on by returning
     * to the same address.
     */
    returnTo = "/",
    /*
     * THE ONE DIFFERENCE THE CREATE PATH HAS (§15, fourth pass, verbatim):
     * "the orbit logo and text reappear and we run the login intro, the only
     * tweak being this time there's no login button as we already passed it."
     * So the identity-provider button — and only that — can be left off,
     * while the dawn, the lockup and the first light stay exactly as ratified.
     */
    gate = true,
    /*
     * The dawn holds itself up on this screen, because this screen IS the
     * dawn. When a flight is about to lift off it, the body class takes the
     * visibility over instead, so the ascent's `release` beat at 430ms has
     * something to release.
     */
    dawnShown = true,
    /* One <title> per document: the arrival's stages stand on this surface, so
       they name it rather than adding a second one. */
    title = "Orbit — sign in",
    /* The door's wordmark is the screen's <h1> unless the page standing on it
       has its own (the arrival's stages do: `title` above is theirs). */
    heading = true,
  } = $props();

  let leaving = false;
  /** @type {import('./Dawn.svelte').default | null} */
  let dawnView = $state(null);

  const reduced = () => prefersReducedMotion();

  /*
   * THE THREE STATES WHERE THE DOOR CANNOT OPEN (#788, design/v19/
   * signin-states/round-1/, direction C, owner-ratified 2026-09-06).
   *
   * Default optimistic: the door's own `data-state` starts (and, for a
   * healthy instance, stays) unset — the ordinary button, unchanged from
   * before this issue — so a healthy sign-in shows nothing different at all,
   * and the very first paint (this route is prerendered, static HTML with no
   * JS run yet) is always the door. Only once a check answers with a real
   * problem does `onMount` below set `data-state` at all.
   *
   * The button itself stays in the markup throughout (`{#if gate}`, as
   * before this issue) — flight.css hides `.gate-wrap` by `data-state`,
   * exactly as the ratified sheet does, rather than this component removing
   * and re-inserting the button. That is what lets its ratified 3.6s-delayed
   * entrance replay correctly on recovery: a freshly inserted element has no
   * "before" style to transition from, but a `display:none` element coming
   * back already does. `display:none` still meets the round-1 README's
   * accessibility bar ("not rendered... not merely hidden"): unlike
   * `opacity:0` or `visibility:hidden`, it drops the button from both the
   * layout and the accessibility tree, so it is not reachable by keyboard or
   * screen reader while sign-in is unavailable.
   */
  let statePrimary = $state("");
  let stateSub = $state("");

  /*
   * THE OPEN DOOR'S THREE FACES, AND THE CARD THAT STANDS IN THE RING
   * (#914, plan §2.7, ADR-0022 §1–§2, ADR-0023 §1). Composition ruled by the
   * owner on 2026-09-09; see design/owner-decisions.md.
   *
   * Nothing here can reach the three states above. `card` is only ever set
   * once `nextDoorState` has already answered DOOR, so an instance that is
   * still booting, misconfigured or broken shows exactly what #788 ratified
   * and no card at all — which is also why a claim card can never be a
   * screen a reader reaches by an instance being unwell.
   *
   * `card` is the empty string for the ratified door and otherwise names the
   * card: "claim", "create", "signin", "ask", "sent", "waiting" or "renew". The empty default matters as much as the
   * others: this route is prerendered static HTML, so the very first paint is
   * always the door, and a card only ever arrives once the server has said so.
   */
  let card = $state("");
  /** Set once mounted: with it the card wrapper names the card shown
      (`data-card-ready`), so a spec waits on the card, not on time (#1964). */
  let hydrated = $state(false);
  /** Whether the quiet "local login" line stands under the gate (mixed mode). */
  let localLine = $state(false);

  /*
   * OPENED BY A SENDING-ADDRESS CHECK LINK, SIGNED OUT (#2077; check-landing
   * round 1, direction V). The verify route sends the reader here with the
   * link as `returnTo`, and the open door says why it is in the way: one line
   * in its status region, under the gate (in mixed mode "local login" follows
   * it). Only for that `returnTo`; any other door is unchanged. Opening the
   * link signed out spends nothing; after sign-in the check runs and lands.
   */
  const doorLine = $derived(checkDoorLine(returnTo, gate, card));
  $effect(() => {
    document.body.classList.toggle("forcheck", Boolean(doorLine));
    return () => document.body.classList.remove("forcheck");
  });

  /** Whether an identity provider is configured, for the create card's one line. */
  let providerOffered = $state(false);
  /** What the sign-in card offers for a forgotten password, and whom it names (#2172). */
  let passwordHelp = $state(/** @type {"mail" | "administrator" | null} */ (null));
  let contactAddress = $state("");
  /** The address the last reset request was sent with. Kept on this page only:
      never in the address bar, in storage or in a log (ADR-0055 §9). */
  let sentTo = $state("");
  let busy = $state(false);
  /** Orbit's own words for a refusal — never the server's. */
  let message = $state("");

  /*
   * THE SECOND SCREEN (#1033, ADR-0027 §1, §4). A correct password no longer
   * ends the journey: the server answers with a pending sign-in, this card
   * becomes "waiting", and the tab holds until somebody reading the emailed
   * link approves it. Nothing about the dawn, the ring or the launch's timings
   * moves -- the same `markLaunch()` fires at the same beat, just later, when
   * the session actually arrives.
   */
  /** "waiting" while nobody has answered; "denied" and "lapsed" are ends. */
  let pendingState = $state(/** @type {"waiting" | "denied" | "lapsed"} */ ("waiting"));
  /** Epoch ms when another mail may be asked for (ADR-0027 §8's minute). */
  let canResendAt = $state(0);
  /** ADR-0027 §8's fifth send in an hour: read the mail we already sent. */
  let limited = $state(false);
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let approvalTimer;
  /** Set by the component's own teardown, so a poll in flight lands nowhere. */
  let approvalStopped = false;
  /** Epoch ms after which the approval poll gives up (#1151 W1-R1), the same
      kind of backstop the STARTING poll already keeps — read once when the
      waiting card goes up. */
  let approvalDeadlineAt = 0;
  /** Consecutive unreadable rounds (a non-ok response or a failing fetch),
      so an outage backs the poll off instead of hammering it every 2s. */
  let approvalFailures = 0;

  let claimCode = $state("");
  let email = $state("");
  let displayName = $state("");
  let password = $state("");
  let again = $state("");

  /*
   * THE NEW-PASSWORD STEP (#1881, design/v19/password-after-refusal/round-1/,
   * direction R, owner verdict 2026-11-17). A sign-in whose password somebody
   * refused gets no session: the server hands this browser a change-password
   * hold instead, and the card in the ring becomes the setup card's two fields
   * with one sentence saying when the refusal was. Saving is the launch.
   */
  /** The refusal's moment in the mail's words, or null. */
  let refusedAt = $state(/** @type {string | null} */ (null));
  /** The hold ran out before a password was saved. */
  let renewLapsed = $state(false);
  /** The password is saved but no session came with it (#1901): the route
      answered `sign_in_again`. The server no longer answers a retry with
      `password_change_saved` (#1943 SEC-H3: it answers lapsed); the branch
      that reads it stays for a page still open across an update.
      The card says so and offers the fresh door, as the lapsed card does. */
  let renewSaved = $state(false);
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let renewTimer;
  /** The error code of the last refused POST, for the one refusal that
      changes the card rather than its line (`password_change_lapsed`). */
  let lastCode = /** @type {unknown} */ (undefined);

  /**
   * Raises or drops the card layer. `showform` is the same class the arrival
   * uses for the create-system card, and deliberately so: ringcard.css keys
   * the ring's entrance, the card layer's fade and the disappearance of the
   * login chrome off it, and two names for one state would be two states.
   *
   * SHARED CLASS, SO ONLY WHAT THIS COMPONENT RAISED IS EVER DROPPED. On the
   * front door this component is a CHILD of the arrival, which raises the
   * same class for the create-system card (`enterCreate`) — and the two do
   * not run in a fixed order: the arrival raises it when the workspace read
   * answers, this component decides when the availability read does. Written
   * as a plain toggle, whichever lost the race took the other's card off the
   * screen; the fidelity gate caught it as the create card vanishing behind
   * a login it had already replaced. Add-only unless we are the one holding
   * it up.
   */
  let raised = false;
  /** @param {boolean} on */
  function showCard(on) {
    if (on) {
      /* the ring a card opens from is the door's own, as the site sizes it:
         its diameter is .72 of the glyph and its top edge is where the glyph's
         centre less its radius falls. Seeded as custom properties for
         door-phone.css's @starting-style, so the card's ring travels from the
         bare ring, not from a station it no longer has (#1253) */
      const glyph = document.querySelector("#login-glyph svg");
      if (glyph) {
        const r = glyph.getBoundingClientRect();
        if (r.width > 0) {
          const ring = r.width * 0.72;
          const root = document.documentElement.style;
          root.setProperty("--door-from-ring", `${ring.toFixed(2)}px`);
          root.setProperty("--door-from-top", `${(r.top + r.height / 2 - ring / 2).toFixed(2)}px`);
        }
      }
      raised = true;
      document.body.classList.add("showform");
    } else if (raised) {
      raised = false;
      document.body.classList.remove("showform");
      document.documentElement.style.removeProperty("--door-from-ring");
      document.documentElement.style.removeProperty("--door-from-top");
    }
  }

  /**
   * POSTs a card's answers and reports back in Orbit's own words.
   *
   * Same-origin and no CSRF token, because none of these routes has a
   * session to derive one from: they assert same-origin instead, which is the
   * boundary that applies to a signed-out write (see each route's own note).
   *
   * A response that is not JSON, or no response at all, is a refusal like any
   * other — `cardMessageFor(undefined)` is the generic line — so a proxy
   * returning an HTML error page can no more put its own text on this screen
   * than a hostile body can.
   *
   * Answers the parsed body on success -- `{}` when there is nothing readable
   * in it -- and `null` on any refusal, so a caller can still write
   * `if (await present(...))` and a caller that needs what came back (the
   * sign-in card, since #1033: a correct password answers with a PENDING
   * sign-in rather than a session) can read it without a second request.
   *
   * @param {string} url
   * @param {Record<string, string>} body
   * @param {AbortSignal} [signal] when to give up; a request without one waits
   * @returns {Promise<Record<string, any> | null>} the answer, or null if it did not work
   */
  async function present(url, body, signal) {
    busy = true;
    message = "";
    try {
      const response = await fetch(url, {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal,
      });
      if (response.ok) {
        try {
          return (await response.json()) ?? {};
        } catch {
          return {};
        }
      }
      /* The envelope `authErrorResponse` writes is `{ error: { code, message } }`;
         only the code is read, never the message. */
      let code;
      try {
        code = (await response.json())?.error?.code;
      } catch {
        code = undefined;
      }
      lastCode = code;
      message = cardMessageFor(code);
      return null;
    } catch {
      lastCode = undefined;
      message = cardMessageFor(undefined);
      return null;
    } finally {
      busy = false;
    }
  }

  /** The claim, and the create card it reveals (ADR-0022 §2). */
  async function submitClaim() {
    if (busy || !claimCode.trim()) return;
    if (await present("/api/auth/bootstrap/claim", { claim: claimCode.trim() })) {
      /* The code is spent the moment it is accepted: it never goes back into
         a field, and the cookie the route minted is what the next request
         carries. */
      claimCode = "";
      card = "create";
    }
  }

  /** The first administrator (ADR-0022 §2). Lands on the arrival, signed in,
   *  where the create-system card is waiting — the ratified first-run journey,
   *  entered exactly as an identity provider's callback enters it. */
  async function submitCreate() {
    if (busy) return;
    fetchFlightAhead({ hurry: true });
    if (await present("/api/auth/bootstrap/local", { email, displayName, password })) {
      password = "";
      markLaunch();
      location.href = "/";
    }
  }

  /**
   * Local sign-in (ADR-0023 §4, ADR-0027 §1). Lands wherever the door was
   * asked for -- once the emailed approval has come back.
   *
   * Two answers now. An instance with no mail relay has no second factor to
   * apply (ADR-0027 §2) and signs the reader straight in, exactly as before.
   * Every other instance answers with a pending sign-in, and this card gives
   * way to the waiting one. The password is cleared either way, the moment it
   * has been spent.
   */
  async function submitSignIn() {
    if (busy) return;
    fetchFlightAhead({ hurry: true });
    const answer = await present("/api/auth/local/login", { email, password });
    if (!answer) return;
    password = "";
    if (answer.pending) {
      waitForApproval(answer.pending);
      return;
    }
    /* No factor here, so a marked password is refused outright
       (password_recovery_required, #1881 review) and lands in `present`'s
       message: there is no verified channel to renew it through. */
    markLaunch();
    location.href = returnTo;
  }

  /** Raises the waiting card and starts asking. @param {Record<string, any>} pending */
  function waitForApproval(pending) {
    message = "";
    pendingState = "waiting";
    limited = pending.limited === true;
    canResendAt = Date.parse(pending.canResendAt) || 0;
    card = "waiting";
    showCard(true);
    approvalFailures = 0;
    approvalDeadlineAt = Date.now() + APPROVAL_BACKSTOP_MS;
    askAgain();
  }

  /**
   * One round of "has anybody answered yet", every two seconds while
   * healthy.
   *
   * The claim cookie the sign-in route handed this browser is the whole of the
   * request: nothing is sent in the body, and a tab without that cookie gets
   * `unknown` however long it asks (ADR-0027 §4, build ruling 2026-09-18).
   *
   * An unreadable answer is not an end -- a proxy hiccup must not throw a
   * reader out of a sign-in that is still perfectly live -- so only the
   * server's own three words stop the loop on their own account. But an
   * unreadable answer backs the poll off (#1151 W1-R1) instead of hammering
   * an outage every 2s, and either way the poll gives up once
   * `approvalDeadlineAt` passes, the same kind of backstop the STARTING poll
   * already keeps (door-state.js's `applyStartingBackstop`) -- surfaced as
   * the waiting card's own "lapsed" words, not a silent stop.
   */
  function askAgain() {
    if (approvalStopped) return;
    if (Date.now() >= approvalDeadlineAt) {
      pendingState = "lapsed";
      return;
    }
    const delay = Math.min(2000 * 2 ** approvalFailures, 16_000);
    approvalTimer = setTimeout(async () => {
      if (approvalStopped) return;
      let answer = null;
      try {
        const response = await fetch("/api/auth/local/login/pending", {
          method: "POST",
          credentials: "same-origin",
          cache: "no-store",
          headers: { "content-type": "application/json" },
          body: "{}",
        });
        answer = response.ok ? await response.json() : null;
      } catch {
        answer = null;
      }
      if (approvalStopped) return;
      if (answer?.state === "approved") {
        /* The session is already in this browser's cookie jar: the poll route
           minted it for THIS tab and nobody else. The ratified launch plays
           from here exactly as it does after any other way in. */
        fetchFlightAhead({ hurry: true });
        markLaunch();
        location.href = returnTo;
        return;
      }
      if (answer?.state === "password_change_required") {
        /* Approved, but the password is marked: no session came with this
           answer, only the hold, which runs ten minutes from now (#1881). */
        chooseNewPassword(answer.refusedAt, Date.now() + RENEW_HOLD_MS);
        return;
      }
      if (answer?.state === "denied") {
        pendingState = "denied";
        return;
      }
      if (answer?.state === "unknown") {
        pendingState = "lapsed";
        return;
      }
      approvalFailures = answer === null ? approvalFailures + 1 : 0;
      askAgain();
    }, delay);
  }

  /** "Send it again", inside ADR-0027 §8's limits, which the server keeps.
   *  #1151 W1-Q5: this used to re-implement present()'s own
   *  busy/message/fetch/error scaffolding by hand (and, on a non-ok
   *  response, always fell back to the generic cardMessageFor(undefined)
   *  rather than present()'s own reading of the error code) — reusing it
   *  here means a future revision of present()'s refusal wording answers
   *  this card too, not just the three that already call it. */
  async function resendApproval() {
    if (busy) return;
    const answer = await present("/api/auth/local/login/resend", {});
    if (!answer) return;
    if (answer.state === "limited") limited = true;
    else if (answer.state === "unknown") pendingState = "lapsed";
    else canResendAt = Date.parse(answer.canResendAt) || 0;
  }

  /**
   * Puts the new-password card in the ring (#1881): it takes the place of
   * whatever card stood there -- the waiting card, the sign-in card, or on a
   * provider's return the bare door -- and lapses by itself when the hold
   * does, rather than waiting for a press to be told.
   *
   * @param {unknown} refusedAtIso the newest refusal, ISO 8601
   * @param {number} lapsesAt epoch ms
   */
  function chooseNewPassword(refusedAtIso, lapsesAt) {
    message = "";
    password = "";
    again = "";
    refusedAt = typeof refusedAtIso === "string" ? refusedAtIso : null;
    renewLapsed = false;
    renewSaved = false;
    card = "renew";
    showCard(true);
    clearTimeout(renewTimer);
    renewTimer = setTimeout(() => { renewLapsed = true; message = ""; }, Math.max(0, lapsesAt - Date.now()));
  }

  /** Saves the new password; saving is the launch (#1881). */
  async function submitNewPassword() {
    if (busy || renewLapsed || renewSaved) return;
    fetchFlightAhead({ hurry: true });
    const answer = await present("/api/auth/local/login/new-password", { password, passwordAgain: again });
    if (answer?.state === "password_change_required") {
      /* Saved, but a refusal re-marked the account before the session was
         minted (#1901): a fresh hold, ten minutes from now, as the pending
         poll's own answer starts one. */
      chooseNewPassword(answer.refusedAt, Date.now() + RENEW_HOLD_MS);
      return;
    }
    if (answer?.state === "sign_in_again" || (!answer && lastCode === "password_change_saved")) {
      clearTimeout(renewTimer);
      password = "";
      again = "";
      message = "";
      renewSaved = true;
      return;
    }
    if (answer) {
      clearTimeout(renewTimer);
      password = "";
      again = "";
      markLaunch();
      location.href = returnTo;
      return;
    }
    if (lastCode === "password_change_lapsed") {
      renewLapsed = true;
      message = "";
    }
  }

  /** The lapsed card's quiet line: back to the door, fresh. */
  function signInAgain() {
    location.assign("/login");
  }

  /** Mixed mode's quiet line: the same card, opened rather than offered. */
  function openLocal() {
    message = "";
    card = "signin";
    showCard(true);
  }

  /** Puts one of the forgotten-password cards, or the sign-in card, in the place
   *  of the card that was pressed. The password and any refusal stay behind; the
   *  address goes with the reader. @param {"ask" | "sent" | "signin"} next */
  async function turnTo(next) {
    password = "";
    message = "";
    card = next;
    await tick();
    headingTakesFocus();
  }

  /** Asks for a link (#2172). The server gives every address the same answer,
   *  so there is one Sent card, and one line for anything else. */
  async function submitForgot() {
    const address = email.trim();
    if (busy || !address) return;
    if (await present("/api/auth/local/reset", { email: address }, AbortSignal.timeout(STAGED_PAGE_TIMEOUT_MS))) {
      sentTo = address;
      await turnTo("sent");
    } else message = cardMessageFor(undefined);
  }

  /** The sign-in card's one provider line, on a mixed door (#1278): the
   *  gate's own way out, launch marker and all, so the arrival flies. */
  function toProviderFromSignIn() {
    markLaunch();
    location.href = `/api/auth/login?returnTo=${encodeURIComponent(returnTo)}`;
  }

  /** The create card's one provider line — the claim cookie authorises the
   *  bootstrap sign-in, exactly as the claim endpoint's own note describes. */
  function toProvider() {
    location.href = `/api/auth/login?returnTo=${encodeURIComponent("/")}`;
  }

  /** Fetches JSON, answering `UNREACHED` when the fetch itself is refused
   *  (nothing answered, #1978) and `null` for an answer that cannot be
   *  trusted — a response that is not JSON at all. Never throws.
   *  @param {string} url */
  async function fetchJson(url) {
    let response;
    try {
      response = await fetch(url, { cache: "no-store", credentials: "same-origin" });
    } catch {
      return UNREACHED;
    }
    try {
      return await response.json();
    } catch {
      return null;
    }
  }

  /** One round of both checks (#788, #869): availability first, since its
   *  `phase` field is what decides whether there is any point asking
   *  readiness at all — `phase: "starting"` is `STARTING` regardless of
   *  what `/api/health` would say, so a booting instance costs one request,
   *  not two. Readiness is only fetched once `phase` says boot is done and
   *  a degraded or unreadable answer becomes a fault worth failing on. */
  async function checkOnce() {
    const availabilityBody = await fetchJson("/api/auth/availability");
    const phase = availabilityBody === UNREACHED ? UNREACHED : phaseOf(availabilityBody);
    const availability = availabilityOf(availabilityBody);
    const readiness = phase === "running" ? readinessOf(await fetchJson("/api/health")) : null;
    return {
      state: nextDoorState({ phase, readiness, availability }),
      contactAddress: availability?.contactAddress ?? null,
      /* Read off the same body, and acted on only when the state is DOOR
         (#914): which face an OPEN door wears is a different question from
         whether it may open, and `doorModeOf` answers only the first. */
      face: doorModeOf(availabilityBody),
      body: availabilityBody,
    };
  }

  onMount(() => {
    hydrated = true;
    /* A marker left over from an abandoned sign-in must never fire later. */
    clearLaunch();

    /*
     * THE CODE OUT OF THE ADDRESS BAR, FIRST (ADR-0022 §1).
     *
     * Before anything is asked of the server and before a frame is drawn with
     * it on screen: an operator who followed the link in the container's log
     * is holding a one-use secret in their address bar, and a fragment is
     * kept there by every bookmark, screenshot and back button. `replaceState`
     * rewrites the entry in place, so there is no history step carrying it
     * either — and the fragment never reached a server to begin with, which
     * is why the notice puts the code there rather than in a query string.
     * The entry keeps its own state: SvelteKit finds its place in it, and
     * Back and Forward break without it (#2172).
     *
     * The code is held in a local, not in `claimCode`, until the door knows
     * the instance is actually unclaimed: filling a field on a claimed
     * instance would put a secret back on a screen it has no business on.
     */
    const linkClaim = claimFromHash(location.hash);
    if (linkClaim) history.replaceState(history.state, "", location.pathname + location.search);

    /* A provider sign-in for a marked account comes back here with the hold
       already in its cookie (#1881): `password=new`, and the refusal's moment
       for the card. A dead setup link's "send me a new one" comes with
       `password=forgot` (#2172). All are taken out of the address bar before
       anything is drawn, so a reload or a bookmark is the plain door. */
    const asked = new URLSearchParams(location.search);
    const renewAsked = asked.get("password") === "new";
    const forgotAsked = asked.get("password") === "forgot";
    const renewRefusedAt = asked.get("refusedAt");
    if (renewAsked || forgotAsked) {
      asked.delete("password");
      asked.delete("refusedAt");
      const rest = asked.toString();
      history.replaceState(history.state, "", location.pathname + (rest ? `?${rest}` : ""));
    }

    /** @type {ReturnType<typeof setTimeout>[]} */
    const timers = [];
    /** @param {number} ms @param {() => void} fn */
    const after = (ms, fn) => timers.push(setTimeout(fn, ms));
    let disposed = false;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let pollTimer;

    /*
     * THE FLIGHT'S PICTURES, ASKED FOR IN THE DOOR'S QUIET MOMENTS (#1253,
     * fetch-ahead.js). Only once the door can open and its face is showing,
     * and only once first light has finished drawing in (the folder's `onOpen`
     * below: the chores are open, the painted animations have ended, which is
     * what the door waited for by its own guess before #1371).
     */
    let opened = false;
    let wanted = false;
    let readying = false;
    function ask() {
      if (!opened || !wanted || readying || disposed) return;
      readying = true;
      fetchFlightAhead();
    }
    function readyWhenDrawn() {
      wanted = true;
      ask();
    }

    /* first light: the dawn breaks once on load (CON-9, POL-13), as
       orbit-site's door does it, by the shared door's own `dawn.light()`
       (#1371): `lit` waits for the fonts and the Earth's first picture and,
       on a first visit, for at least one lap of the ring's running light
       (`body.loading`), which is on while the door waits and comes off in
       the same frame that `lit` starts the ring drawing. The door has no
       journey on it, so it has no world to compile behind the ring (the
       folder's `wait`/`after`): the flight is the next page's. `onOpen`: the
       door is lit and the painted part of its reveal done, which is when the
       flight's pictures may be asked for (readyWhenDrawn, below). */
    dawnView?.light({ firstVisit: isFirstVisit(() => localStorage), onOpen: () => { opened = true; ask(); } });

    /**
     * Shows a state other than the door: fixed words, styled to match it.
     * @param {Parameters<typeof doorMessageFor>[0]} state
     * @param {string | null} [contactAddress]
     */
    function showState(state, contactAddress) {
      const message = doorMessageFor(state, contactAddress);
      statePrimary = message.primary;
      stateSub = message.sub;
      document.body.classList.add("switched");
      document.body.dataset.state = state;
    }

    /* The waking instance comes up on its own — no action from the reader
       (round-1 README, "deliberately not done": no Try again control). The
       held sky releases into the ratified first light exactly as it would on
       a fresh, healthy load; only the words fade out first. */
    function recoverToDoor() {
      document.body.classList.add("returning");
      after(reduced() ? 200 : 800, () => {
        if (disposed) return;
        statePrimary = "";
        stateSub = "";
        document.body.dataset.state = DOOR;
        document.body.classList.add("returned");
      });
    }

    /**
     * WHICH FACE THE OPEN DOOR WEARS (#914, §2.7). Called only when the state
     * is DOOR, so it can never overwrite one of the three cannot-open states.
     *
     * A door that shows a card raises `showform`, which is what takes the
     * login chrome off the screen and brings the ring up in its place —
     * exactly the beat the create-system card already plays. Mixed mode
     * raises nothing at all: the ratified door is unchanged, and the quiet
     * "local login" line under the gate is the only thing added to it, only
     * when a local credential actually exists.
     *
     * `password=forgot` opens the Ask card on either claimed face, when this
     * instance can mail a link; otherwise the ordinary face shows (#2172).
     *
     * @param {Awaited<ReturnType<typeof checkOnce>>} answer
     */
    function wearFace(answer) {
      const { face } = answer;
      providerOffered = face.oidc;
      passwordHelp = passwordHelpOf(answer.body);
      contactAddress = answer.contactAddress?.trim() ?? "";
      if (face.mode === CLAIM) {
        card = "claim";
        localLine = false;
        /* The link's own code, filled and sent without the operator typing
           it — the whole point of the notice being a link (ADR-0022 §1). */
        if (linkClaim) {
          claimCode = linkClaim;
          submitClaim();
        }
      } else if (forgotAsked && passwordHelp === "mail") {
        card = "ask";
        localLine = false;
      } else if (face.mode === LOCAL) {
        card = "signin";
        localLine = false;
      } else {
        card = "";
        localLine = face.localAccounts;
      }
      showCard(card !== "");
    }

    async function run() {
      const first = await checkOnce();
      if (disposed) return;
      /* No usable encryption key (#1405): this page is static HTML served
         before the server's gate, so it is this script that must not offer a
         sign-in nobody can complete. `replace`, so Back is not a loop. */
      if (first.state === LOCKED) {
        location.replace("/maintenance");
        return;
      }
      if (first.state === DOOR) {
        if (renewAsked) chooseNewPassword(renewRefusedAt, Date.now() + RENEW_HOLD_MS);
        else wearFace(first);
        readyWhenDrawn();
        return;
      }
      const wasStarting = first.state === STARTING;
      showState(first.state, first.contactAddress);
      if (!wasStarting) return;

      /* Measured from the first paint of STARTING, not from the server's own
         boot start, which this page never learns. Only Date.now() and
         setTimeout live here; whether that makes the door give up or poll
         again is applyStartingBackstop's decision, pinned without a
         browser in door-state.test.mjs. */
      const backstopAt = Date.now() + STARTING_BACKSTOP_MS;
      const poll = async () => {
        if (disposed) return;
        const next = await checkOnce();
        if (disposed) return;
        const resolved = applyStartingBackstop(next.state, backstopAt, Date.now());
        if (resolved === LOCKED) {
          location.replace("/maintenance");
          return;
        }
        if (resolved === STARTING) {
          pollTimer = setTimeout(poll, STARTING_POLL_MS);
          return;
        }
        if (resolved === DOOR) {
          /* The instance finished waking: whichever face it woke up wearing
             is the one the released dawn hands over to. */
          wearFace(next);
          recoverToDoor();
          readyWhenDrawn();
        } else showState(resolved, next.contactAddress);
      };
      pollTimer = setTimeout(poll, STARTING_POLL_MS);
    }
    run();

    return () => {
      disposed = true;
      approvalStopped = true;
      clearTimeout(approvalTimer);
      clearTimeout(renewTimer);
      clearTimeout(pollTimer);
      timers.forEach(clearTimeout);
      document.body.classList.remove("loading", "lit", "switched", "returning", "returned");
      /* Same rule as showCard: never take down a card somebody else put up. */
      showCard(false);
      delete document.body.dataset.state;
    };
  });

  /** @param {MouseEvent} event */
  function press(event) {
    const gate = /** @type {HTMLElement} */ (event.currentTarget);
    if (leaving) return;
    leaving = true;
    fetchFlightAhead({ hurry: true });
    markLaunch();
    gate.classList.add("flash");
    location.href = `/api/auth/login?returnTo=${encodeURIComponent(returnTo)}`;
  }
</script>

<svelte:head>
  <title>{title}</title>
  <!-- the door's Earth comes with the page, the sunrise picture just after it
       (orbit-site's index.html:26-27) -->
  <link rel="preload" as="image" href={image("dawn/dawn-pre.webp")} fetchpriority="high" />
  <link rel="preload" as="image" href={image("dawn/dawn.webp")} fetchpriority="low" />
</svelte:head>

<!-- The mockup's own page ground (#04060e), carried as a layer rather than as
     a rule on <body>: a stylesheet that reached the document would follow the
     reader onto every other screen once its chunk had loaded. -->
<div class="signin-stage" aria-hidden="true"></div>
<Dawn bind:this={dawnView} shown={dawnShown} statePrimary={statePrimary || doorLine} {stateSub} {heading}>
  <!-- `Sign in`, the ratified word (08-14), and the word the sunset's own
       pill was reworded to match. The sheet's longer
       "Continue with your identity provider" belonged to the v18 chrome
       struck on 2026-08-17 — and would not fit inside the ring in any case.
       What it said is still true and is still said, out loud, one screen
       later: pressing this leaves for the identity provider.

       Left off entirely on the create path, where the reader is already
       through it (§15, fourth pass), and on every screen where a card stands
       in the ring instead (#914): an unclaimed instance has nobody to sign in
       as, and a local-only one signs them in on the card itself. -->
  {#if gate && card === ""}<button class="gate" id="gate" onclick={press}>Sign in</button>
    <!-- MIXED MODE, and only mixed mode (§2.7, verbatim): "the ratified door
         is unchanged — Sign in gate as today — plus one subtle line under the
         gate, 'local login', which opens that same card in the ring". It is
         absolutely positioned off the bottom of the wrapper rather than laid
         out under the button, because `.gate-wrap` is centred in its grid
         cell: laid out, a second element would push the ratified button half
         its own height upward, and "unchanged" would stop being true. -->
    {#if localLine}
      <div class="localopen">
        <button type="button" class="quietline" id="localopen" onclick={openLocal}>local login</button>
      </div>
    {/if}
  {/if}
</Dawn>
<Grain slope={0.08} />

<!-- THE RING AND THE CARD (#914, §2.7). Siblings of the dawn and after the
     grain, in the order the arrival already stands them in, so the card is
     over the grain on both surfaces and nothing about the layering is a
     second answer to a question already settled. `aria-hidden` on the ring
     for the reason the arrival gives: it is the card's frame, and the card
     is the thing with the words in it. -->
{#if card !== ""}
  <div class="ringcard" data-card-ready={hydrated ? card : undefined}>
    <RingCard word={card === "claim"} />
    {#if card === "claim"}
      <Claim bind:claim={claimCode} {busy} {message} onsubmit={submitClaim} />
    {:else if card === "waiting"}
      <Waiting phase={pendingState} {canResendAt} {limited} {busy} {message} onresend={resendApproval} />
    {:else if card === "ask" || card === "sent"}
      <Forgot sent={card === "sent"} bind:email {sentTo} {contactAddress} provider={providerOffered}
              {busy} {message} onsubmit={submitForgot} onprovider={toProviderFromSignIn} onback={() => turnTo("signin")} />
    {:else if card === "renew"}
      <Identity mode="renew" bind:password bind:again {busy} {message} {refusedAt}
                lapsed={renewLapsed || renewSaved} saved={renewSaved} onsignin={signInAgain} onsubmit={submitNewPassword} />
    {:else if card === "create"}
      <Identity mode="create" bind:email bind:displayName bind:password
                provider={providerOffered} {busy} {message}
                onsubmit={submitCreate} onprovider={toProvider} />
    {:else}
      <Identity mode="signin" bind:email bind:password {busy} {message} onsubmit={submitSignIn}
                provider={providerOffered} onprovider={toProviderFromSignIn}
                forgot={passwordHelp} {contactAddress} onforgot={() => turnTo("ask")} />
    {/if}
  </div>
{/if}
