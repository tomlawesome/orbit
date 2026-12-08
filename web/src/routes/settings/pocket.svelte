<script>
  import { onMount, tick } from "svelte";
  import { resolve } from "$app/paths";
  import ArmButton from "$lib/pocket/ArmButton.svelte";
  import FailedRow from "$lib/pocket/FailedRow.svelte";
  import Row from "$lib/pocket/Row.svelte";
  import Sheet from "$lib/pocket/Sheet.svelte";
  import Sky from "$lib/pocket/Sky.svelte";
  import { wake } from "$lib/pocket/wake.js";
  import { TEXT_SIZE_CHOICES } from "$lib/text-size.js";
  import Tiles from "$lib/editing/Tiles.svelte";
  import { agoLong, plural } from "$lib/format.js";
  import { watchTour } from "$lib/tour/watch.js";
  import { alertsSupported, syncAlerts } from "$lib/push/alerts.js";
  import {
    ROTATE_ALREADY_CHANGED, ROTATE_LIMITED, ROTATE_NOT_CONFIRMED, ROTATE_UNCHANGED, ROTATE_UNKNOWN, WorkspaceError, addSender, dismissReceipt, readRelay, readSentLately, removeSender, rotateRelay, rotateRelayReconciled,
    sendSenderCheck, wordsOf,
  } from "$lib/data/workspace.js";
  import { ADMIN_PAUSED_WORDS, copyRelayAddress, relayAddressLabel } from "$lib/relay-address.js";
  import {
    alreadyCheckedWords, checkRow, linkCheckedWords, LINK_FAILED, refusalWords, SENDING, SENT_WAKE, sentWords, withLearnt,
    ADD, ADD_PLACEHOLDER, AT_LIMIT, atLimit, afterAdd, extraRow, extrasOf, NOT_ADDED, NOT_REMOVED, REMOVE, SEND_CHECK, removeArmedWords, withCheckSent,
  } from "./mail/sender.js";
  import {
    ARMED_WORDS, NO_MAILBOX_ADMIN, NO_MAILBOX_LINK, NO_MAILBOX_MEMBER, NOTHING_YET, READY_WORDS, RELAY_NOT_READ, relayShape,
  } from "./relay-shape.js";
  import { SENT_LATELY_FIXTURE } from "$lib/data/fixtures/settings.js";
  import { PACKS, issuerHost, on, sentWhenOf } from "./helm.js";
  import {
    card, changeMethod, leaving, proveAtProvider, signOutAll, signOutDevice, toggleBrowserAlerts, toggleEmailReminders,
  } from "./sign-in-methods.svelte.js";
  import PlanetsGroup from "./PlanetsGroup.svelte";
  import { tabArrows } from "$lib/tabs.js";

  /*
   * SETTINGS ON A PHONE (#1125, proposal §2.7-§2.8). Rendered beside the
   * desk's cards and chosen by CSS (the switch at the foot), as the
   * household's is. The desk page loads the screen and hands it over bound,
   * so both dialects hold one copy of what the server said.
   *
   * Top to bottom, in the order a person uses them:
   *   YOU: who you are, then how you sign in (password, provider, the emailed
   *     approval). Changing a method opens a callout that asks you to prove
   *     it is you first (§17), with your password or at your provider.
   *   YOUR SKY: the five packs as a strip of tiles.
   *   REMINDERS: two tabs (§20, §22) · the switches and the two warnings,
   *     each warning opening a picker · what Orbit sent you lately.
   *   YOUR RELAY: the address (tap copies), whether it listens, what waits.
   *   YOUR SYSTEMS: a row per household, each the way in.
   *   WHERE YOU'RE SIGNED IN: a row per device, tap to open · sign out
   *     (review round §1.1), then sign out of every device, which arms.
   *
   * States, one grammar (§1.13): a save shows on its control while it is
   * out, a saved change raises the wake, a failure is a red line under the
   * control that stays until the next attempt, and an act the server wants
   * proof for opens the callout.
   */

  /** @typedef {Awaited<ReturnType<typeof import('$lib/data/workspace.js').readSettingsScreen>>} SettingsView */
  /** @typedef {Awaited<ReturnType<typeof import('$lib/data/workspace.js').readSignInMethods>>} Methods */
  /** @typedef {Awaited<ReturnType<typeof import('$lib/data/workspace.js').readSessions>>} Sessions */
  /** @typedef {import('$lib/data/fixtures/settings.js').SentRow} SentRow */

  /**
   * @type {{
   *   view: SettingsView | null,
   *   methods: Methods | null,
   *   sessions: Sessions,
   *   sessionsLoaded?: boolean,
   *   active: string,
   *   textSize: string,
   *   labelDays: number,
   *   skyDriver: "due" | "warning",
   *   planetSize: "cost" | "importance",
   *   onpickplanetsize: (size: "cost" | "importance") => void,
   *   onpickskydriver: (driver: "due" | "warning") => void,
   *   onpreviewlabeldays: (days: number) => void,
   *   onpicklabeldays: (days: number) => void,
   *   onpickpack: (name: string) => void,
   *   onpicktextsize: (id: string) => void,
   *   initials: string,
   *   providerOffered: boolean,
   *   emailApproval: boolean,
   *   methodsProblem: string | null,
   *   sessionsProblem: string | null,
   *   screenProblem?: string | null,
   *   onretry?: () => void,
   *   resumed: string | null,
   *   fixtures: boolean,
   *   onsignedout?: (redirectTo: string | null) => unknown,
   *   relayShared: { rotated: any, sentExpires: string | null, checked: boolean, working: boolean },
   *   admin?: boolean,
   *   live?: boolean,
   *   landing?: "verified" | "unverified" | null,
   * }}
   */
  let {
    view = $bindable(),
    methods = $bindable(),
    sessions = $bindable(),
    sessionsLoaded = true,
    /* The pack and the text size are the desk page's, picked through it (#1353). */
    active,
    textSize,
    labelDays,
    skyDriver,
    planetSize,
    onpickplanetsize,
    onpickskydriver,
    onpreviewlabeldays,
    onpicklabeldays,
    onpickpack,
    onpicktextsize,
    initials,
    providerOffered,
    emailApproval,
    methodsProblem,
    sessionsProblem,
    screenProblem = null,
    onretry = undefined,
    resumed,
    fixtures,
    /* Chrome's descent, handed down by the desk page (#1439): this layout's
       own sign-outs play the same goodbye, as the hatch's does. */
    onsignedout = undefined,
    /* #1509: the relay tab's state, the desk page's, shared with its layout. */
    relayShared,
    admin = false,
    live = false,
    landing = null,
  } = $props();

  /** #1444: this session came through the provider, so signing out reaches it; a password session has nothing there to end. */
  const providerSession = $derived(providerOffered && (!sessionsLoaded || sessions.some((row) => row.current && row.viaProvider)));

  /* ── reminders ────────────────────────────────────────────────────────── */
  /* #1509: the Mail card, `your relay` first, chosen when the reader came
     for the relay (#mail, or the sender check's landing), as on the desk. */
  const comesForRelay = () => typeof window !== "undefined" && (window.location.hash === "#mail" || landing !== null);
  let tab = $state(/** @type {"relay" | "reminders" | "sent"} */ (comesForRelay() ? "relay" : "reminders"));
  const reminderCard = $state(card());
  const emailOn = $derived(view?.reminders.emailEnabled ?? false);

  /* Optimistic, as the desk's (./sign-in-methods.svelte.js). */
  const toggleEmail = () => {
    if (!view) return;
    const reminders = view.reminders;
    return toggleEmailReminders(reminders, {
      card: reminderCard,
      shown: (enabled) => { if (view) view = { ...view, reminders: { ...reminders, emailEnabled: enabled } }; },
      landed: (saved) => { if (view) view = { ...view, reminders: saved }; },
      wake,
    });
  };

  /* Browser alerts belong to this browser alone (#763), so the row says
     "this device" and reads its state here, never from the account. */
  let alertsAvailable = $state(true);
  let browserAlerts = $state(false);
  const alertsCard = $state(card());

  const toggleAlerts = () => {
    if (!alertsAvailable) return;
    return toggleBrowserAlerts(browserAlerts, { card: alertsCard, set: (on) => (browserAlerts = on), wake, curly: true });
  };

  /* The two warnings (#468): VALUES only, same as the desk. #1151 W2-Q6 —
     this layout used to carry its own picker sheet letting a reader change
     14/3, which the desk screen's own comment on this exact card names the
     rule for: "A timing editor is undrawn: changing 14/3 has no approved
     surface, and inventing one here would put UI on this screen the owner
     has not seen." That rule is not desk-only — it removed the picker here
     too, not just desk's copy of it. */

  /** @param {number} days */
  const daysWord = (days) => (days === 0 ? "on the day" : plural(days, "day"));

  /* SENT TO YOU LATELY (#1003, §20, proposal §2.8). `GET /api/settings/sent`
     read in onMount below; `null` is the "couldn't load" state the panel
     already draws, not a loading placeholder. Under fixtures it is the shape
     #1003 names instead, so the gate never needs a database behind it;
     `?sent=none|off` picks the gate's other two states. */
  let sent = $state(/** @type {SentRow[] | null} */ (null));
  let scene = $state("some");

  /** @param {string} iso */
  const when = (iso) => sentWhenOf(iso, fixtures, " ");
  /** @param {SentRow} row */
  const sentMeta = (row) =>
    /* Round 3 §8: `alert · 14 days` beside the date; `before` is the reminders
       tab's own grammar, and `browser alert` took the value's room. */
    `${row.channel === "email" ? "email" : "alert"} · ${daysWord(row.daysBefore)}`;

  const bothOff = $derived(view !== null && !emailOn && !browserAlerts);

  /* §22's keyboard: one tab in the Tab order, ← → between them. */
  const tabKey = tabArrows(["relay", "reminders", "sent"], {
    get: () => tab, set: (key) => (tab = key), id: (key) => `st-tab-${key}`,
  });

  /* ── your sky ─────────────────────────────────────────────────────────── */
  /* Text size (#1180): four tiles across, two by two under 430px (four 16px words do not fit across at 390). */
  let width = $state(1024);

  /*
   * ── your relay (#1509, direction N) ──────────────────────────────────────
   * The relay's old phone page, moved into the Mail card's first tab whole:
   * the address pill that copies, the rows, `rotate address` that arms
   * (ArmButton) beside `pause ingest`, the sender check (#1410), the extra
   * sending addresses (#1650) and mail that could not be read (#434). Only
   * what applies is drawn (relay-shape.js). Good news is a wake; a refusal
   * is the card's own error line, and takes focus. The writes and the
   * landing are drawn only while `live` (this layout is the one showing),
   * so the desk's copy of the same block is not on the page twice.
   */
  const relay = $derived(relayShared.rotated ?? view?.relay ?? null);
  const shape = $derived(relay ? relayShape(relay) : null);
  const sender = $derived(relay?.sender ? withLearnt(relay.sender, { sentExpires: relayShared.sentExpires, checked: relayShared.checked }) : null);
  const row = $derived(sender ? checkRow(sender) : null);
  const senders = $derived(relay?.senders ?? []);
  const extras = $derived(extrasOf(senders));
  const full = $derived(atLimit(senders));
  let typed = $state("");
  /* One extra-row press at a time: `add`, or the id of the row pressed. */
  let senderBusy = $state(/** @type {string | null} */ (null));
  const relayPaused = $derived(relay?.ingest === "paused");
  let working = $state(/** @type {"rotate" | "pause" | "resume" | null} */ (null));
  let armedRotate = $state(false);
  /* #1810 W-S1/S2: the row whose remove pill is armed, for the line under it. */
  let armedRemove = $state(/** @type {string | null} */ (null));
  /* #1810 W-R1: the relay read failed; its own `try again` re-reads the relay only. */
  let retrying = $state(false);
  /** @type {?HTMLElement} */
  let notReadLine = $state(null);
  let relayProblem = $state(/** @type {string | null} */ (null));
  /* Good news under the box, as the mock-up draws it (`st-said`). The wake
     says it aloud; this line only keeps it in sight, so it is no live region. */
  let relaySaid = $state("");
  let sending = $state(false);
  /** @type {?HTMLElement} */
  let problemLine = $state(null);
  /** @type {?HTMLButtonElement} */
  let checkButton = $state(null);
  /** @type {?HTMLElement} */
  let checkField = $state(null);

  /** @param {string} words */
  async function refuse(words) {
    relayProblem = words;
    await tick();
    problemLine?.focus();
  }
  /* No body and no address: the server checks the one the account is registered with. */
  async function sendCheck() {
    if (sending || !sender) return;
    sending = true;
    relayProblem = null;
    relaySaid = "";
    /** @type {"button" | "field" | "alert"} */
    let focusOn = "button";
    try {
      const sent = await sendSenderCheck();
      relayShared.sentExpires = sent.expiresAt;
      wake(SENT_WAKE);
      relaySaid = sentWords(sent.address ?? sender.address);
    } catch (error) {
      const already = alreadyCheckedWords(error);
      if (already !== null) {
        try { relayShared.rotated = await readRelay(); } catch { relayShared.checked = true; }
        wake(already);
        relaySaid = already;
        focusOn = "field";
      } else {
        relayProblem = refusalWords(error);
        focusOn = "alert";
      }
    } finally {
      sending = false;
    }
    await tick();
    (focusOn === "button" ? checkButton : focusOn === "field" ? checkField : problemLine)?.focus();
  }
  /* #1650: the server's answer is the whole list, which replaces the read's. */
  /** @param {import("$lib/data/workspace.js").RelaySenderRow[]} list */
  function keepSenders(list) {
    relayShared.rotated = { ...(relayShared.rotated ?? view?.relay), senders: list };
  }
  async function addOne() {
    const address = typed.trim();
    if (senderBusy !== null || full || !address) return;
    senderBusy = "add";
    relayProblem = null;
    relaySaid = "";
    try {
      const added = await addSender(address);
      keepSenders(added.senders);
      typed = "";
      const after = afterAdd(added, address);
      if (after.said) {
        wake(SENT_WAKE);
        relaySaid = after.said;
      }
      if (after.problem) await refuse(after.problem);
    } catch (error) {
      await refuse(refusalWords(error, NOT_ADDED));
    } finally {
      senderBusy = null;
    }
  }
  /* The same `shared.rotated` the desk's retry writes. A second failure keeps the line, and focuses it. */
  async function retryRead() {
    if (retrying) return;
    retrying = true;
    try {
      relayShared.rotated = await readRelay();
      /* The pill is gone with the line: focus the status row, not the body. */
      await tick();
      const status = /** @type {HTMLElement | null} */ (document.querySelector('#st-panel-relay [data-row-key="relay-status"]'));
      if (status) {
        status.tabIndex = -1;
        status.focus();
      }
    } catch {
      await tick();
      notReadLine?.focus();
    } finally {
      retrying = false;
    }
  }
  /** @param {import("$lib/data/workspace.js").RelaySenderRow} extra */
  async function removeOne(extra) {
    if (senderBusy !== null) return;
    senderBusy = extra.id;
    relayProblem = null;
    relaySaid = "";
    try {
      keepSenders(await removeSender(extra.id));
    } catch (error) {
      await refuse(refusalWords(error, NOT_REMOVED));
    } finally {
      senderBusy = null;
    }
  }
  /** @param {import("$lib/data/workspace.js").RelaySenderRow} extra */
  async function checkOne(extra) {
    if (senderBusy !== null) return;
    senderBusy = extra.id;
    relayProblem = null;
    relaySaid = "";
    try {
      const sent = await sendSenderCheck(extra.id);
      keepSenders(withCheckSent(senders, extra.id, sent.expiresAt ?? null));
      wake(SENT_WAKE);
      relaySaid = sentWords(sent.address ?? extra.address);
    } catch (error) {
      const already = alreadyCheckedWords(error);
      if (already !== null) {
        try { relayShared.rotated = await readRelay(); } catch { /* the row says what the read last said */ }
        wake(already);
        relaySaid = already;
      } else {
        await refuse(refusalWords(error));
      }
    } finally {
      senderBusy = null;
    }
  }
  /** @param {"rotate" | "pause" | "resume"} action */
  async function act(action) {
    if (working) return;
    working = action;
    relayProblem = null;
    relaySaid = "";
    try {
      if (action === "rotate") {
        /* #1810 W-R2: a lost answer is re-read, and the screen says what it shows. */
        const before = relay?.address ?? "";
        const outcome = await rotateRelayReconciled(before);
        if (outcome.relay) relayShared.rotated = outcome.relay;
        if (outcome.rotated) wake("new address · the old one collects for 14 more days");
        else await refuse(outcome.rotated === null ? ROTATE_UNKNOWN : outcome.relay && outcome.relay.address !== before ? ROTATE_ALREADY_CHANGED : ROTATE_NOT_CONFIRMED);
      } else {
        relayShared.rotated = await rotateRelay(action);
        wake(action === "pause" ? "ingest paused · mail is held until you resume" : "ingest resumed");
      }
    } catch (error) {
      /* #1848 W-R1: over the limits says so; any other refusal is the plain one. */
      await refuse(action === "rotate"
        ? error instanceof WorkspaceError && error.code === "relay_rotation_limited" ? ROTATE_LIMITED : ROTATE_UNCHANGED
        : `not ${action === "pause" ? "paused" : "resumed"} — Orbit could not reach your relay`);
    } finally {
      working = null;
    }
  }
  /* A removed message leaves the list at once; the page's read is not taken again for it. */
  /** @type {string[]} the failures dismissed this visit */
  let removedFailures = $state([]);
  const unread = $derived((view?.failures ?? []).filter((one) => !removedFailures.includes(one.id)));
  /** @param {{ id: string }} failure */
  async function removeFailed(failure) {
    try {
      await dismissReceipt(failure.id);
      removedFailures = [...removedFailures, failure.id];
    } catch (error) {
      wake(`not removed — ${wordsOf(error)}`, { failure: true });
    }
  }
  /* The check email's link landed here (the page has read and cleared it):
     said once, when the relay has been read and its card is drawn. */
  let landed = false;
  $effect(() => {
    if (landed || !relay) return;
    landed = true;
    if (live && landing === "verified") { const words = linkCheckedWords(relay); wake(words); relaySaid = words; }
    if (live && landing === "unverified") refuse(LINK_FAILED);
  });
  /* #1810 W-F7: the landing's words belong to the arrival. Leaving the tab
     spends them, so coming back does not say them again. */
  $effect(() => {
    if (tab === "relay") return;
    if (relaySaid.startsWith("address checked")) relaySaid = "";
    if (relayProblem === LINK_FAILED) relayProblem = null;
  });
  onMount(() => {
    const followHash = () => { if (window.location.hash === "#mail") tab = "relay"; };
    window.addEventListener("hashchange", followHash);
    return () => window.removeEventListener("hashchange", followHash);
  });

  /* ── sign-in methods and the recent-authentication callout (§17) ─────── */
  const hasPassword = $derived(methods?.local.set ?? false);
  const identities = $derived(methods?.oidc ?? []);
  let action = $state(/** @type {string | null} */ (null));
  let methodOpen = $state(false);
  let currentPassword = $state("");
  let newPassword = $state("");
  const methodCard = $state(card());
  /** Whether this visit is standing on a step-up proof for `action`. */
  let proven = $state(false);

  const methodTitle = $derived.by(() => {
    if (!action) return "";
    if (action === "password_set") return "Set a password";
    if (action === "password_change") return "Change your password";
    if (action === "password_remove") return "Remove your password?";
    if (action === "link_oidc") return "Link your identity provider";
    const identity = identities.find((one) => `unlink:${one.id}` === action);
    return `Unlink ${identity ? issuerHost(identity.issuer) : "this provider"}?`;
  });
  const wantsNew = $derived(action === "password_set" || action === "password_change");
  const confirmLabel = $derived(
    action === "password_remove" ? "remove it"
      : action === "link_oidc" ? "continue to your provider →"
        : action?.startsWith("unlink:") ? "unlink it" : "save it",
  );

  /** @param {string} next */
  function openMethod(next) {
    action = next;
    currentPassword = "";
    newPassword = "";
    methodCard.problem = null;
    proven = false;
    methodOpen = true;
  }

  /* Back from the provider with a proof for the action they left to do
     (ADR-0023 §5): the callout opens again, ready to finish it. */
  let reopened = false;
  $effect(() => {
    if (!resumed || reopened || !methods) return;
    reopened = true;
    openMethod(resumed);
    proven = true;
  });

  async function toProvider() {
    if (!action) return;
    await proveAtProvider(action, methodCard);
  }

  /* The change itself (./sign-in-methods.svelte.js); the callout closes and the wake says it. */
  const confirmCallout = () => changeMethod(action, { hasPassword, currentPassword, newPassword }, {
    card: methodCard,
    landed: () => (methodOpen = false),
    wake,
    keep: (fresh) => (methods = fresh),
  });

  /* ── where you're signed in ───────────────────────────────────────────── */
  let sessionProblem = $state(/** @type {string | null} */ (null));
  let everywhereProblem = $state(/** @type {string | null} */ (null));
  const now = new Date().toISOString();

  /* Set while a sign-out request is out, and kept once this device has left:
     a second press then sends nothing, and after this session has ended any
     request would answer 401 and sign the reader straight back in through
     the provider (#1439). */
  const signing = leaving();

  /** @param {Sessions[number]} row */
  const signOutOf = (row) => signOutDevice(row, {
    leaving: signing, descendFrom: onsignedout,
    begun: () => (sessionProblem = null),
    dropped: () => (sessions = sessions.filter((one) => one.id !== row.id)),
    failed: () => (sessionProblem = `still signed in on ${row.device} — try again`),
    wake,
  });

  const signOutEverywhereNow = () => signOutAll({
    leaving: signing, descendFrom: onsignedout,
    begun: () => (everywhereProblem = null),
    failed: () => (everywhereProblem = "still signed in — try again"),
  });

  /** @param {string} device */
  const onPhone = (device) => /iphone|android|ipad|phone/i.test(device);

  /* round-3 §3.7: the pocket's linked-provider meta drops the year -- the
     desk keeps `helm.js`'s `on()` in full. */
  /** @param {string} iso */
  const onNoYear = (iso) => on(iso).replace(/ \d{4}$/, "");

  onMount(async () => {
    const parameters = new URLSearchParams(location.search);
    if (fixtures) {
      scene = parameters.get("sent") ?? "some";
      sent = scene === "none" ? [] : SENT_LATELY_FIXTURE;
      if (parameters.get("tab") === "sent") tab = "sent";
    } else {
      try {
        sent = await readSentLately();
      } catch {
        sent = null;
      }
    }
    alertsAvailable = alertsSupported();
    if (alertsAvailable) browserAlerts = Boolean(await syncAlerts());
  });
  /* The gate's both-off scene: email reminders off in the loaded view. */
  $effect(() => {
    if (scene === "off" && view?.reminders.emailEnabled) {
      view = { ...view, reminders: { ...view.reminders, emailEnabled: false } };
    }
  });
