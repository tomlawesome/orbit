<script>
  import { uuid } from "$lib/uuid.js";
  import { onMount, tick } from "svelte";
  import { browser } from "$app/env";
  import { page } from "$app/state";
  import SignIn from "$lib/flight/SignIn.svelte";
  import Flight from "$lib/flight/Flight.svelte";
  import { consumeLaunch, markLaunch } from "$lib/flight/arrival.js";
  import { fetchFlightAhead } from "$lib/flight/fetch-ahead.js";
  import { WorkspaceError, applyCommand, readWorkspace, requestToJoin, wordsOf } from "$lib/data/workspace.js";
  import { labelledSkyOf } from "$lib/data/chart.js";
  import { ARRIVAL_FIXTURES } from "$lib/data/fixtures/arrival.js";
  import Newcomer from "./Newcomer.svelte";
  import {
    ASKING, DOOR, INVITED, NEWCOMER, ONWARD,
    arrivalStageOf, collidingHouseholdOf, createSystemCommand, isInvitedLanding,
    browserCurrency, preferredCurrency, preferredTimeZone,
  } from "./stage.js";
  /* The ring and the card themselves (#914): shared with the sign-in door's
     four cards since the owner's 2026-09-09 composition ruling, and drawn
     here by SignIn's own door. arrival.css keeps only the newcomer's landing
     and its create drawer (#1263). */
  import "$lib/ringcard.css";
  import { prefersReducedMotion } from "$lib/motion.js";
  import "./arrival.css";

  /**
   * THE ARRIVAL — the front door's stages (#410, §15).
   *
   * THE LAW (owner, 2026-08-16, sealed): "the first-run screen was too plain
   * and it doesn't get its own page — it sits ON TOP of the login screen." So
   * there is no /first-run and no /welcome. This one surface is the door, and
   * what stands on it depends on who knocks:
   *
   *   door      · signed out, or not yet answered. The ratified sign-in,
   *               untouched — and the honest thing to draw while the server is
   *               still being asked, because it is the one surface on this page
   *               that needs no answer.
   *   newcomer  · signed in, no households: the same ratified climb, the
   *               labelled sky, the boxless count and the question, whose
   *               "name your own system" drawer holds the three create
   *               questions. On an empty instance the count is skipped and
   *               the card lands with the drawer already open (#1263, owner
   *               2026-10-06).
   *   onward    · a member. Home is theirs, and the door hands them on to it.
   *   invited   · #871: a reader who has just redeemed an invitation and
   *               not yet seen the welcome (`isInvitedLanding`). The same
   *               climb, sky and count as newcomer — the household is real
   *               and theirs is one of the systems discovered — but at the
   *               point the question would stand there is nothing to ask:
   *               the sky moves to the household the invitation named
   *               instead, by the same road ONWARD already takes there.
   *
   * ONE FLIGHT PER ARRIVAL (#1263, ruling revised 2026-10-06). Every arrival
   * flies the climb exactly once, before anything is asked. The door is never
   * drawn again after the flight leaves it, and /home never flies a second
   * time: Create and the invited landing both go to /home WITHOUT a launch
   * marker, so home's `consumeLaunch()` is false there and it arrives the
   * ordinary way. This supersedes the create card's reclaim and second climb
   * (owner-decisions.md:684, #862 round 3) for the arrival only.
   */
  /** @typedef {import("./stage.js").VisibleHousehold} VisibleHousehold */
  /**
   * The refusal line under the name, and its one road where it has one:
   * `join` asks to join the household it collided with, `carry-on` goes into
   * the household this card already created (U3 decision 3).
   * @typedef {{ name: string, reason: string, householdId?: string | null, link?: string, road?: "join" | "carry-on" }} Rejected
   */

  let { data } = $props();

  /*
   * THE FIXTURE HARNESS (#451's ORBIT_FIXTURES, extended to this page for
   * #410/§15). The arrival's stages are states the fixture workspace cannot be
   * in — it has households — so the harness NAMES the stage, exactly as home's
   * `?flight=up&at=` names a beat of the flight. Inert in production: without
   * the flag the query string is not read at all.
   *
   *   ?arrival=newcomer                     the question, arrived at
   *   ?arrival=newcomer&drawer=1            the same, its create drawer open
   *   ?arrival=newcomer&drawer=1&reject=N   the one-line refusal, at rest
   *   ?arrival=newcomer&at=<ms>             one millisecond of the climb
   */
  /* $derived, not a plain const: `data` is a prop, and reading it through a
     bare const only ever captures its value at this component's first run
     (svelte-check's own state_referenced_locally). Nothing about the fixture
     flag actually changes within a mounted session in practice — it is a
     per-deployment flag read once per request (+page.server.js) — but the
     read stays live rather than silently freezing if that ever stops being
     true, which costs nothing since these are read a handful of times, all
     from inside onMount's decide(). */
  const fixture = $derived(browser && data?.fixtures ? page.url.searchParams.get("arrival") : null);
  const fixtureReject = $derived(fixture ? page.url.searchParams.get("reject") : null);
  const fixtureDrawer = $derived(fixture ? page.url.searchParams.get("drawer") === "1" : false);
  const fixtureAt = $derived(fixture && page.url.searchParams.has("at")
    ? (Number(page.url.searchParams.get("at")) || 0)
    : null);

  let stage = $state(DOOR);
  let galaxy = $state({});
  /** @type {VisibleHousehold[]} */
  let visibleHouseholds = $state([]);
  /** @type {ReturnType<typeof Flight> | null} */
  let flight = $state(null);
  let climbing = $state(false);
  /* the flight is mounted before the climb starts, so its world can be readied
     while the workspace is read (decide()) */
  let flying = $state(false);
  let busy = $state(false);
  /** @type {Rejected | null} */
  let rejected = $state(null);
  /* #1263: the belong card's "name your own system" drawer. Open from the
     start on an empty instance, where there is nothing to ask to join. */
  let drawerOpen = $state(false);

  let name = $state("");
  let timezone = $state(preferredTimeZone(detectedZone()));
  let currency = $state(preferredCurrency(browserCurrency()));

  /*
   * IS A LAUNCH OWED? Taken at initialisation, before anything else on this
   * page can take it: the sign-in below clears a stale marker the moment it
   * mounts (an abandoned departure must never fire later — arrival.js), and the
   * arrival's own decision comes a fetch after that, so a claim read any later
   * than here would already be gone.
   *
   * Whichever stage wins then gets it: the member's climb is re-armed for
   * /home and the newcomer's plays right here. Nothing on this page ever
   * writes a fresh one (#1263): an arrival flies once.
   */
  const launchOwed = browser && consumeLaunch();

  const body = () => document.body;
  const reduced = () => prefersReducedMotion();

  /** Set by this component's own teardown (#1151 W1-R6), the same pattern
   *  SignIn.svelte already carries for its own async checks: `decide()`'s
   *  own fetches can still be in flight once the reader has left, and
   *  resuming then would yank them on to /home from wherever they actually
   *  are now, or leave `enterNewcomer`'s launch classes on a body this
   *  component no longer owns. */
  let disposed = false;

  onMount(() => {
    /* #1222: a launch is owed, so a flight is coming whichever way the answers
       fall (the climb here, or /home's after the hand-on). Ask the browser for
       the flight's pictures NOW, hurried, while the session and workspace are
       still being asked, so the climb finds them in its cache (fetch-ahead.js:
       never under save-data). The world itself is the journey's, and is
       readied once this page knows the reader flies here (decide(), below). */
    if (launchOwed) fetchFlightAhead({ hurry: true });
    decide();
    return () => {
      disposed = true;
      body().classList.remove("showform", "showdawn", "rejected",
                              "shownew", "instrument", "belong",
                              "counting", "bare", "launching", "pinned");
    };
  });

  /**
   * "Read off your browser" — the sheet's own words for both of these, and the
   * only two answers the card does not make the reader give. A zone or a
   * currency the card does not offer falls back to its first option, and both
   * move to settings afterwards.
   */
  function detectedZone() {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone;
    } catch {
      return null;
    }
  }

  /** Who is knocking, and what they belong to. */
  async function decide() {
    if (fixture) {
      applyFixture();
      return;
    }
    let workspace = null;
    try {
      /* Deliberately the session first and bare of the seam's own 401 journey:
         on the front door a 401 is not an error, it is the answer — this reader
         is signed out and the door is what they came for. */
      const response = await fetch("/api/auth/session", { credentials: "same-origin", cache: "no-store" });
      /* #1151 W1-R6: the reader this screen was deciding for may already be
         gone — SignIn.svelte's own pattern for the same race. Past this
         point, carrying on would be deciding for whoever is on screen now,
         not this component. */
      if (disposed) return;
      if (!response.ok) return;                /* signed out: the door stands */
      /* A session pointed at a household belongs to a member, and that is the
         whole question answered — no workspace read at all on the journey
         almost every reader is making. Only a reader whose session points
         nowhere costs the fuller question. A session still pointing at a
         household its owner has since left is handed on the same way, and lands
         on home's own adrift surface, which is the honest answer there too. */
      const session = await response.json().catch(() => null);
      if (disposed) return;
      if (isInvitedLanding(session)) {
        visibleHouseholds = session.visibleHouseholds ?? [];
        galaxy = labelledSkyOf(visibleHouseholds);
        stage = INVITED;
        /* The welcome has started, so its marker is used up (#1326): until
           this lands, every read of the session says `justJoined` again.
           Nothing here waits for it, and one that fails changes nothing on
           screen; the marker then lapses by itself. `keepalive`, because the
           flight ends by leaving this page. */
        fetch("/api/auth/session/landed", {
          method: "POST",
          headers: { "x-csrf-token": session.csrfToken },
          credentials: "same-origin",
          keepalive: true,
        }).catch(() => {});
        /* Always the full climb, `launchOwed` or not: `isInvitedLanding` is
           true only while the welcome is still to be seen (its own note), so
           there is no "already arrived, refresh" case for it to answer
           differently — see enterNewcomer's own note on that case. */
        await enterNewcomer(true);
        return;
      }
      if (session?.activeHouseholdId) { handOn(); return; }
      /* a session pointing nowhere flies here (the newcomer's climb, or the
         invited one): mount the flight now, and have the world's test frames
         run while the workspace is read, so the climb finds the verdict made
         (#1222) */
      if (launchOwed) {
        flying = true;
        await tick();
        if (disposed) return;
        flight?.readyWorld({ hurry: true, gentle: true });
      }
      workspace = await readWorkspace();
      if (disposed) return;
    } catch {
      /* The server could not be reached. The door is the honest surface: it is
         the one thing on this screen that needs no answer. */
      return;
    }

    const next = arrivalStageOf(workspace);
    if (next === ONWARD) { handOn(); return; }
    if (next === ASKING) {
      /* #1151 W1-F2: a workspace that came back empty is asked, not
         answered — the same honest surface as a server that cannot be
         reached at all (the catch above). */
      return;
    }
    visibleHouseholds = workspace.visibleHouseholds ?? [];
    galaxy = labelledSkyOf(visibleHouseholds);
    drawerOpen = visibleHouseholds.length === 0;
    stage = NEWCOMER;
    await enterNewcomer(launchOwed);
  }

  /**
   * Home is theirs, so the door hands them on to it — and hands the launch on
   * with them: the climb belongs to the surface it lands on, and that surface
   * is /home's dial, not this one.
   */
  function handOn() {
    if (launchOwed) markLaunch();
    location.replace("/home");
  }

  /**
   * WHERE THE CHOOSER WOULD STAND (#871): the invited landing's own road out,
   * fired by Flight's `onbelong` at the exact beat that draws `belong` for an
   * ordinary newcomer. No new camera move, and NO launch marker (#1263): the
   * climb already flew here, so /home's `consumeLaunch()` is false and it
   * arrives the ordinary way. ADR-0012:147 is upheld. Nothing here names the
   * household — the navigation is bare, and `/home` resolves it from the
   * session the same way it always does.
   */
  function toHousehold() {
    location.assign("/home");
  }

  /** The fixture harness's own version of the same decision. */
  function applyFixture() {
    /* Only ever called from decide() after `if (fixture)`, so this can never
       actually return early -- it just gives `fixture` a non-null type for
       the lookup below. */
    if (!fixture) return;
    const workspace = ARRIVAL_FIXTURES[/** @type {keyof typeof ARRIVAL_FIXTURES} */ (fixture)];
    if (!workspace) return;
    visibleHouseholds = workspace.visibleHouseholds;
    galaxy = labelledSkyOf(workspace.visibleHouseholds);
    drawerOpen = fixtureDrawer || visibleHouseholds.length === 0;
    /*
     * The drawer is photographed, so its two "read off your browser" answers
     * are pinned to the card's own first options instead of the machine the
     * gate happens to be running on. Everything else on this surface is
     * already deterministic.
     */
    timezone = preferredTimeZone("Europe/London");
    currency = preferredCurrency("GBP");
    if (fixtureReject) {
      const clash = collidingHouseholdOf(fixtureReject, visibleHouseholds);
      name = fixtureReject;
      rejected = { name: fixtureReject, reason: "already exists here", householdId: clash?.id ?? "fixture", link: JOIN_LINK, road: "join" };
      setTimeout(() => body().classList.add("rejected"), 0);
    }
    stage = NEWCOMER;
    /* The fixture replaces the DATA, never the trigger: a fixture run with the
       one-shot marker in its tab flies the whole climb exactly as a real
       arrival does, and one without it gets the question arrived at. */
    enterNewcomer(launchOwed);
  }

  /**
   * THE NEWCOMER'S ARRIVAL. With a launch owed, the whole ratified climb plays
   * and sets down on the labelled sky. Without one — a refresh, a bookmark, a
   * Back — the reader gets the question ALREADY ARRIVED AT, which is what
   * /logout does with the goodbye and for the same reason: the staging is
   * class-driven, so the end of a journey is a set of classes.
   */
  /** @param {boolean} launch */
  async function enterNewcomer(launch) {
    if (launch || fixtureAt !== null) {
      climbing = true;
      body().classList.add("launching");
      if (!reduced()) body().classList.add("showdawn");
      await tick();
      if (disposed) return; /* #1151 W1-R6 */
      /* The labelled sky is drawn but not shown: `shownew` arrives with the
         flight's own `land` beat, so the climb is not flying over the surface
         it is about to set down on. */
      flight?.ascend(fixtureAt === null ? {} : { at: fixtureAt });
      return;
    }
    body().classList.add("shownew", "instrument", "belong");
  }

  /**
   * THE EMPTY INSTANCE SKIPS THE COUNT (#1263, owner 2026-10-06): "skip the
   * count beat: land straight on the belong card with the drawer down." There
   * is nothing to count, so the card arrives with the labelled sky's chrome
   * (Flight's `instrument` beat, its `onsettled`) rather than after the count's
   * hold; Newcomer draws no count at all for zero systems, so the flight's own
   * later `countOn`/`belong` beats find nothing left to change.
   */
  function settled() {
    if (stage === NEWCOMER && visibleHouseholds.length === 0) body().classList.add("belong");
  }

  /**
   * The north star's "create" (and any other road to the drawer) while the
   * question has not arrived yet: bring the card in now rather than open a
   * drawer nobody can see.
   */
  function toDrawer() {
    if (stage !== NEWCOMER) return;
    body().classList.remove("counting");
    body().classList.add("belong");
  }

  /* ── CREATE, FROM THE DRAWER (#1263) ────────────────────────────────────
   * The climb already flew on this document, so Create goes to /home with no
   * launch marker and no reclaim: home's `consumeLaunch()` is false, there is
   * no dawn and no second climb, and the POL-1 arrival brings the dial in with
   * the new name, the first-run tour after it as for anyone.
   */
  /* The household this card's Create sends, for the card's whole life: one
     id, cleared only when a create succeeds, and the details first sent with
     it, so a refusal can name what landed (U3 decision 1). */
  /** @type {{ id: string, name: string, timezone: string, currency: string } | null} */
  let pendingCreate = null;

  const JOIN_LINK = "ask to join it →";

  async function submit() {
    if (busy) return;
    const wanted = name.trim();
    if (!wanted) return;

    /* THE REFUSAL, from the server's own list. `visibleHouseholds` is every
       live system on this instance as the server sees it, so a collision here
       is a fact and the road the line offers — ask to join it — is real. */
    const clash = collidingHouseholdOf(wanted, visibleHouseholds);
    if (clash) { reject(wanted, "already exists here", { householdId: clash.id, link: JOIN_LINK, road: "join" }); return; }

    busy = true;
    body().classList.remove("rejected");
    try {
      if (fixture) await new Promise((resolve) => setTimeout(resolve, 60));
      else {
        /* The id is the idempotency key, kept across presses whatever was
           edited between them: a second press can never mint a second
           household. The server answers the same id definitely: replayed if
           it landed unchanged, refused with `household_create_mismatch` if it
           landed with other details, made if it never landed, so the next
           press needs no read of its own. */
        pendingCreate ??= { id: uuid(), name: wanted, timezone, currency };
        const { id } = pendingCreate;
        await applyCommand(createSystemCommand({ name: wanted, timezone, currency }, { uuid: () => id }));
      }
    } catch (error) {
      if (error instanceof TypeError || isGatewayAnswer(error)) {
        /* No answer came back ("Failed to fetch", or the proxy in front of
           Orbit answering for it), which is neither a success nor a failure:
           query state before telling. The button stays held while the
           session is read, once. */
        const landed = await landedAfterSilence(pendingCreate?.id);
        if (disposed) return;
        if (landed) { pendingCreate = null; location.assign("/home"); return; }
        busy = false;
        /* Not landed keeps the id too: the create may still be on its way,
           and a replay of it is harmless. */
        reject(wanted, landed === false
          ? "wasn't created — no answer came back. Try again"
          : "may or may not have been created — Orbit can't be reached. Try again");
        return;
      }
      if (error instanceof WorkspaceError && error.code === "household_create_mismatch" && pendingCreate) {
        /* It landed, but which press landed is not known here: an earlier
           one whose reply was lost may have carried an edited name. Query
           state rather than guess: the workspace is read once and the line
           names the household as stored, or the first-sent name when that
           read cannot say. Worded here from the code, as the clash line is;
           the server's message is for API readers and logs. */
        const { id } = pendingCreate;
        const stored = await storedNameOf(id);
        if (disposed) return;
        busy = false;
        reject(stored ?? pendingCreate.name, "was already created", {
          householdId: id, link: "carry on, and change it in settings →", road: "carry-on",
        });
        return;
      }
      busy = false;
      /* One warm line, in the server's own words. Nothing was created, and the
         answers are visibly still in the fields, so neither is said. */
      reject(wanted, wordsOf(error, "could not be created"));
      return;
    }
    pendingCreate = null;
    location.assign("/home");
  }

  /**
   * A gateway's own bare answer (502, 503, 504 with no Orbit error code):
   * the proxy in front of Orbit spoke, not Orbit, so whether the create
   * landed is as unknown as when nothing answered at all.
   * @param {unknown} error
   */
  function isGatewayAnswer(error) {
    return error instanceof WorkspaceError && !error.code
      && (error.status === 502 || error.status === 503 || error.status === 504);
  }

  /* How long a read after an unknown outcome is given before it is aborted
     and counts as unknown too, so a hung request never holds the button. */
  const READ_BOUND_MS = 2000;

  /**
   * One read, aborted once READ_BOUND_MS has passed.
   * @template T
   * @param {(signal: AbortSignal) => Promise<T>} read
   * @returns {Promise<T>}
   */
  async function bounded(read) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), READ_BOUND_MS);
    try {
      return await read(controller.signal);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * After a create that got no answer, whether it landed, read off the
   * session the way decide() reads it: true when the session points at the
   * household sent, false when it answers and does not, null when it cannot
   * be read either (or not in time) and nothing is known.
   * @param {string | undefined} householdId
   * @returns {Promise<boolean | null>}
   */
  async function landedAfterSilence(householdId) {
    try {
      return await bounded(async (signal) => {
        const response = await fetch("/api/auth/session", { credentials: "same-origin", cache: "no-store", signal });
        if (!response.ok) return null;
        const session = await response.json();
        return Boolean(householdId) && session?.activeHouseholdId === householdId;
      });
    } catch {
      return null;
    }
  }

  /**
   * The name the household with this id is stored under, read off the
   * member's own households (a member's `visibleHouseholds` is empty: it is
   * filled only for a reader with no household); null when the read fails,
   * does not answer in time, or it is not among them.
   * @param {string} householdId
   * @returns {Promise<string | null>}
   */
  async function storedNameOf(householdId) {
    try {
      const workspace = await bounded((signal) => readWorkspace(
        /** @type {typeof fetch} */ ((url, init) => fetch(url, { ...init, signal }))));
      return workspace?.households?.find((household) => household.id === householdId)?.name ?? null;
    } catch {
      return null;
    }
  }

  /**
   * The "already created" line's road: the household this card made is
   * theirs, so it becomes the session's and the reader goes home, where
   * settings can change what was edited. No second create is sent. A
   * failure, lost or refused, says so on the same line and leaves its link
   * there to press again.
   * @param {string | null | undefined} householdId
   */
  async function carryOn(householdId) {
    if (busy || !householdId) return;
    busy = true;
    try {
      if (!fixture) await applyCommand({ type: "household.activate", householdId });
    } catch {
      busy = false;
      reject(rejected?.name ?? pendingCreate?.name ?? name.trim(), "was already created — couldn't open it", {
        householdId, link: "try again →", road: "carry-on",
      });
      return;
    }
    pendingCreate = null;
    location.assign("/home");
  }

  /**
   * @param {string} refused
   * @param {string} reason
   * @param {{ householdId: string, link: string, road: "join" | "carry-on" }} [road]
   */
  function reject(refused, reason, road) {
    rejected = { name: refused, reason, householdId: null, ...road };
    setTimeout(() => body().classList.add("rejected"), 30);
  }

  /* Typing disarms the rejection, because the rejection was about the NAME: a
     different word is a different answer, and nothing has seen it yet. */
  function naming() {
    if (rejected && name.trim() !== rejected.name) {
      rejected = null;
      body().classList.remove("rejected");
    }
  }

  /**
   * The card's one link road, `onask`: a row from the chooser asks to join
   * it; the "already created" line carries on into the household made here.
   * @param {VisibleHousehold | Rejected} target
   */
  function follow(target) {
    if ("road" in target && target.road === "carry-on") return carryOn(target.householdId);
    return ask(/** @type {VisibleHousehold} */ (target));
  }

  /** The row, and the constellation behind it: POST the real join request. */
  /** @param {VisibleHousehold} row */
  async function ask(row) {
    if (!row?.id || row.requested) return;
    if (!fixture) {
      try {
        await requestToJoin(row.id);
      } catch {
        /* §11's route is idempotent and the only failures left are ones the
           reader cannot act on. The row stays as it was rather than lying. */
        return;
      }
    }
    visibleHouseholds = visibleHouseholds.map((household) =>
      household.id === row.id ? { ...household, requested: true } : household);
    galaxy = labelledSkyOf(visibleHouseholds);
  }

  const title = $derived(
    stage === NEWCOMER || stage === INVITED ? "Orbit — arrival"
      : "Orbit — sign in");
</script>

<!-- #843: one landmark and one heading for whichever stage is standing, since
     the door/newcomer stages never render at once. The visible title
     is carried entirely by the mockups' own art (the lockup, the card, the
     climb), so the heading names the stage for a reader who cannot see it,
     rather than duplicating text already on screen. -->