</script>

<svelte:window bind:innerWidth={width} />
<div class="st-pocket">
  <Sky />
  <main class="st-column">
    <header class="st-head p-land" style:--i="0">
      <h1 class="p-title">Settings</h1>
      <p class="st-levers p-prose">your controls, and only yours</p>
    </header>

    <!-- The desk's own failed-read note lives in its .page, which this
         dialect hides, so the phone says it here (#1195). -->
    {#if screenProblem && !view}
      <p class="st-problem p-prose" role="alert">{screenProblem}
        {#if onretry}<button class="p-pill filled" onclick={onretry}>try again</button>{/if}</p>
    {/if}

    <!-- YOU, with how you sign in folded in (§2.7 step 2). -->
    <section class="p-card" style:--i="1" aria-labelledby="st-you">
      <h2 class="p-caps" id="st-you">You</h2>
      {#if view}
        <div class="st-id">
          <span class="st-avatar" aria-hidden="true"><span>{initials}</span></span>
          <div class="st-who">
            <b>{view.user?.displayName ?? ""}</b>
            <span>{view.user?.email ?? ""}</span>
          </div>
        </div>
        <h3 class="st-sub p-caps" id="st-methods">Sign-in methods</h3>
        <div class="st-rows" data-row-group>
          {#if methods}
            {#if hasPassword}
              <Row title="password" meta={`set${methods.local.changedAt ? ` · changed ${on(methods.local.changedAt)}` : ""}`}
                   acts={[
                     { label: "change", name: "Change your password", tone: "accent", onact: () => openMethod("password_change") },
                     { label: "remove", name: "Remove your password", danger: true, onact: () => openMethod("password_remove") },
                   ]}>
                {#snippet mark()}<span class="st-glyph">✱</span>{/snippet}
              </Row>
            {:else}
              <Row title="password" meta="not set">
                {#snippet mark()}<span class="st-glyph off">✱</span>{/snippet}
                {#snippet below()}<button class="p-pill act-accent" onclick={() => openMethod("password_set")}>set a password</button>{/snippet}
              </Row>
            {/if}
            {#each identities as identity (identity.id)}
              <Row title={issuerHost(identity.issuer)} meta={`provider · linked ${onNoYear(identity.linkedAt)}`}
                   acts={[{ label: "unlink", name: `Unlink ${issuerHost(identity.issuer)}`, danger: true,
                            onact: () => openMethod(`unlink:${identity.id}`) }]}>
                {#snippet mark()}<span class="st-glyph">⌘</span>{/snippet}
              </Row>
            {/each}
            {#if providerOffered && identities.length === 0}
              <Row title="identity provider" meta="not linked">
                {#snippet mark()}<span class="st-glyph off">⌘</span>{/snippet}
                {#snippet below()}<button class="p-pill act-accent" onclick={() => openMethod("link_oidc")}>link your provider →</button>{/snippet}
              </Row>
            {/if}
            <!-- #1033: nobody chooses the second factor, so this row carries a
                 value, not a switch. The instance's relay decides it. -->
            <Row title="email approval" metaFace="ui"
                 meta={emailApproval ? "every password sign-in" : "no mail relay set up"}
                 trail={emailApproval ? "on" : "off"} trailTone={emailApproval ? "var(--ok-text)" : ""}>
              {#snippet mark()}<span class="st-glyph">✉</span>{/snippet}
            </Row>
          {:else if !methodsProblem}
            <div class="p-unlit"></div><div class="p-unlit"></div>
          {/if}
        </div>
        {#if methodsProblem}<p class="p-error" role="alert">{methodsProblem}</p>{/if}
      {:else}
        <div class="p-unlit"></div><div class="p-unlit"></div><div class="p-unlit"></div>
      {/if}
    </section>

    <!-- YOUR SKY: five tiles, the chosen one ringed (§2.7 step 3). -->
    <section class="p-card" style:--i="2" aria-labelledby="st-sky">
      <h2 class="p-caps" id="st-sky">Your sky</h2>
      <div class="st-packs" role="group" aria-labelledby="st-sky">
        {#each PACKS as [name, title, line, ground, [sun, warm, ok, upcoming]] (name)}
          <button class="st-pack" aria-pressed={active === name} aria-label="{title} — {line}" onclick={() => onpickpack(name)}>
            <span class="st-swatch" style:background={ground} aria-hidden="true">
              <i class="st-sun" style:background={sun}></i>
              <i style="left:58px;top:30px;width:7px;height:7px;background:{warm}"></i>
              <i style="left:78px;top:14px;width:5px;height:5px;background:{ok}"></i>
              <i style="left:92px;top:38px;width:4px;height:4px;background:{upcoming}"></i>
            </span>
            <span class="st-packname" aria-hidden="true">{title}</span>
          </button>
        {/each}
      </div>
      <h3 class="p-caps st-textsize" id="st-textsize">Text size</h3>
      <!-- #1180, owner 2026-10-21: one column on a phone, so "extra large" at its own size fits a 360px screen. -->
      <Tiles choices={[...TEXT_SIZE_CHOICES]} value={textSize} label="Text size" cols={width < 430 ? 1 : 4} onpick={onpicktextsize} />
      {#if view}
        <PlanetsGroup dialect="pocket" household={view.household} today={view.today} {labelDays} {skyDriver} {planetSize} firstWarningDays={view.user?.firstWarningDays ?? null} onpreview={onpreviewlabeldays} onpick={onpicklabeldays} onpickdriver={onpickskydriver} onpicksize={onpickplanetsize} />
      {/if}
      <!-- Under the packs, where the desk card has it (#1189). -->
      <button class="st-watch" onclick={watchTour}>↻ watch the tour</button>
    </section>

    <!-- MAIL, three tabs (§20, §22 under 560px; #1509, direction N): the
         relay, then what used to be the Reminders card's two. -->
    <section class="p-card" style:--i="3" id="p-mail" aria-labelledby="st-mail" data-st="reminders">
      <div class="st-cardhead">
        <h2 class="p-caps" id="st-mail">Mail</h2>
        <div class="p-tabs" role="tablist" aria-labelledby="st-mail">
          <button role="tab" id="st-tab-relay" aria-selected={tab === "relay"} aria-controls="st-panel-relay"
                  tabindex={tab === "relay" ? 0 : -1} onclick={() => (tab = "relay")} onkeydown={tabKey}>your relay</button>
          <button role="tab" id="st-tab-reminders" aria-selected={tab === "reminders"} aria-controls="st-panel-reminders"
                  tabindex={tab === "reminders" ? 0 : -1} onclick={() => (tab = "reminders")} onkeydown={tabKey}>reminders</button>
          <button role="tab" id="st-tab-sent" aria-selected={tab === "sent"} aria-controls="st-panel-sent"
                  tabindex={tab === "sent" ? 0 : -1} onclick={() => (tab = "sent")} onkeydown={tabKey}>sent lately</button>
        </div>
      </div>

      <div role="tabpanel" id="st-panel-relay" aria-labelledby="st-tab-relay" hidden={tab !== "relay"}>
        <!-- Drawn only while chosen, as on the desk; what the member did on it
             (a rotate in flight, a check just sent) is this page's state, so a
             switch away and back finds it as it was. -->
        {#if tab !== "relay"}
          <!-- another tab is showing -->
        {:else if relay && shape}
          <div class="rl-column">
            {#if shape.unavailable}
              <!-- #1810 W-R1: the read failed, so none of the relay's parts are
                   drawn; the page's problem-and-retry, scoped to this read. -->
              <p class="st-problem p-prose" role="alert" tabindex="-1" bind:this={notReadLine}>{RELAY_NOT_READ}
                <button class="p-pill filled" disabled={retrying} onclick={retryRead}>try again</button></p>
            {:else}
              <button class="st-address rl-address {shape.dish}" disabled={!shape.mailbox} onclick={() => copyRelayAddress(relay.address)}
                      aria-label={relayAddressLabel(relay.address)}>
                <span class="st-dish" aria-hidden="true"><span></span><span></span><i></i></span>
                <span class="st-addr">{relay.address}</span>
                <span class="st-copy" aria-hidden="true">{shape.mailbox ? "copy" : ""}</span>
              </button>
            {/if}
            {#if shape.unavailable}
              <!-- said above -->
            {:else if !shape.mailbox}
              {#if shape.unset}
                <p class="p-sub st-guide" role="status">
                  {#if admin}{NO_MAILBOX_ADMIN} · <a href={`${resolve("/administration")}#ad-mail`}>{NO_MAILBOX_LINK}</a>{:else}{NO_MAILBOX_MEMBER}{/if}
                </p>
              {/if}
              <div class="st-rows st-flush">
                <Row title="status" metaFace="ui" meta={shape.status} key="relay-status">
                  {#snippet mark()}<span class="p-body ended"></span>{/snippet}
                </Row>
              </div>
            {:else}
              {#if !shape.usable}<p class="p-sub st-guide" role="status">{READY_WORDS}</p>{/if}
              <div class="st-rows st-flush">
                <Row title="status" metaFace="ui" meta={shape.status} key="relay-status">
                  {#snippet mark()}<span class="p-body {shape.tone === 'on' ? 'ok breathing' : shape.tone === 'warm' ? 'soon' : 'ended'}"></span>{/snippet}
                </Row>
                {#if shape.usable}
                  <Row title="last received" meta={relay.lastReceived === "nothing yet" ? NOTHING_YET : relay.lastReceived}>
                    {#snippet mark()}<span class="st-glyph off">✉</span>{/snippet}
                  </Row>
                  <Row title="ingest" meta={relay.ingest} trail={relayPaused ? "paused" : "on"}
                       trailTone={relayPaused ? "var(--warm-text)" : "var(--ok-text)"}>
                    {#snippet mark()}<span class="p-body {relayPaused ? 'soon' : 'ok'}"></span>{/snippet}
                  </Row>
                {/if}
                <Row title="waiting for review" meta="in your inbox" trail={String(view?.waiting ?? 0)} bead={(view?.waiting ?? 0) > 0}
                     trailName="{view?.waiting ?? 0} waiting" href={resolve("/inbox")}>
                  {#snippet mark()}<span class="p-paper">◆</span>{/snippet}
                </Row>
              </div>
              {#if relay.adminPaused}<p class="p-sub st-said" role="status">{ADMIN_PAUSED_WORDS}</p>{/if}
              {#if shape.usable}
                <div class="rl-acts">
                  <ArmButton label={working === "rotate" ? "rotating…" : "rotate address"} armedLabel="tap again" name="Rotate your relay address"
                             danger={false} class="act-warm" disabled={working !== null} onfire={() => act("rotate")}
                             onarm={(on) => (armedRotate = on)} />
                  <button class="p-pill {relayPaused ? 'act-ok' : ''}" disabled={working !== null || relay.adminPaused}
                          onclick={() => act(relayPaused ? "resume" : "pause")}>
                    {working === "pause" ? "pausing…" : working === "resume" ? "resuming…" : relayPaused ? "resume" : "pause ingest"}</button>
                </div>
                {#if armedRotate}<p class="p-sub st-said" role="status">{ARMED_WORDS}</p>{/if}
              {/if}

              <h3 class="p-caps st-sub">Sending addresses</h3>
              <div class="rl-fields">
                {#if sender && row}
                  <div class="rl-field">
                    <span class="rl-label">sending from</span>
                    <span class="rl-value">{sender.address}</span>
                  </div>
                  <div class="rl-field" tabindex="-1" bind:this={checkField}>
                    <span class="rl-label">sender check</span>
                    <b class:ok={row.tone === "ok"} class:warm={row.tone === "warm"}>{row.says}{#if row.link}&#32;· <a href={resolve("/inbox")}>{row.link.text}</a>{/if}</b>
                  </div>
                {/if}
                <!-- The extras stand on their own (#1650 review), rows or not. -->
                {#each extras as extra (extra.id)}
                  {@const line = extraRow(extra)}
                  <div class="rl-field rl-extra">
                    <span class="rl-value">{extra.address}</span>
                    <b class:ok={line.tone === "ok"} class:warm={line.tone === "warm"}>{line.says}</b>
                    <div class="rl-extra-acts">
                      {#if line.canCheck}<button class="p-pill act-accent" disabled={senderBusy !== null} onclick={() => checkOne(extra)}>{SEND_CHECK}</button>{/if}
                      <ArmButton label={REMOVE} armedLabel="tap again" name={`Remove ${extra.address}`} disabled={senderBusy !== null}
                                 onfire={() => removeOne(extra)}
                                 onarm={(on) => { if (on) armedRemove = extra.id; else if (armedRemove === extra.id) armedRemove = null; }} />
                    </div>
                    {#if armedRemove === extra.id}<p class="p-sub st-said" role="status">{removeArmedWords(extra)}</p>{/if}
                  </div>
                {/each}
              </div>
              <div class="rl-add">
                <input class="p-input" type="email" autocomplete="email" placeholder={ADD_PLACEHOLDER} aria-label={ADD_PLACEHOLDER}
                       bind:value={typed} disabled={full} onkeydown={(event) => { if (event.key === "Enter") addOne(); }} />
                <button class="p-pill filled wide" disabled={senderBusy !== null || full || !typed.trim()} onclick={addOne}>{ADD}</button>
                {#if full}<p class="rl-value quiet rl-limit">{AT_LIMIT}</p>{/if}
              </div>
              {#if row?.button}
                <button class="p-pill act-accent wide rl-check" bind:this={checkButton} disabled={sending} onclick={sendCheck}>
                  {sending ? SENDING : row.button}</button>
              {/if}
            {/if}
            {#if relaySaid}<p class="p-sub st-said">{relaySaid}</p>{/if}
            {#if relayProblem}<p class="p-error" role="alert" tabindex="-1" bind:this={problemLine}>{relayProblem}</p>{/if}
            {#if unread.length}
              <!-- #434: arrived-but-unreadable mail, as the inbox's failed rows. -->
              <section class="rl-failed" aria-labelledby="rl-failed">
                <h2 class="p-caps st-sub" id="rl-failed">couldn’t be read<span class="p-count">{unread.length}</span></h2>
                <div class="st-rows st-flush" data-row-group>
                  {#each unread as failure (failure.id)}
                    <FailedRow {failure} onremove={removeFailed} />
                  {/each}
                </div>
              </section>
            {/if}
          </div>
        {:else}
          <div class="p-unlit"></div><div class="p-unlit"></div>
        {/if}
      </div>

      <div role="tabpanel" id="st-panel-reminders" aria-labelledby="st-tab-reminders" hidden={tab !== "reminders"}>
        {#if view}
          <div class="st-rows">
            <Row title="email reminders" meta={reminderCard.busy ? "saving…" : emailOn ? "on · to " + (view.user?.email ?? "you") : "off"}>
              {#snippet mark()}<span class="st-glyph" class:off={!emailOn}>✉</span>{/snippet}
              {#snippet end()}
                <button class="st-switch p-switch" role="switch" aria-checked={emailOn} aria-busy={reminderCard.busy}
                        aria-label="Email reminders" onclick={toggleEmail}><i></i></button>
              {/snippet}
            </Row>
            <Row title="browser alerts · this device" metaFace="ui"
                 meta={!alertsAvailable ? "not available in this browser" : alertsCard.busy ? "waiting for your browser…" : browserAlerts ? "on" : "off"}>
              {#snippet mark()}<span class="st-glyph" class:off={!browserAlerts}><svg class="st-icon" width="16" height="17" viewBox="0 0 16 17" aria-hidden="true"><path d="M3 12V7.5a5 5 0 0 1 10 0V12l1.5 1.8h-13z"/><path d="M6.3 15.6a1.8 1.8 0 0 0 3.4 0"/></svg></span>{/snippet}
              {#snippet end()}
                <button class="st-switch p-switch" role="switch" aria-checked={browserAlerts} aria-busy={alertsCard.busy}
                        aria-label="Browser alerts on this device" disabled={!alertsAvailable} onclick={toggleAlerts}><i></i></button>
              {/snippet}
            </Row>
            <!-- #1151 W2-Q6: values only, same as the desk — no picker. -->
            <Row title="first warning" meta="before it’s due"
                 trail={daysWord(view.reminders.firstWarningDays ?? 0)} trailTone="var(--accent-text)">
              {#snippet mark()}<span class="p-body soon"></span>{/snippet}
            </Row>
            <Row title="final warning" meta={view.reminders.finalWarningDays === 0 ? "the day itself" : "before it’s due"}
                 trail={daysWord(view.reminders.finalWarningDays ?? 0)} trailTone="var(--accent-text)">
              {#snippet mark()}<span class="p-body over"></span>{/snippet}
            </Row>
            <Row title="outbound mail" meta="administrator’s setting" metaFace="ui"
                 trail={view.reminders.outboundMail}
                 trailTone={view.reminders.outboundMail === "configured" ? "var(--ok-text)" : "var(--warm-text)"}>
              {#snippet mark()}<span class="st-glyph">↗</span>{/snippet}
            </Row>
          </div>
          {#if reminderCard.problem}<p class="p-error" role="alert">{reminderCard.problem}</p>{/if}
          {#if alertsCard.problem}<p class="p-error" role="alert">{alertsCard.problem}</p>{/if}
        {:else}
          <div class="p-unlit"></div><div class="p-unlit"></div><div class="p-unlit"></div>
        {/if}
      </div>

      <div role="tabpanel" id="st-panel-sent" aria-labelledby="st-tab-sent" hidden={tab !== "sent"}>
        {#if bothOff}
          <p class="st-warm p-prose" role="status">both off · nothing will be sent</p>
        {/if}
        {#if sent === null}
          <p class="st-say p-prose">Couldn’t load what’s been sent. Reminders still go out as set.</p>
        {:else if sent.length === 0}
          <p class="p-empty">nothing sent yet</p>
        {:else}
          <div class="st-rows st-sent">
            {#each sent as row (row.id)}
              <Row title={row.itemName} meta={sentMeta(row)} trail={when(row.at).slice(0, 6)} trailSub={when(row.at).slice(7)}
                   href={resolve(`/home?item=${encodeURIComponent(row.itemId)}`)}>
                {#snippet mark()}
                  <span class="st-sentmark" class:failed={row.status === "failed"} class:retry={row.status === "retry"}>
                    {#if row.channel === "email"}
                      <svg width="18" height="14" viewBox="0 0 18 14" aria-hidden="true"><rect x=".75" y=".75" width="16.5" height="12.5" rx="2"/><path d="M1.5 2l7.5 6 7.5-6"/></svg>
                    {:else}
                      <svg width="16" height="17" viewBox="0 0 16 17" aria-hidden="true"><path d="M3 12V7.5a5 5 0 0 1 10 0V12l1.5 1.8h-13z"/><path d="M6.3 15.6a1.8 1.8 0 0 0 3.4 0"/></svg>
                    {/if}
                  </span>
                {/snippet}
                {#snippet below()}
                  {#if row.status === "failed"}<p class="st-why over">couldn’t send · {row.reason ?? "no reason given"}</p>{/if}
                  {#if row.status === "retry"}<p class="st-why warm">still trying · {row.reason ?? "no reason given"}</p>{/if}
                {/snippet}
              </Row>
            {/each}
          </div>
        {/if}
      </div>
    </section>

    <!-- YOUR SYSTEMS (§2.7 step 6): each row is the way into one. -->
    <section class="p-card" style:--i="5" aria-labelledby="st-systems">
      <h2 class="p-caps" id="st-systems">Your systems</h2>
      {#if view}
        <div class="st-rows st-flush">
          {#each view.memberships as membership (membership.id)}
            <Row title={membership.name}
                 meta={`${membership.memberCount === undefined || membership.memberCount === null ? "? members" : plural(membership.memberCount, "member")} · ${plural(membership.itemCount, "item")}`}
                 trail={membership.role} trailTone={membership.role === "owner" ? "var(--accent-text)" : ""}
                 href={resolve("/household/[id]", { id: membership.id })}>
              {#snippet mark()}
                <svg class="st-system" width="24" height="24" viewBox="0 0 26 26" aria-hidden="true"><circle cx="13" cy="13" r="10" fill="none"/><circle class="st-sysbody" cx="13" cy="13" r="2.6" style:fill="var({membership.primary ? "--sun" : "--ink-mid"})"/></svg>
              {/snippet}
            </Row>
          {/each}
        </div>
      {:else}
        <div class="p-unlit"></div><div class="p-unlit"></div>
      {/if}
    </section>

    <!-- WHERE YOU'RE SIGNED IN (§2.7 step 7): sign out is management, so a
         tap opens the row (review round §1.1); every device at once arms. -->
    <section class="p-card danger st-sessions" style:--i="6" aria-labelledby="st-signedin">
      <h2 class="p-caps" id="st-signedin">Where you’re signed in</h2>
      <div class="st-rows st-flush" data-row-group>
        {#each sessions as row (row.id)}
          <Row title={row.device}
               meta={row.current ? "this device" : row.lastSeenAt ? `last seen ${agoLong(row.lastSeenAt, now)}` : "never used"}
               acts={[{ label: "sign out", name: `Sign out of ${row.device}${row.current ? " (this device)" : ""}`, danger: true, onact: () => signOutOf(row) }]}>
            {#snippet mark()}
              <span class="st-device" class:here={row.current}>
                {#if onPhone(row.device)}
                  <svg width="14" height="20" viewBox="0 0 14 20" aria-hidden="true"><rect x=".75" y=".75" width="12.5" height="18.5" rx="2.5"/><path d="M5 16.5h4"/></svg>
                {:else}
                  <svg width="20" height="16" viewBox="0 0 20 16" aria-hidden="true"><rect x="1.75" y=".75" width="16.5" height="11" rx="1.5"/><path d="M.5 15h19"/></svg>
                {/if}
              </span>
            {/snippet}
          </Row>
        {/each}
        {#if sessions.length === 0 && !sessionsProblem}
          <div class="p-unlit"></div>
        {/if}
      </div>
      {#if sessionProblem}<p class="p-error" role="alert">{sessionProblem}</p>{/if}
      {#if sessionsProblem}<p class="p-error" role="alert">{sessionsProblem}</p>{/if}
      <p class="st-hint p-prose" aria-hidden="true">tap a device to sign it out</p>
      <div class="st-foot">
        <ArmButton label="sign out of every device →" armedLabel="tap again to sign out everywhere" wide
                   onfire={signOutEverywhereNow} />
        {#if everywhereProblem}<p class="p-error" role="alert">{everywhereProblem}</p>{/if}
        <p class="st-everywhere p-prose">This signs Orbit out everywhere{#if providerSession}, and signs you out of your sign-in provider in this browser only: your other devices stay signed in at the provider{/if}.</p>
      </div>
    </section>
  </main>

  <!-- The recent-authentication callout (§17): the door's card, asking the
       reader to prove it is them before a sign-in method changes. -->
  <Sheet bind:open={methodOpen} size="callout" title={methodTitle}>
    {#if action === "password_remove"}
      <p class="st-say p-prose">You’ll sign in with your identity provider from now on.</p>
    {:else if action?.startsWith("unlink:")}
      <p class="st-say p-prose">You’ll sign in with your password from now on.</p>
    {:else}
      <p class="st-say p-prose">Orbit asks you to confirm it’s you before a way in changes.</p>
    {/if}
    {#if hasPassword || proven}
      <form id="st-method-form" class="st-form" onsubmit={(event) => { event.preventDefault(); confirmCallout(); }}>
        {#if hasPassword}
          <label class="st-label" for="st-current">your current password</label>
          <input id="st-current" class="p-input st-input" type="password" autocomplete="current-password"
                 enterkeyhint={wantsNew ? "next" : "done"} bind:value={currentPassword}>
        {:else}
          <p class="st-proven p-prose">✓ your identity provider confirmed it’s you</p>
        {/if}
        {#if wantsNew}
          <label class="st-label" for="st-new">new password</label>
          <input id="st-new" class="p-input st-input" type="password" autocomplete="new-password"
                 enterkeyhint="done" bind:value={newPassword}>
        {/if}
      </form>
    {/if}
    {#if methodCard.problem}<p class="p-error" role="alert">{methodCard.problem}</p>{/if}
    {#snippet foot()}
      {#if hasPassword || proven}
        <button class="p-pill filled" type="submit" form="st-method-form"
                disabled={methodCard.busy || (hasPassword && !currentPassword) || (wantsNew && !newPassword)}>
          {methodCard.busy ? "saving…" : confirmLabel}</button>
      {:else}
        <button class="p-pill filled" onclick={toProvider}>confirm with your identity provider →</button>
      {/if}
    {/snippet}
  </Sheet>
</div>

<style>
  /* THE DIALECT SWITCH: the same query as $lib/pocket/media.js. The desk's
     sky and cards go; its chrome stays, because on a phone Chrome.svelte
     draws the kit's top chrome and the hatch. */
  .st-pocket{display:none}
  @media (max-width:839.98px), (max-height:479.98px){
    .st-pocket{display:block;position:relative;min-height:100dvh}
    :global(.helm-page > .page){display:none}
    :global(div.helm-page){min-height:0}
  }

  .st-column{position:relative;z-index:2;box-sizing:border-box;max-width:var(--p-column);margin:0 auto;
    padding:calc(var(--p-chrome) + env(safe-area-inset-top) + 8px) var(--p-gutter)
      calc(96px + env(safe-area-inset-bottom))}
  .st-head{margin:4px 0 20px}
  .st-levers{margin:8px 0 0;color:var(--ink-quiet)}
  .st-problem{margin:16px 0 0;display:flex;flex-wrap:wrap;gap:12px;align-items:center;color:var(--warm-text)}

  /* Rows run to the card's edge, as the household's do. */
  .st-rows{margin:0 calc(var(--p-card-pad) * -1)}
  .st-flush{margin-bottom:-8px}

  /* YOU: the avatar ring with a slow body on it, the desk's accent orbit. */
  .st-id{display:flex;align-items:center;gap:14px;margin:0 0 4px}
  .st-avatar{position:relative;flex:none;box-sizing:border-box;width:44px;height:44px;border-radius:50%;
    border:1.5px solid var(--accent);background:var(--panel);display:grid;place-items:center;
    font:600 var(--p-type-meta)/1 var(--mono);color:var(--ink)}
  .st-avatar::after{content:"";position:absolute;inset:-6px;border-radius:50%;
    background:radial-gradient(circle at 50% 0, var(--accent) 0 2.5px, transparent 3px);
    animation:st-orbit 14s linear infinite}
  @keyframes st-orbit{to{transform:rotate(360deg)}}
  :global([data-theme=retrograde]) .st-avatar{box-shadow:0 0 10px -2px var(--bloom)}
  .st-who{min-width:0;display:flex;flex-direction:column;gap:2px}
  .st-who b{font:600 var(--p-type-sheet)/1.25 var(--display);color:var(--ink);overflow-wrap:anywhere}
  .st-who span{font:var(--p-type-meta)/1.4 var(--mono);color:var(--ink-quiet);overflow-wrap:anywhere}
  .st-sub{margin:20px 0 4px}
  .st-glyph{font:var(--p-type-body)/1 var(--mono);color:var(--accent-text)}
  .st-glyph.off{color:var(--ink-quiet)}
  .st-icon{display:block;fill:none;stroke:currentColor;stroke-width:1.4;stroke-linecap:round;stroke-linejoin:round}

  /* YOUR SKY: 112x88 tiles in a strip that scrolls sideways (§2.7 step 3). */
  .st-packs{display:flex;gap:10px;overflow-x:auto;scroll-snap-type:x mandatory;scrollbar-width:none;
    margin:0 calc(var(--p-card-pad) * -1);padding:4px var(--p-card-pad) 6px;
    scroll-padding:0 var(--p-card-pad)}
  .st-packs::-webkit-scrollbar{display:none}
  .st-textsize{margin:18px 0 0}
  .st-watch{appearance:none;display:flex;align-items:center;min-height:var(--p-hit);margin-top:4px;padding:0;
    border:0;background:none;cursor:pointer;font:var(--p-type-meta)/1.4 var(--mono);color:var(--accent-text)}
  .st-pack{appearance:none;flex:none;width:112px;height:88px;padding:0;border:0;background:none;cursor:pointer;
    display:flex;flex-direction:column;gap:6px;scroll-snap-align:start;-webkit-tap-highlight-color:transparent}
  .st-swatch{position:relative;display:block;width:112px;height:62px;border-radius:12px;overflow:hidden;
    border:1px solid var(--line);box-sizing:border-box;
    transition:outline-color var(--p-arm),transform var(--p-spring) var(--p-ease)}
  .st-swatch i{position:absolute;border-radius:50%}
  .st-swatch .st-sun{left:12px;top:12px;width:30px;height:30px;animation:st-sunrise 6s ease-in-out infinite alternate}
  @keyframes st-sunrise{to{transform:translate(4px, -2px)}}
  .st-packname{font:var(--p-type-meta)/1.2 var(--mono);color:var(--ink-mid);text-align:left;padding-left:2px;
    white-space:nowrap}
  .st-pack[aria-pressed=true] .st-swatch{outline:2px solid var(--accent);outline-offset:2px}
  .st-pack[aria-pressed=true] .st-packname{color:var(--accent-text)}
  .st-pack:active .st-swatch{transform:scale(.96)}
  .st-pack{border-radius:12px}
  .st-pack:focus-visible{outline:2px solid var(--accent);outline-offset:3px}
  :global([data-theme=retrograde]) .st-pack[aria-pressed=true] .st-swatch{box-shadow:0 0 12px -2px var(--bloom)}

  /* REMINDERS' head: §22 under 560px, the pair wraps under the heading. */
  .st-cardhead{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 12px;margin:0 0 8px}
  .st-cardhead .p-caps{margin:0}
  /* #1509: three tabs since the relay joined; on the narrowest phones a
     label wraps inside its 44px tab rather than pushing the strip off the card. */
  .st-cardhead .p-tabs button{min-width:0;white-space:normal}
  [role=tabpanel]{animation:st-panel 240ms var(--p-ease) both}
  @keyframes st-panel{from{opacity:0;transform:translateY(4px)}}

  /* The switch is kit.css's .p-switch, the household's own; saving,
     disabled and the focus ring are this screen's. */
  /* Saving: the knob breathes while the answer is out. */
  .st-switch[aria-busy=true] i::after{animation:p-breathe 1.2s ease-in-out infinite}
  .st-switch:disabled{cursor:default;opacity:.45}
  /* The ring on the button itself, round the drawn track. */
  .st-switch{border-radius:18px}
  .st-switch:focus-visible{outline:2px solid var(--accent);outline-offset:-5px}

  /* SENT TO YOU LATELY (§2.8). */
  .st-warm{margin:4px 0 8px;color:var(--warm-text)}
  .st-say{margin:4px 0 12px;color:var(--ink-mid)}
  .st-sent{margin-bottom:-8px}
  .st-sentmark{display:grid;place-items:center;color:var(--ink-quiet)}
  .st-sentmark svg{fill:none;stroke:currentColor;stroke-width:1.4;stroke-linecap:round;stroke-linejoin:round}
  .st-sentmark.failed{color:var(--overdue)}
  .st-sentmark.retry{color:var(--warm-text)}
  .st-why{flex:1 1 100%;margin:-6px 0 0;font:var(--p-type-meta)/1.5 var(--ui)}
  .st-why.over{color:var(--overdue-text)}
  .st-why.warm{color:var(--warm-text)}
  .st-sent :global(.p-row-below:not(:has(*))){display:none}

  /* YOUR RELAY: the address as a dashed pill with the dish listening in it. */
  .st-address{appearance:none;box-sizing:border-box;width:100%;min-height:52px;margin:0 0 4px;padding:6px 14px 6px 10px;
    display:flex;align-items:center;gap:10px;border-radius:26px;cursor:pointer;
    border:1px dashed color-mix(in srgb, var(--accent) 55%, var(--line));
    background:color-mix(in srgb, var(--accent) 6%, var(--panel));-webkit-tap-highlight-color:transparent;
    transition:background-color 120ms,border-color 120ms}
  .st-address:active{background:color-mix(in srgb, var(--accent) 16%, var(--panel));border-style:solid}
  .st-address:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
  .st-address:disabled{cursor:default;border-color:var(--line);background:var(--panel)}
  .st-address:disabled :is(.st-addr, .st-copy){color:var(--ink-quiet)}
  .st-addr{flex:1;min-width:0;text-align:left;font:var(--p-type-meta)/1.35 var(--mono);color:var(--accent-text);
    overflow-wrap:anywhere}
  /* #1137: --ink-quiet reads 4.49:1 here on after dark (the accent-tinted
     dashed pill lightens the card's own ground), under the 4.5:1 floor — the
     same step up .st-packname (below) already uses for a quiet label on
     this screen. --ink-mid clears the law on every pack with room to spare. */
  .st-copy{flex:none;font:var(--p-type-caps)/1 var(--mono);letter-spacing:var(--p-type-caps-track);
    text-transform:uppercase;color:var(--ink-mid)}
  .st-dish{position:relative;flex:none;width:28px;height:28px}
  .st-dish i{position:absolute;inset:11px;border-radius:50%;background:var(--ok)}
  .st-dish span{position:absolute;inset:0;border:1px solid var(--ok);border-radius:50%;opacity:0;
    animation:st-listen 3s ease-out infinite}
  .st-dish span + span{animation-delay:1.5s}
  @keyframes st-listen{0%{transform:scale(.35);opacity:.9}100%{transform:scale(1);opacity:0}}

  .st-system{overflow:visible}
  .st-system circle:first-child{stroke:var(--chart-line, var(--line));stroke-width:1.2}

  /* WHERE YOU'RE SIGNED IN: the danger card; this device's mark is lit. */
  .st-device{display:grid;place-items:center;color:var(--ink-quiet)}
  .st-device svg{fill:none;stroke:currentColor;stroke-width:1.4;stroke-linecap:round}
  .st-device.here{color:var(--ok)}
  .st-hint{margin:10px 0 0;color:var(--ink-quiet)}
  .st-foot{margin:12px 0 0}
  .st-everywhere{margin:10px 0 0;color:var(--ink-quiet)}

  /* The callouts. */
  /* The fields are kit.css's .p-input; .st-input adds only the gap below each. */
  .st-form{display:flex;flex-direction:column}
  .st-label{display:block;font:var(--p-type-caps)/1.4 var(--mono);letter-spacing:var(--p-type-caps-track);
    text-transform:uppercase;color:var(--ink-quiet);margin:4px 0 6px}
  .st-input{margin:0 0 12px}
  .st-proven{margin:0 0 12px;color:var(--ok-text)}

  @media (prefers-reduced-motion:reduce){
    [role=tabpanel],.st-avatar::after,.st-swatch .st-sun,.st-dish span{animation:none}
    .st-dish span{opacity:.5}
  }
  /* ── your relay, the Mail card's first tab (#1509, direction N) ─────────
     The relay's old phone page's rules (label above value, §2.9: nothing
     wraps mid-word), and the mock-up's round-2 additions: the guide line,
     the dish still or off with the relay's state. */
  .st-guide{margin:0 0 10px;color:var(--ink-mid);white-space:normal;overflow:visible;text-overflow:clip}
  .st-guide a{display:inline-flex;align-items:center;min-height:var(--p-hit);color:var(--accent-text)}
  .st-said{margin:10px 0 0;color:var(--ink-mid);white-space:normal;overflow:visible;text-overflow:clip}
  .st-copy:empty{display:none}
  .st-address.off .st-dish i{background:var(--ink-faint)}
  .st-address.still .st-dish i{background:var(--warm)}
  .st-address.still .st-dish span,.st-address.off .st-dish span{animation:none;opacity:0}
  .rl-fields{margin:0}
  .rl-field{display:flex;flex-direction:column;gap:3px;padding:10px 2px;border-bottom:1px solid var(--line-soft)}
  .rl-label{font:var(--p-type-caps)/1.4 var(--mono);letter-spacing:var(--p-type-caps-track);text-transform:uppercase;
    color:var(--ink-quiet)}
  .rl-field b,.rl-value{font:500 var(--p-type-meta)/1.45 var(--mono);color:var(--ink);overflow-wrap:anywhere}
  .rl-value.quiet{font-weight:400;color:var(--ink-mid)}
  .rl-field b.ok{color:var(--ok-text)}
  .rl-field b.warm{color:var(--warm-text)}
  .rl-field b a{display:inline-flex;align-items:center;min-height:var(--p-hit);color:inherit;text-decoration:underline}
  .rl-check{margin:16px 0 0}
  /* #1650: an extra address, its state, then its pills; the add input and
     its button stack under the fields. */
  .rl-extra-acts{display:flex;flex-wrap:wrap;gap:var(--p-pill-gap);margin:6px 0 0}
  .rl-add{display:flex;flex-direction:column;gap:8px;margin:16px 0 0}
  .rl-add .p-pill:disabled{opacity:.55}
  .rl-limit{margin:0;font:var(--p-type-meta)/1.45 var(--mono)}
  .rl-acts{display:flex;flex-wrap:wrap;gap:var(--p-pill-gap);margin:14px 0 0}
  .rl-acts > :global(*){flex:1 1 40%;white-space:nowrap}
</style>