<!-- `past-door` (#1263): once the arrival has decided, the door's own card
     (SignIn's `.ringcard`, which a local-only instance raises from the public
     availability answer whoever is signed in) is not drawn again — the door
     is never redrawn after the flight leaves it, and that layer would
     otherwise stand over the belong card and its drawer. -->
<main class="arrival" class:past-door={stage !== DOOR}>
  <h1 class="sr-only">{title}</h1>

  <!-- THE LOGIN SCREEN IS THE BASE LAYER, exactly as the sheet builds it: the
       dawn, the lockup and (only on the door) the gate. The card and the
       newcomer's sky stand ON it, and the chrome is hidden by `showform` while
       they do — no wordmark, no glyph, no button, no footer. -->
  <SignIn gate={stage === DOOR} dawnShown={!climbing} {title} heading={false} />

  {#if stage === NEWCOMER || stage === INVITED}
    <!-- #871: `showChooser` is false only for INVITED — no chooser drawn at
         any frame, not even one CSS hides, for a reader whose household is
         not theirs to pick. -->
    <!-- #1263: the create drawer lives in the belong card, and its three
         answers, its refusal and its submit stay here with the host. -->
    <Newcomer {galaxy} {visibleHouseholds} onask={follow} oncreate={toDrawer}
              showChooser={stage !== INVITED}
              bind:drawerOpen bind:name bind:timezone bind:currency {rejected} {busy}
              onsubmit={submit} onnaming={naming} />
  {/if}

  {#if climbing || flying}
    <!-- The flight is mounted from the moment this page knows the reader flies
         here (`flying`), not only from the climb, so its world is readied while
         the workspace is read. The landing is the host's, as it is on home: the
         flight says WHEN and this reveals the labelled sky at that exact beat.
         landing="invited" flies the identical beats and differs only at the one
         the chooser would stand on (Flight.svelte's own note on `onbelong`). -->
    <Flight bind:this={flight} landing={stage === INVITED ? "invited" : "newcomer"}
            name="" subtitle="you are new here"
            onland={() => body().classList.add("shownew")}
            onsettled={settled}
            onbelong={stage === INVITED ? toHousehold : undefined} />
  {/if}
</main>
