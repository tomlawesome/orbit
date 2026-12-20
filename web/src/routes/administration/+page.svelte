<script>
  import { onMount, tick } from "svelte";
  import { invalidateAll } from "$app/navigation";
  import { readAdminScreen, readSignInMethods, startStepUp } from "$lib/data/workspace.js";
  import { createArm } from "$lib/arm.js";
  import { dismissRecoveryBundleWarning } from "$lib/pick.js";
  import { deletionNameMatches } from "$lib/data/household.js";
  import { SETUP_LINK_FIXTURES } from "$lib/data/fixtures/admin.js";
  import { galaxyOf } from "$lib/data/chart.js";
  import { NAME_LIMIT } from "$lib/arrival/stage.js";
  import { rollSeed, seedFromWorkspace } from "$lib/sky.js";
  import { mountStation } from "$lib/backdrops/station.js";
  import { ago, dayMonth, dayMonthYear, initials, plural } from "$lib/format.js";
  import Chrome from "$lib/Chrome.svelte";
  import PageSky from "$lib/PageSky.svelte";
  import { isPocket } from "$lib/pocket/media.js";
  import Pocket from "./pocket.svelte";
  import ChooserCard from "$lib/editing/ChooserCard.svelte";
  import {
    ALIAS_GRACE_DAYS, JOB_KINDS, JOB_STATES, SETUP_LINK_DAYS, blankMailDraft, providerAsk, probeWords, fetchNowRefusal, fetchNowWords, daysLeft, expired, failedHalvesOf,
    exportsKeptShort, freshInvite, gigabytes, jobCountsOf, jobMetaOf, jobsOf, lapses, mailDraftOf, megabytes, documentsOwed, storeSize, namesOf,
    notMailedWords, openFor, plainly, providerHost,
    bundleLineShown, sendWords, setupWords, stamp, systemDotsOf, tellsOf, testMetaOf, testVerdict,
    SENDING_HOW_HREF, SENDING_NOT_SET, blankSendDraft, importSkippedWords, mailboxSubmissionHost, sendDraftOf, sendingOutcomeWords, sendingRowsOf,
  } from "./words.js";
  import {
    card, commandMail, deleteSystemNow, inviteLocalUser, issueSetupLink, makeSystem, placePerson, restoreSystem, setAddress, setAdministrator, setDisabled,
    runMailTest, retryJob, saveSending, setArchiveStorage, setContact, setMailLimit, setUploadLimit,
  } from "./acts.svelte.js";
  import {
    canRemove, closeConfirm, loadProviders, openConfirm, providerRows, providerState, signedOutToo, tapRemove,
  } from "./providers.js";
  import "./administration.css";

  /**
   * Administration — mission control (#465). Built from
   * design/v19/administration.html (ratified §13): the instance from above.
   * Admins see everything by design (§11); admins can place anyone anywhere.
   * People come from the real /api/admin/users route; ownership and
   * membership counts are the #453 epic's admin surface and render from the
   * fixture until it lands. Each system's ring wears its REAL due-state dots
   * — the same truths its constellation shows on home (§12). §15: the relay
   * lives in one place — the helm's card; what stands here is MAIL
   * MACHINERY, joined to operations in a single panel.
   *
   * §15-2g: JOIN REQUESTS DO NOT APPEAR HERE. They live in household
   * management only — admin surfaces are for admin-only functions, and an
   * instance admin who needs owner powers simply sees the owner's household
   * screen for the system chosen on the dial. The /api/join-requests routes
   * and their server code stay put; household-manage will consume them when
   * it is built.
   *
   * The living station backdrop (#472/#475, §14) is $lib/backdrops/station.js,
   * ported from design/v19/administration-iss.html — this file only mounts
   * it and tears it down, the same shape as create/+page.svelte. Its households come through the same seam
   * home and create draw their own skies from (galaxyOf), and its caption's
   * real facts (collection domain, systems aboard, crew) come off this
   * screen's own data rather than the sheet's hard-coded literals.
   */
  /** @type {{ data: { fixtures: boolean, user?: { displayName: string, isInstanceAdmin: boolean } } }} */
  let { data } = $props();
  /** @type {Awaited<ReturnType<typeof readAdminScreen>> | null} */
  let view = $state(null);
  /* The template only calls into `view` from inside `{#if view}`, but that
     guard doesn't reach into these standalone functions' closures, so this
     asserts what the call sites already guarantee rather than duplicating
     the check. */
  const need = () => /** @type {NonNullable<typeof view>} */ (view);
  /* The account this screen last confirmed. A re-read whose session read
     failed keeps it in the header instead of blanking it as if signed out;
     the People card says the session is unconfirmed and offers a retry. */
  /** @type {import("$lib/data/workspace.js").SessionUser | null} */
  let confirmedUser = $state.raw(null);
  $effect(() => {
    if (view?.user) confirmedUser = view.user;
  });
  /** @type {?HTMLDivElement} */
  let backdropRoot = null;
  /* #1123: on a phone the pocket's column holds the page's one main landmark. */
  const pocket = isPocket();
  /* §11 (#453): direct placement — it lands on the real route and refreshes
     the screen with the server's answer. Deciding join requests is NOT an
     admin-screen function (§15-2g). */
  /* `busy` is the person being placed. */
  const peopleCard = $state({ busy: /** @type {string | null} */ (null), problem: /** @type {string | null} */ (null) });
  /** The whole screen, read again after an act (./acts.svelte.js); the phone's acts use it too. */
  const reread = async () => { view = admitted(await readAdminScreen()); };
  /**
   * A panel whose read failed says so with a "try again" (#1442), the way
   * settings recovers from its own failed read (#1195): the whole screen is
   * re-read, and a re-read that fails again keeps the screen it has.
   */
  async function rereadScreen() {
    if (retrying) return;
    retrying = true;
    try {
      const screen = admitted(await readAdminScreen());
      if (!screen) { view = null; return; }
      view = screen;
      /* readAdminScreen() still resolves when a card's own read fails
         again (that card comes back failed), so that is a retry that came
         back empty too (#1443). */
      emptyAnswer = Object.values(view.failed).some(Boolean) ? view : null;
    } catch {
      /* the screen it has stays, and its failed cards say so */
      emptyAnswer = view;
    } finally {
      retrying = false;
    }
  }
  /* The screen a "try again" came back with while some card was still
     failed. The cards still failed on it say "still no answer" rather than
     looking untouched; any other re-read replaces the screen, so a card
     that fails for the first time afterwards does not say "tried again". */
  /** @type {Awaited<ReturnType<typeof readAdminScreen>> | null} */
  let emptyAnswer = $state.raw(null);
  const stillNoAnswer = $derived(emptyAnswer !== null && emptyAnswer === view);
  /* A press while its re-read is out is ignored, so an older answer cannot
     land over a newer one. */
  let retrying = $state(false);
  /* Set when the screen's first read fails outright — readAdminScreen()
     rejects when the workspace itself cannot be read (#1442) — so the page
     says so with a "try again" instead of staying blank. */
  /** @type {string | null} */
  let screenProblem = $state(null);
  /* Every admin read was refused (403): an administrator demoted while this
     screen was open. A retry can never succeed, so none is offered, and the
     layout is read again so the shell drops the link (#1355). */
  let screenRefused = $state(false);
  /** The screen as read, or null after the refusal when the server says this account is no longer an administrator. */
  /** @param {Awaited<ReturnType<typeof readAdminScreen>>} screen */
  function admitted(screen) {
    if (!screen.forbidden) { screenRefused = false; return screen; }
    screenProblem = "not shown — this account no longer has administrator access";
    screenRefused = true;
    invalidateAll();
    return null;
  }
  /* The people list, or null where its read failed (#1442). */
  const people = $derived.by(() => view?.users ?? null);
  let disposed = false;
  let backdropMounted = false;
  let backdropTeardown = () => {};
  /**
   * The screen's first read, and its retry while there is no screen yet. The
   * backdrop mounts once, off the first answer that arrives.
   */
  async function loadScreen() {
    try {
      const screen = admitted(await readAdminScreen());
      if (disposed || !screen) return;
      view = screen;
      screenProblem = null;
      if (backdropMounted) return;
      backdropMounted = true;
      const seed = data?.fixtures ? seedFromWorkspace(screen.primary ?? "") : rollSeed();
      const galaxy = galaxyOf({ households: screen.households, activeHouseholdId: screen.primary }, screen.today);
      /* #1442: a failed mail read (relay null) and a failed users read (users
         null) are passed on as unknown, never as "" or a crew of 0. */
      const domain = screen.relay
        ? ((screen.relay.find(([label]) => label === "collection domain")?.[1]) ?? null)
        : null;
      backdropTeardown = mountStation(/** @type {HTMLDivElement} */ (backdropRoot), {
        seed, galaxy, primary: screen.primary,
        facts: { domain, systems: screen.households.length, crew: screen.users ? screen.users.length : null },
      });
    } catch {
      if (!disposed) screenProblem = "not shown — Orbit could not load administration";
    }
  }
  /** @type {string | null} */
  let placing = $state(null); // user id whose system picker is open
  /**
   * @param {{ id: string, displayName: string }} person
   * @param {{ id: string, name: string }} household
   */
  const placeNow = (person, household) =>
    (peopleSaid = null, placePerson(person, household, { card: peopleCard, reread, landed: () => (placing = null) }));

  /* A NEW SYSTEM, MADE FOR SOMEBODY ELSE (#1052, Fable's decision of
     2026-09-19). The Systems card's head button was drawn from the mockup and
     never wired; this is the flow behind it, and it is deliberately the
     People card's own picker turned around. There, a person is chosen and the
     systems are the buttons; here a name is typed and the PEOPLE are the
     buttons, because what is being chosen is the owner.

     What an administrator-made system is: a household with a named owner,
     starting empty. Never owned by the administrator by default — they may
     not be a member of it at all — and never ownerless, because every
     household has exactly one owner. The owner invites the rest from their
     own household screen, as anyone would.

     The whole screen is re-read afterwards rather than patched, for the same
     reason placing a person re-reads it: the Systems list, the sky behind it
     and the header's counts are all derived from the households, so a patch
     would leave half of them describing the instance as it was. */
  let creatingSystem = $state(false);
  let systemName = $state("");
  let systemPassword = $state("");
  const systemCard = $state(card());

  /** Opens or closes the form, challenging first where a challenge is owed. */
  function toggleNewSystem() {
    if (creatingSystem) { creatingSystem = false; systemPassword = ""; return; }
    systemCard.problem = null;
    challengeThen("system_create", () => {
      creatingSystem = true;
      systemName = "";
      systemPassword = "";
    }, (message) => (systemCard.problem = message));
  }

  /**
   * Pressing an owner button is the submit: the name is already typed, and the
   * person pressed is who the system belongs to.
   *
   * @param {{ id: string }} owner
   */
  const createSystemNow = (owner) => makeSystem(systemName, owner, systemPassword, {
    card: systemCard, actorHasPassword, reread,
    landed: () => {
      creatingSystem = false;
      systemName = "";
      systemPassword = "";
      provenIntent = "";
    },
  });

  /* HOUSEHOLD RECOVERY ON THE CLOCK (#1001, design/v19/household-recovery/
     round-1/b-the-row-on-the-clock.html, owner-decisions §19). A household
     whose deletion is requested and still inside its 30-day window carries
     its own state and both acts on its Systems row; nothing is drawn once
     nothing is scheduled. Restore is the safe act, one tap. Delete now
     follows the household page's own danger protocol exactly (§15, "57 admin
     only": restore is drawn on administration only, never on the household
     page, whatever the server allows). */
  const recoverable = $derived.by(() => view?.recoverable ?? []);

  /** What was said on a row after restoring it, keyed by household id. @type {Record<string, { ok: boolean, text: string }>} */
  let clockSaid = $state({});

  /** Which row's "delete now" confirm is open, and what has been typed into each. @type {Record<string, boolean>} */
  let doomConfirming = $state({});
  /** @type {Record<string, string>} */
  let doomTypedName = $state({});
  /** @type {Record<string, string | null>} */
  let doomProblem = $state({});
  /** Rows replaced by their said-line after a hard delete, keyed by the system's id. */
  let doomGone = $state(/** @type {Record<string, string>} */ ({}));
  /** @param {{ id: string, name: string }} row */
  const openDoomConfirm = (row) => {
    doomConfirming[row.id] = true;
    doomTypedName[row.id] = "";
    doomProblem[row.id] = null;
  };
  /** @param {{ id: string, name: string }} row */
  const doomNameOk = (row) => deletionNameMatches(doomTypedName[row.id] ?? "", row.name);

  /* The recovery-bundle line's dismissal (#1508): two taps, saved on the server
     for this administrator, and hidden on the desk and the phone at once. */
  let bundleArmed = $state(false);
  const bundleArm = createArm({ onchange: (next) => (bundleArmed = Boolean(next)) });
  const dismissBundleLine = () => {
    const at = new Date().toISOString();
    if (view?.user) view = { ...view, user: { ...view.user, recoveryBundleWarningDismissedAt: at } };
    return dismissRecoveryBundleWarning();
  };

  /* When the line goes, focus goes to the heading of the section that now
     follows the spot it filled, not to the top of the page. The desk draws its
     grid in document order, so that is the grid's first heading. */
  const focusAfterBundleLine = () => {
    tick().then(() => {
      const heading = /** @type {HTMLElement | null} */ (document.querySelector(".page .grid h2"));
      if (!heading) return;
      if (!heading.hasAttribute("tabindex")) heading.setAttribute("tabindex", "-1");
      heading.focus();
    });
  };

  /* The two-tap protocol (lib/arm.js): the first tap arms the button and does
     nothing else; the second fires. An unfired arm relaxes after 4 seconds,
     on scroll, on Escape and on a tap elsewhere. */
  /** @type {string | boolean} */
  let doomArmed = $state(false);
  const doomArm = createArm({ onchange: (next) => (doomArmed = next) });
  /** @param {{ id: string, name: string }} row @param {HTMLElement | null} button */
  function twoTapDoom(row, button) {
    if (doomArm.tap(row.id, button)) fireDoom(row);
  }
  /** @param {{ id: string, name: string }} row */
  const fireDoom = (row) => deleteSystemNow(row, doomTypedName[row.id] ?? "", {
    gone: doomGone, reread,
    landed: () => (doomConfirming[row.id] = false),
    refused: (words) => (doomProblem[row.id] = words),
  });

  /* ADD A LOCAL USER, AND SEND A NEW SETUP LINK (#915, ADR-0023 §3, §5;
     composition ruled in docs/plans/m7-local-accounts.md §2.7).

     There is no self-registration in Orbit: an administrator names the person,
     and Orbit MAILS them a link to choose their own password. Three things
     follow from the owner's 2026-09-09 ruling, and the markup below keeps all
     three.

       · THE LINK IS NEVER SHOWN. Not to the administrator, not to this list,
         not in a copy control — it goes to the address the account is
         registered with and nowhere else. What this screen reports is where it
         went and when it lapses.
       · A FAILED SEND IS NOT A LOST PERSON. The account is created first, so a
         mailer that refused leaves an account and a Retry rather than an error
         that threw the typing away. The reason is one bounded word.
       · THE ADMINISTRATOR IS RE-CHALLENGED EVERY TIME (ADR-0023 §5), inline,
         exactly as the helm's sign-in-methods block challenges a reader:
         somebody with a password answers with it here; somebody with only a
         provider identity is sent back to that provider first and returns with
         the proof in a cookie. `?stepup=` names what they left to do. */
  let localDraft = $state(freshInvite());
  /** True once Create has been tapped and the challenge under it is open. */
  let localArmed = $state(false);
  let localPassword = $state("");
  const localCard = $state(card());
  /** @type {?(import("./acts.svelte.js").Delivery & { userId?: string })} */
  let localDelivery = $state(null);
  /**
   * Whether the acting administrator has a password of their own. It decides
   * which challenge every action on this screen asks for, so it is read once
   * with the screen rather than guessed per button. It starts true because
   * that is the answer for almost every administrator and the one the server
   * re-checks anyway — a wrong guess costs a refused request, never a change
   * that should not have happened.
   */
  let actorHasPassword = $state(true);
  /**
   * Which action this page load already carries a step-up proof for, if any.
   * The intent and not a boolean, because a proof is bound to ONE action
   * (ADR-0023 §5): one earned for creating a user cannot be spent issuing
   * somebody a link, and the server would refuse it if this screen tried.
   * Without it an OIDC-only administrator would be sent back to the provider
   * by the very tap that was supposed to spend the proof they just earned.
   * @type {string}
   */
  let provenIntent = $state("");
  /** Which person's "setup_link_issue" step-up this is resuming, for the
      phone layout's own sheet — it keeps a whole Person, not just an id,
      so it looks this up once `view` loads (#1151 A1-F2). */
  let resumedResendPersonId = $state(/** @type {string | null} */ (null));
  /** The same for an "email_address_set" step-up (#1869): whose address,
      and what was typed, so the phone reopens its own sheet. */
  let resumedAddress = $state(/** @type {{ personId: string, email: string } | null} */ (null));
  /** The same for an "administrator_set" step-up (#1633): whose access. */
  let resumedAdminPersonId = $state(/** @type {string | null} */ (null));

  /**
   * The typed draft, carried across a step-up (#915). Leaving for the provider
   * is a full navigation, so without this an OIDC-only administrator would
   * come back to an empty form and have to type the person in again. Session
   * storage, not local: it belongs to this tab and this errand, and it holds
   * only what the administrator typed — never a password, never a link.
   *
   * Covers all three challenged intents this screen has (#1151 A1-F2): the
   * local-user form's own fields always ride along, and `intent` says which
   * OTHER form — new system, or a resend row — to reopen and refill, since
   * only one of those can be in flight for a given step-up. A fourth
   * intent arriving later just adds a branch here, not a new mechanism.
   */
  const DRAFT_KEY = "orbit-local-user-draft";

  /** @param {string} intent */
  /**
   * @param {string} intent
   * @param {{ resend?: { personId: string, days: number } | null, address?: { personId: string, email: string } | null, admin?: { personId: string } | null }} [about]
   */
  function stashDraft(intent, about = {}) {
    // `about` names what the challenged tap was opening: it is stashed
    // before the tap's own state is set, so reading that state here would
    // capture the form before it opened.
    const payload = {
      intent,
      local: localDraft,
      systemName: systemName ?? "",
      resend: about.resend ?? (resendFor ? { personId: resendFor, days: resendDays } : null),
      ...(about.address ?? addressFor ? { address: about.address ?? { personId: addressFor, email: addressDraft } } : {}),
      ...(about.admin ?? adminFor ? { admin: about.admin ?? { personId: adminFor } } : {}),
      // #1604 G11-FR1: a stale draft is an abandoned errand; see restoreDraft.
      at: Date.now(),
    };
    try { sessionStorage.setItem(DRAFT_KEY, JSON.stringify(payload)); } catch { /* storage refused: the form simply starts empty */ }
  }

  /**
   * Refill the forms from the stashed draft, but only for the errand the
   * provider sent back: a draft left by another errand (one that never left,
   * or was abandoned) holds a different person and must not resurface. The
   * draft is removed either way.
   * @param {string} returnedIntent the `stepup` value the return carried
   */
  function restoreDraft(returnedIntent) {
    try {
      const held = sessionStorage.getItem(DRAFT_KEY);
      sessionStorage.removeItem(DRAFT_KEY);
      if (!held) return;
      const draft = JSON.parse(held);
      if (draft.intent !== returnedIntent) return;
      // #1604 G11-FR1: the step-up has to be answered within 15 minutes; an older draft is an abandoned errand, dropped unread.
      if (typeof draft.at !== "number" || Date.now() - draft.at > 15 * 60 * 1000) return;
      if (draft.local) localDraft = { ...localDraft, ...draft.local };
      if (draft.intent === "system_create") {
        systemName = draft.systemName ?? "";
        creatingSystem = true;
      }
      if (draft.intent === "setup_link_issue" && draft.resend?.personId) {
        resendFor = draft.resend.personId;
        resendDays = draft.resend.days ?? SETUP_LINK_DAYS.fallback;
        resumedResendPersonId = draft.resend.personId;
      }
      if (draft.intent === "email_address_set" && draft.address?.personId) {
        addressFor = draft.address.personId;
        addressDraft = draft.address.email ?? "";
        resumedAddress = { personId: draft.address.personId, email: draft.address.email ?? "" };
      }
      if (draft.intent === "administrator_set" && draft.admin?.personId) {
        adminFor = draft.admin.personId;
        resumedAdminPersonId = draft.admin.personId;
      }
    } catch { /* nothing held, or unreadable: the form starts empty */ }
  }

  /** Which person's "send a new setup link" is open, by user id. @type {string | null} */
  let resendFor = $state(null);
  let resendDays = $state(SETUP_LINK_DAYS.fallback);
  let resendPassword = $state("");
  const resendCard = $state(card());

  /* SETTING A MEMBER'S ADDRESS (#1869): the same inline form as the resend
     one, behind its own intent `email_address_set` so a proof for a setup
     link cannot pay for it. */
  /** Which person's "set their address" form is open, by user id. @type {string | null} */
  let addressFor = $state(null);
  let addressDraft = $state("");
  let addressPassword = $state("");
  const addressCard = $state(card());
  /** The address the own row's first "set it" armed, "" when disarmed. Another row never arms: it cannot lock you out. */
  let addressArmed = $state("");
  const ownAddressArmed = $derived(addressArmed !== "" && addressArmed === addressDraft.trim());
  /** What the last change said, for the line under the roster. @type {{ text: string, failure: boolean } | null} */
  let addressSaid = $state(null);

  /** @param {{ id: string, displayName: string }} person */
  const setAddressNow = (person) => {
    if (person.id === view?.user?.id && !ownAddressArmed) { addressArmed = addressDraft.trim(); return; }
    return setAddress(person, addressDraft, addressPassword, {
    card: addressCard, actorHasPassword, own: person.id === view?.user?.id, reread,
    landed: () => { addressFor = null; addressDraft = ""; addressPassword = ""; addressArmed = ""; provenIntent = ""; },
    wake: (text, options) => (addressSaid = { text, failure: options?.failure === true }),
    });
  };
  /* GIVING OR REMOVING ADMINISTRATOR ACCESS (#1633): one more row action,
     the resend band's shape, behind its own intent `administrator_set` so a
     proof for a setup link cannot pay for an elevation (ADR-0023 §5). */
  /** Which person's administrator-access band is open, by user id. @type {string | null} */
  let adminFor = $state(null);
  let adminPassword = $state("");
  const adminCard = $state(card());
  /** What the last change said, for the line under the roster. @type {string | null} */
  let adminSaid = $state(null);
  /** Closes the band and hands focus back to the control that opened it. @param {string} personId */
  const closeAdmin = (personId) => {
    adminFor = null;
    adminPassword = "";
    adminCard.problem = null;
    tick().then(() => document.getElementById(`admin-access-${personId}`)?.focus());
  };
  /** Escape anywhere in the band closes it, as cancel does. @param {string} personId */
  const escapeAdmin = (personId) => (/** @type {KeyboardEvent} */ event) => {
    if (event.key === "Escape") { event.preventDefault(); closeAdmin(personId); }
  };
  /** Opens the band for one person, behind its own challenge. @param {{ id: string }} person */
  const openAdmin = (person) => { adminCard.problem = null; peopleSaid = null; return challengeThen("administrator_set", () => {
    adminFor = adminFor === person.id ? null : person.id;
    adminPassword = "";
    adminSaid = null;
    if (adminFor) {
      tick().then(() => /** @type {HTMLElement | null} */ (document.querySelector("#admin-band input, #admin-band button[type=submit]"))?.focus());
    }
  }, (message) => (adminCard.problem = message), { admin: { personId: person.id } }); };
  /** @param {{ id: string, displayName: string, isInstanceAdmin?: boolean }} person */
  const setAdministratorNow = (person) => {
    /* Never a PUT with neither a password nor a live proof: it can only be
       refused. Once the proof is spent, the press starts a fresh step-up. */
    if (!actorHasPassword && provenIntent !== "administrator_set") {
      return challengeThen("administrator_set", () => {}, (message) => (adminCard.problem = message), { admin: { personId: person.id } });
    }
    return setAdministrator(person, !person.isInstanceAdmin, adminPassword, {
    card: adminCard, actorHasPassword, reread,
    landed: () => { adminFor = null; adminPassword = ""; provenIntent = ""; },
    /* With no password, the step-up proof was spent by that request: close the
       band, so the next try starts a fresh step-up rather than a PUT that
       carries nothing. */
    refused: () => {
      if (actorHasPassword) return;
      provenIntent = ""; adminFor = null;
      /* The refusal line stays; focus goes back to the control, as cancel does. */
      tick().then(() => document.getElementById(`admin-access-${person.id}`)?.focus());
    },
    wake: (text, options) => { if (!options?.failure) adminSaid = text; },
    });
  };
  /** @type {import("./acts.svelte.js").Delivery | null} */
  let resendDelivery = $state(null);

  /**
   * The first tap on a challenged action. An administrator with a password
   * gets the field under it; one without is handed to the provider and comes
   * back here with the proof.
   *
   * A handover that never left says so on the card the action belongs to, not
   * on whichever card happens to own `localCard.problem` — #1052 added a third
   * caller on a second card, so `report` names the line rather than assuming.
   *
   * @param {string} intent
   * @param {() => void} openField
   * @param {(message: string) => void} [report]
   * @param {{ resend?: { personId: string, days: number } | null, address?: { personId: string, email: string } | null, admin?: { personId: string } | null }} [about] what the tap is opening, for stashDraft
   */
  async function challengeThen(intent, openField, report = (message) => (localCard.problem = message), about = {}) {
    localCard.problem = null;
    resendCard.problem = null; peopleSaid = null;
    if (actorHasPassword || provenIntent === intent) { openField(); return; }
    try {
      stashDraft(intent, about);
      await startStepUp({ intent, returnTo: `/administration?stepup=${encodeURIComponent(intent)}` });
    } catch (error) {
      // The handover never left, so nothing will come back for the draft.
      try { sessionStorage.removeItem(DRAFT_KEY); } catch { /* storage refused: nothing was kept */ }
      report(setupWords(error));
    }
  }

  /** Creates the account and mails its link (ADR-0023 §3). */
  const createLocalUserNow = () => inviteLocalUser(localDraft, localPassword, {
    card: localCard, actorHasPassword, reread,
    begun: () => (localDelivery = null),
    landed: (delivery) => {
      localDelivery = delivery;
      localArmed = false;
      localPassword = "";
      provenIntent = "";
      /* Only a send that got out clears the form: a failure keeps what was
         typed so the administrator can read it back against the Retry. */
      if (!delivery.sendError) localDraft = freshInvite();
    },
  });

  /** Opens the address form for one person, behind its own challenge (#1869). @param {{ id: string }} person */
  const openAddress = (person) => { addressCard.problem = null; peopleSaid = null; return challengeThen("email_address_set", () => {
    addressFor = addressFor === person.id ? null : person.id;
    addressDraft = "";
    addressPassword = "";
    addressArmed = "";
    addressSaid = null;
  }, (message) => (addressCard.problem = message), { address: { personId: person.id, email: "" } }); };

  /**
   * Sends a fresh link — the Retry under a failed send, and the per-row
   * control. Issuing one kills the earlier link, so this is the same act
   * either way.
   *
   * @param {string} userId
   * @param {number} days
   * @param {string} password
   */
  const sendSetupLinkNow = (userId, days, password) => {
    /* #1959: never a POST with neither a password nor a live proof: it can
       only be refused. Once the proof is spent, the press starts a fresh
       step-up, as the administrator-access band does (#1633). */
    if (!actorHasPassword && provenIntent !== "setup_link_issue") {
      return challengeThen("setup_link_issue", () => {}, (message) => (resendCard.problem = message),
        { resend: { personId: userId, days: Number(days) } });
    }
    return issueSetupLink(userId, days, password, {
    card: resendCard, lock: localCard, actorHasPassword,
    landed: (answer) => {
      resendDelivery = answer;
      if (localDelivery?.userId === userId) localDelivery = { ...answer, userId };
      resendFor = null;
      resendPassword = "";
      provenIntent = "";
    },
    /* With no password the proof was spent by that request: close the band,
       so the next try starts a fresh step-up. The refusal line stays, and
       focus goes back to the row's control, as cancel does. */
    refused: () => {
      if (actorHasPassword) return;
      provenIntent = ""; resendFor = null;
      tick().then(() => document.getElementById(`resend-${userId}`)?.focus());
    },
    });
  };

  /* SIGN-IN PROVIDERS (#1676, ADR-0041 §6, design/v19/provider-removal/round-3/
     t-the-one-line.html, ratified).
     The card's state is ./providers.js, shared with the phone. */
  /**
   * "send again" is the People row's own "send a new setup link…", opened
   * and scrolled to: the same challenge, the same days, the same mail.
   * @param {string} userId
   */
  async function sendAgain(userId) {
    await challengeThen("setup_link_issue", () => {
      resendFor = userId;
      resendDays = SETUP_LINK_DAYS.fallback;
      resendPassword = "";
      resendDelivery = null;
    }, (message) => (providers.card.problem = message), { resend: { personId: userId, days: SETUP_LINK_DAYS.fallback } });
    await tick();
    document.getElementById("resend-days")?.scrollIntoView({ block: "center" });
  }
  const providers = $state(providerState());
  const providerArm = createArm({ onchange: (next) => (providers.armed = Boolean(next)) });

  /* §15 the Mail card's Mailbox half, made real (#743, ADR-0017 slice 2). The instance has
     ONE admin-owned mailbox; this is where it is set, checked, rotated,
     removed and switched on or off.

     Two rules the markup below has to keep. The password is WRITE-ONLY: it is
     typed into a field that is never populated from the server, sent once,
     and cleared — nothing that comes back carries it, so "is a credential
     stored?" is answered by `hasPassword`, never by a value. And an
     administrator never sees a member's relay address: `aliasPattern` is the
     SHAPE addresses take, with a placeholder where the member's own code
     goes.

     Where the route cannot answer — under fixtures, or for a non-admin — the
     screen keeps the mockup's relay rows, so the ratified §13 sheet is what
     the fidelity gate still photographs. */
  /* `busy` names the button that is out. */
  const mailCard = $state({
    busy: /** @type {string | null} */ (null),
    problem: /** @type {string | null} */ (null),
    outcome: /** @type {string | null} */ (null),
    fetched: /** @type {{ reason?: string | null } | null} */ (null),
  });
  let editing = $state(false);
  /* #1468: the provider profile is a pressed value that stands the chooser card's tiles */
  let providerOpen = $state(false);
  /** @param {boolean} refocus */
  function closeProvider(refocus) {
    providerOpen = false;
    if (refocus) tick().then(() => document.getElementById("ad-provider")?.focus({ preventScroll: true }));
  }
  let rotating = $state(false);
  let password = $state("");
  /* ROTATE EVERY ADDRESS (#1151 A1-F3): the phone layout's own `aliasOpen`
     sheet, built here for the desk — the only mailbox act the desk card was
     missing. Same default grace period as the phone's (words.js). */
  let aliasRotating = $state(false);
  let aliasGraceDays = $state(ALIAS_GRACE_DAYS);
  /* Two-tap for this card's destructive single-click acts (#1151 A1-S2):
     "remove credential" fired on one click here while the phone already
     armed it first; "rotate every address" gets the same protocol from the
     start rather than shipping unarmed and needing its own fix later.
     One arm for the card's acts, keyed by act (lib/arm.js). */
  /* #1957: disabling a person, as the phone does (pocket.svelte personActs):
     disable arms on the row it was pressed on; enable is one press. What
     happened is said on the People card. */
  let disableArmed = $state(/** @type {string | false} */ (false));
  const disableArm = createArm({ onchange: (next) => (disableArmed = next) });
  let peopleSaid = $state(/** @type {string | null} */ (null));
  /** @type {(text: string, options?: { failure?: boolean }) => void} */
  const sayPeople = (text, options) => { if (!options?.failure) peopleSaid = text; };

  /** @type {string | boolean} */
  let mailboxArmed = $state(false);
  const mailboxArm = createArm({ onchange: (next) => (mailboxArmed = next) });
  /** @param {string} key @param {() => void} fire @param {HTMLElement | null} button */
  function twoTapMailbox(key, fire, button) {
    if (mailboxArm.tap(key, button)) fire();
  }
  /** @type {{ host: string, port: number, accountUser: string, mailbox: string, tlsServerName: string, providerProfile: string, trustedRecipientHeader: string, pollSeconds: number }} */
  let draft = $state(blankMailDraft());

  function openMailboxEditor() {
    const current = need().mailbox;
    if (current) draft = mailDraftOf(current);
    password = "";
    mailCard.outcome = null;
    mailCard.problem = null;
    providerOpen = false;
    editing = true;
  }

  /**
   * One mailbox action (./acts.svelte.js). Only a verified credential closes
   * the form; a refused one leaves it open with what was typed, minus the
   * password. A failed re-read after a landed command is never read back as
   * "not done" (#1151 A1-R5).
   *
   * @param {string} label  which button is busy
   * @param {object} command
   */
  const mailboxAction = (label, command) => commandMail(label, command, {
    card: mailCard, reread,
    landed: (closes) => {
      if (closes) {
        editing = false;
        providerOpen = false;
        rotating = false;
        aliasRotating = false;
      }
      password = "";
    },
  });

  /* THE SENDING HALF (#1629, design direction J, owner 2026-11-07 "One card
     is better"): how Orbit sends, under the Mailbox half of the one Mail
     card. The editor opens in the card. The password is write-only exactly
     as the mailbox's is: typed, sent once, cleared, never read back. */
  const sendCard = $state({ busy: false, problem: /** @type {string | null} */ (null), outcome: /** @type {string | null} */ (null) });
  let sendingEditing = $state(false);
  let sendPassword = $state("");
  let sendDraft = $state(blankSendDraft(null));

  /** Picks the security, moving the port with it while it still holds the
   * other choice’s usual port (587 STARTTLS, 465 TLS).
   * @param {"starttls" | "implicit_tls"} security */
  function pickSecurity(security) {
    const usual = { starttls: 587, implicit_tls: 465 };
    const other = security === "starttls" ? "implicit_tls" : "starttls";
    if (Number(sendDraft.port) === usual[other]) sendDraft.port = usual[security];
    sendDraft.security = security;
  }

  function openSendingEditor() {
    const current = need().sending;
    const mailbox = need().mailbox;
    sendDraft = current?.via ? sendDraftOf(current) : blankSendDraft(mailbox?.configured ? mailbox : null);
    sendPassword = "";
    sendCard.outcome = null;
    sendCard.problem = null;
    sendingEditing = true;
  }

  function submitSending() {
    const current = need().sending;
    const sender = { senderName: sendDraft.senderName, senderAddress: sendDraft.senderAddress };
    const expectedVersion = current?.version ?? null;
    const command = sendDraft.via === "mailbox"
      ? { action: /** @type {const} */ ("set"), expectedVersion, via: /** @type {const} */ ("mailbox"), ...sender }
      : {
          action: /** @type {const} */ ("set"), expectedVersion, via: /** @type {const} */ ("account"),
          host: sendDraft.host, port: Number(sendDraft.port), security: sendDraft.security, user: sendDraft.user,
          password: sendPassword, ...sender,
        };
    saveSending(command, {
      card: sendCard, reread,
      landed: (closes) => { if (closes) sendingEditing = false; sendPassword = ""; },
    });
  }

  /* DOCUMENT JOBS AND THE TWO MAIL TESTS (#1071, design/v19/administration-ops/
     round-2/f-the-screens-grammar.html, owner 2026-09-19 "much better, good
     job. approved"). One family of state pills, coloured like the ADMIN
     pill: bad (failed), warm (retrying), run (running), ok (passed),
     quiet-and-breathing (checking). */
  /** @type {Record<string, string>} */
  const ROLE_TONE = { over: "bad", soon: "warn", up: "run", ok: "ok", "": "" };

  /* Document jobs: a People row without an avatar, ordered by what needs the
     reader, `retry` on FAILED rows only. Retrying flips the row to QUEUED at
     once, the same optimistic update the phone's own retry makes — the next
     screen re-read (any other admin act) settles it against the server. */
  /** @type {import("./words.js").Retried} */
  let retriedJobs = $state({});
  const jobs = $derived.by(() => jobsOf(view?.operations?.documentJobs ?? [], retriedJobs));
  const jobCounts = $derived(jobCountsOf(jobs));
  const jobsClock = $derived.by(() => view?.now ?? new Date().toISOString());
  const jobsCard = $state(card());

  /* The two live mail tests: "test this mailbox" (the IMAP verify and the
     relay half together — it replaces "check connection") and "test the
     relay". The server now keeps each one's last answer (owner, 2026-09-19:
     "the server remembers the last mail-test result so the pill survives a
     reload — Yes"), so the pill is read straight off the screen's own
     re-read rather than kept in local state. */
  /** The default for testRow's argument, which gives the snippet its type
   * without a type comment in the markup (the Rolldown trap). */
  const MAILBOX_TEST = /** @type {"mailbox" | "relay"} */ ("mailbox");
  /* Why this start could not copy the SMTP_* lines (#1629): null once
     sending is set, or when there was nothing to copy. */
  const importSkipped = $derived.by(() => view?.operations?.mailSending?.importSkipped ?? null);
  const mailProbes = $derived.by(() => view?.operations?.mailProbes ?? { mailbox: null, relay: null });
  /* `busy` names the test that is out. */
  const testCard = $state({ busy: /** @type {"mailbox" | "relay" | null} */ (null), problem: /** @type {string | null} */ (null) });
  /** @param {"mailbox" | "relay"} which */
  const testPill = (which) => {
    if (testCard.busy === which) return { word: "checking…", tone: "quiet" };
    const probe = mailProbes[which];
    if (!probe) return null;
    const verdict = testVerdict(probe.result);
    return { word: `${verdict.word} · ${ago(probe.at, jobsClock)}`, tone: ROLE_TONE[verdict.tone] ?? "" };
  };

  /* The tell (page-head pills, under the subline): one per thing that needs
     the reader, each a link down to its card — so a failure is visible from
     the top of the page without scrolling (words.js's tellsOf). */
  const TELL_HREF = /** @type {Record<string, string>} */ ({ jobs: "#jobs-card", mail: "#mail-card" });
  const tells = $derived.by(() => tellsOf(view, jobs).map(({ card: at, text }) => ({ href: TELL_HREF[at], text })));

  /* The public contact address (#860): one field an administrator sets,
     changes or clears, never defaulted from any account's own email. Named
     plainly on the door's third state (#788) when it cannot open safely — so
     unlike the mailbox above, there is no "verify" step: it is a published
     string, not a credential, and Orbit never talks to it. */
  let editingContact = $state(false);
  let contactDraft = $state("");
  const contactCard = $state(card());

  function openContactEditor() {
    contactDraft = need().contact?.address ?? "";
    contactCard.problem = null;
    editingContact = true;
  }

  /** The editor closes once the re-read is back. @param {{ action: "set", address: string } | { action: "clear" }} partial */
  const saveContact = (partial) =>
    setContact(need().contact, partial, { card: contactCard, reread, settled: () => (editingContact = false) });

  /* The upload size limit (#1285): the configured default until an
     administrator sets their own, in whole MB inside the hard bounds. The
     server refuses anyone else and anything out of range; the field's own
     min and max only save a round trip. */
  let editingUploadLimit = $state(false);
  /** @type {number | null} */
  let uploadLimitDraft = $state(null);
  const uploadLimitCard = $state(card());

  function openUploadLimitEditor() {
    const current = need().uploadLimit;
    uploadLimitDraft = current ? Math.round(current.maxBytes / 1048576) : null;
    uploadLimitCard.problem = null;
    editingUploadLimit = true;
  }

  /** The editor closes once the command lands. @param {{ action: "set", megabytes: number } | { action: "default" }} partial */
  const saveUploadLimit = (partial) =>
    setUploadLimit(need().uploadLimit, partial, { card: uploadLimitCard, reread, landed: () => (editingUploadLimit = false) });

  /* The exports kept (#1792): how long, how many per system and how much
     space, one card with the upload limit's form and three inputs. */
  let editingArchiveStorage = $state(false);
  /** @type {{ retentionHours: number | null, keepPerHousehold: number | null, maxTotalGigabytes: number | null }} */
  let archiveStorageDraft = $state({ retentionHours: null, keepPerHousehold: null, maxTotalGigabytes: null });
  const archiveStorageCard = $state(card());

  function openArchiveStorageEditor() {
    const current = need().archiveStorage;
    archiveStorageDraft = current
      ? { retentionHours: current.retentionHours, keepPerHousehold: current.keepPerHousehold, maxTotalGigabytes: Math.max(1, Math.round(current.maxTotalBytes / 1073741824)) }
      : { retentionHours: null, keepPerHousehold: null, maxTotalGigabytes: null };
    archiveStorageCard.problem = null;
    editingArchiveStorage = true;
  }

  /** The editor closes once the command lands. @param {{ action: "set", retentionHours: number, keepPerHousehold: number, maxTotalGigabytes: number } | { action: "default" }} partial */
  const saveArchiveStorage = (partial) =>
    setArchiveStorage(need().archiveStorage, partial, { card: archiveStorageCard, reread, landed: () => (editingArchiveStorage = false) });

  /* The mail size limit (#1388): its own setting, 1 to 50 MB, default 25 MB,
     a row of the Mail card's Mailbox half with the upload card's form. */
  let editingMailLimit = $state(false);
  /** @type {number | null} */
  let mailLimitDraft = $state(null);
  const mailLimitCard = $state(card());

  function openMailLimitEditor() {
    const current = need().mailLimit;
    mailLimitDraft = current ? Math.round(current.maxBytes / 1048576) : null;
    mailLimitCard.problem = null;
    editingMailLimit = true;
  }

  /** The editor closes once the command lands. @param {{ action: "set", megabytes: number } | { action: "default" }} partial */
  const saveMailLimit = (partial) =>
    setMailLimit(need().mailLimit, partial, { card: mailLimitCard, reread, landed: () => (editingMailLimit = false) });

  onMount(() => {
    /* The backdrop mounts once the screen's own data has loaded — its
       households (galaxyOf) and its caption's real facts both come from the
       same readAdminScreen() answer this screen renders from, so there is no
       second fetch. The one seed follows home's own pattern: pinned to the
       workspace under fixtures, so the fidelity gate can compare one
       deterministic sky against the mockup's; rolled fresh otherwise. */
    /* #915: which challenge this administrator answers with, and — under
       fixtures, where no challenged route can be reached at all — the delivery
       answer the "add a local user" row is drawn from. `?localuser=` names
       which of the two outcomes, so both can be photographed and walked. */
    const parameters = new URLSearchParams(window.location.search);
    if (data?.fixtures) {
      const wanted = parameters.get("localuser");
      if (wanted) {
        localDelivery = /** @type {any} */ (SETUP_LINK_FIXTURES)[wanted] ?? SETUP_LINK_FIXTURES.sent;
      }
    } else {
      readSignInMethods()
        .then((own) => { if (!disposed) actorHasPassword = own.local.set; })
        .catch(() => { /* additive: the password field stays the assumption */ });
      loadProviders(providers, () => disposed);
      /* Back from the provider carrying a proof: pick the errand up where it
         was left rather than making them type the person in again. */
      const resumed = parameters.get("stepup");
      if (resumed) {
        restoreDraft(resumed);
        actorHasPassword = false;
        provenIntent = resumed;
      } else {
        /* #1604 G11-FR1: a plain visit means the errand came back without its
           proof and is over; the typed person must not sit in storage. */
        try { sessionStorage.removeItem(DRAFT_KEY); } catch { /* storage refused: nothing was kept */ }
      }
    }

    loadScreen();
    return () => {
      disposed = true;
      backdropTeardown();
    };
  });
</script>

<svelte:head><title>Orbit — administration</title></svelte:head>

<div class="mission-page">
<div class="station-backdrop" bind:this={backdropRoot} aria-hidden="true"></div>
<PageSky stars={false} />

<Chrome user={view?.user ?? confirmedUser ?? data.user} current="administration" household={view?.household} />

<!-- #1123, proposal §2.12: administration on a phone, chosen by CSS. It
     shares this page's state and acts (the step-up challenge, the re-read),
     so both dialects answer the server the same way. -->
<Pocket {view} {dismissBundleLine} fixtures={Boolean(data?.fixtures)} {actorHasPassword} {provenIntent} {resumedResendPersonId} {resumedAddress} {resumedAdminPersonId} bind:draft={localDraft}
        challenge={challengeThen} {reread}
        spent={() => (provenIntent = "")} {screenProblem} {screenRefused} onretry={loadScreen} />

<div class="page" role={pocket ? undefined : "main"}>
  <header class="screen">
    <h1>Administration</h1>
    <div class="sub">{view
      ? `the instance from above · admins see everything by design · ${people ? `${people.length} people · ` : ""}${view.households.length} systems`
      : "the instance from above · admins see everything by design"}</div>
    {#if tells.length}
      <div class="tells" aria-label="needs attention">
        {#each tells as tell (tell.text)}
          <!-- A same-page anchor to the card below, not a route. -->
          <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -->
          <a class="role bad" href={tell.href}>{tell.text}</a>
        {/each}
      </div>
    {/if}
  </header>

  {#if screenProblem && !view}
    <div class="adminproblem" role="alert">{screenProblem}{#if !screenRefused}<button class="retry" onclick={loadScreen}>try again</button>{/if}</div>
  {/if}

  {#if view}
    <div class="grid">

      <!-- NO RECOVERY BUNDLE EXPORTED (#968, #1508): one amber line, first in
           the grid, in the danger line's shape and the warm tokens. Any
           administrator may dismiss it, with a second tap, until the next
           completed key rotation (words.js bundleLineShown); the guide
           holds the rest of what the old card said. Zero pixels once a
           bundle is recorded. -->
      {#if bundleLineShown(view)}
        <div class="card wide warncard">
          <div class="warnhead">
            <svg width="17" height="17" viewBox="0 0 18 18" aria-hidden="true">
              <path d="M9 2.2 16.4 15H1.6L9 2.2Z"/>
              <path d="M9 6.6v4.1"/><path d="M9 12.8v.05"/>
            </svg>
            <h2>No recovery bundle exported</h2>
            <span class="spacer"></span>
            <a href="https://github.com/tomlawesome/orbit/blob/main/docs/administrator-operations.md#exporting-a-recovery-bundle" target="_blank" rel="noopener noreferrer">how to export one →</a>
            <!-- The name a screen reader hears starts with the words on the button, in both states. -->
            <button class:armed={bundleArmed}
                    onclick={(event) => { if (bundleArm.tap(true, event.currentTarget)) { dismissBundleLine(); focusAfterBundleLine(); } }}>
              {bundleArmed ? "dismiss until the next key rotation" : "dismiss"} <span class="sr-only">(recovery bundle warning)</span></button>
          </div>
          <p>Without one, a lost encryption key takes every document and every encrypted detail with it, for good.</p>
          <span class="sr-only" role="status">{#if bundleArmed}Press again to dismiss the recovery bundle warning until the next key rotation.{/if}</span>
        </div>
      {/if}

      <!-- AN OPEN DOCUMENT-KEY ROTATION (#956). The composition call, made
           deliberately: this renders NOTHING when no rotation is open — the
           common case earns zero pixels (and the fixture-mode screen the
           fidelity gate photographs is unchanged) — and when one IS open it
           stands first in the grid, full width, because the state's whole
           failure mode is being forgotten. It is a notice, not an alarm: a
           rotation is a deliberate operator procedure mid-flight, so it
           speaks in the card's ordinary voice with an accent edge, states
           the fact, how long, and the next step, and offers no buttons —
           finishing a rotation is a shell procedure, not a click. It is
           self-contained by design so #941's damaged/locked counts can stand
           beside it later without either being rewritten. -->
      {#if view.failed.rotation}
        <div class="adminproblem" role="alert">key rotation not shown — Orbit could not reach its status{stillNoAnswer ? " (tried again, still no answer)" : ""}<button class="retry" disabled={retrying} onclick={rereadScreen}>try again</button></div>
      {/if}
      {#if view.rotation?.inProgress}
        <div class="card wide rotation">
          <div class="cardhead"><h2>Document key rotation in progress</h2>
            <span class="since">{view.rotation.startedAt
              ? `open ${openFor(view.rotation.startedAt)} · since ${stamp(view.rotation.startedAt)}`
              : "start time not recorded"}</span></div>
          <p class="rotationwords">
            {#if view.rotation.secondKeyLoaded}
              Orbit is holding two encryption keys while the rotation runs. Every document stays readable —
              this is safe, but it is meant to be brief. Finish the procedure: run the rewrap, promote the
              new key, remove the old one — “Rotating the document key-encryption key” in the administrator
              guide has the steps.
            {:else}
              A rotation was started and never recorded as finished, and this instance is no longer holding
              the second key. Check where the rotation got to before changing anything — see “Rotating the
              document key-encryption key” in the administrator guide.
            {/if}
          </p>
        </div>
      {/if}

      <!-- LOCKED AND DAMAGED TIER 1 METADATA (#941), in the slot the rotation
           card above reserves for exactly this. Same composition, deliberately:
           nothing when nothing is wrong, full width when something is, the
           card's ordinary voice with an accent edge, and no buttons — restoring
           a key is a shell procedure, not a click. Two cards rather than one
           because the two states have nothing in common but the column they
           sit in: one is intact data waiting for a key, the other is data that
           is gone. The member sees neither number: a member gets the field in
           front of them and what they can do about it, and this screen gets the
           aggregate, so a missing key reads as one condition with one remedy. -->
      {#if view.failed.metadata}
        <div class="adminproblem" role="alert">encrypted-details health not shown — Orbit could not reach it{stillNoAnswer ? " (tried again, still no answer)" : ""}<button class="retry" disabled={retrying} onclick={rereadScreen}>try again</button></div>
      {/if}
      {#if view.failed.recoveryBundle}
        <div class="adminproblem" role="alert">recovery bundle status not shown — Orbit could not reach it{stillNoAnswer ? " (tried again, still no answer)" : ""}<button class="retry" disabled={retrying} onclick={rereadScreen}>try again</button></div>
      {/if}
      {#if view.metadata}
      {#if view.metadata.locked}
        <div class="card wide rotation">
          <div class="cardhead"><h2>Encrypted details are locked</h2></div>
          <p class="rotationwords">
            Orbit's encryption key is not available, so encrypted notes, references and mail-in
            extracts can't be read or written — notes or references on {view.metadata.lockedItems}
            items and {view.metadata.lockedReceipts} mail-in messages are affected, and item editing
            is paused. The data is intact and unlocks the moment the key is restored. “Restoring the
            document key-encryption key” in the administrator guide has the steps.
          </p>
        </div>
      {/if}

      {#if view.metadata.damagedValues > 0}
        <div class="card wide rotation">
          <div class="cardhead"><h2>Damaged encrypted details</h2></div>
          <p class="rotationwords">
            {view.metadata.damagedValues} values have failed their integrity check and can't be
            recovered — notes or references on {view.metadata.damagedItems} items,
            {view.metadata.damagedReceipts} mail-in messages, and the fingerprints of
            {view.metadata.damagedDocuments} documents. Each occurrence is in the logs with its row
            and column. Overwriting a damaged value repairs the record; a damaged mail-in message can
            be re-forwarded; a damaged document is repaired by removing it and attaching it again.
            Counted as they're encountered, so the number can grow as items are opened.
          </p>
        </div>
      {/if}
      {/if}

      <div class="card" id="people">
        <!-- "invite someone" is the head of the row below it, not a second
             flow: inviting somebody in Orbit IS creating their account and
             mailing them a setup link (#481, ADR-0023 §3), and that form is
             always open under this head. So the button takes the reader to
             it rather than opening anything — the one thing left to do is
             type the address. -->
        <div class="cardhead"><h2 tabindex="-1">People</h2>
          <button onclick={() => document.getElementById("localuser-email")?.focus()}>invite someone</button></div>

        <!-- ADD A LOCAL USER (#915, ADR-0023 §3; composition §2.7): the row
             above the roster. Three things and a button — who they are, and
             how long their setup link should live. Orbit mails the link to
             the address typed here; it is never shown on this screen, so
             there is deliberately nothing to copy. -->
        <form class="localuser" onsubmit={(event) => { event.preventDefault();
                                                       if (localArmed || provenIntent === "local_user_create") createLocalUserNow();
                                                       else challengeThen("local_user_create", () => (localArmed = true)); }}>
          <label for="localuser-email">email</label>
          <input id="localuser-email" type="email" autocomplete="off" placeholder="newcomer@example.com"
                 bind:value={localDraft.email} required />
          <label for="localuser-name">display name</label>
          <input id="localuser-name" autocomplete="off" placeholder="Their name"
                 bind:value={localDraft.displayName} required />
          <label for="localuser-days">link valid for</label>
          <span class="days">
            <input id="localuser-days" type="number" min={SETUP_LINK_DAYS.min} max={SETUP_LINK_DAYS.max}
                   bind:value={localDraft.expiresInDays} required /> days
          </span>
          {#if localArmed}
            <!-- The inline challenge, the same two-tap shape the helm's
                 sign-in-methods block uses: Create arms it, this confirms it. -->
            <label for="localuser-current">your current password</label>
            <input id="localuser-current" type="password" autocomplete="current-password"
                   bind:value={localPassword} required />
          {/if}
          <div class="placerow localuserrow">
            <button type="submit" disabled={localCard.busy}>{localArmed ? "create and send the link" : "create"}</button>
            {#if localArmed}
              <button type="button" onclick={() => { localArmed = false; localPassword = ""; }}>cancel</button>
            {/if}
          </div>
        </form>
        {#if localDelivery}
          {#if localDelivery.sendError}
            <div class="adminproblem">
              {localDelivery.sentTo} was created, but {sendWords(localDelivery.sendError)}
              <button class="retry" disabled={localCard.busy}
                      onclick={() => sendSetupLinkNow(
                        /** @type {string} */ (localDelivery?.userId),
                        localDraft.expiresInDays,
                        localPassword,
                      )}>retry</button>
            </div>
          {:else}
            <div class="adminproblem ok">Setup link sent to {localDelivery.sentTo}, valid until {lapses(localDelivery.expiresAt)}</div>
          {/if}
        {/if}
        {#if localCard.problem}<div class="adminproblem">{localCard.problem}</div>{/if}

        {#if view.failed.session}
          <!-- Not knowing who is signed in is not "signed out": say so, and
               hold back the per-person actions until a retry tells which
               row is yours. -->
          <div class="adminproblem" role="alert">your own row not marked and people's actions hidden — Orbit could not confirm who is signed in{stillNoAnswer ? " (tried again, still no answer)" : ""}<button class="retry" disabled={retrying} onclick={rereadScreen}>try again</button></div>
        {/if}
        {#if view.failed.users}
          <div class="adminproblem" role="alert">people not shown — Orbit could not reach the list of people{stillNoAnswer ? " (tried again, still no answer)" : ""}<button class="retry" disabled={retrying} onclick={rereadScreen}>try again</button></div>
        {/if}
        {#each view.users ?? [] as person (person.id)}
          <div class="person">
            <span class="avatar">{initials(person.displayName)}</span>
            <div class="who">
              <b>{person.displayName}{person.id === view.user?.id ? " · you" : ""}</b>
              <span>{[person.email ?? (person.metadataStatus?.email === "metadata_integrity_failed" ? "address can't be read" : null), person.disabledAt ? "disabled" : view.peopleMeta[person.id]].filter(Boolean).join(" · ")}</span>
            </div>
            <span class="role" class:admin={person.isInstanceAdmin}>{person.isPrimaryAdministrator ? "primary admin" : person.isInstanceAdmin ? "admin" : "user"}</span>
            {#if !view.failed.session && !view.metadata?.locked
                 && person.metadataStatus?.email === "metadata_integrity_failed"}
              <!-- #1869: a stored address that cannot be read has no other way
                   back, so the way to set it is the row's first action. -->
              <button class="place" onclick={() => openAddress(person)} aria-expanded={addressFor === person.id}
                      aria-label={`set the address of ${person.displayName}`}>set their address…</button>
            {/if}
            {#if !view.failed.session && person.id !== view.user?.id}
              <button class="place" title="Admins can add any user to any system"
                      onclick={() => (placing = placing === person.id ? null : person.id)}>place in a system…</button>
              <!-- A fresh link for somebody who never used theirs, or who has
                   forgotten their password (ADR-0023 §3). Issuing it kills the
                   earlier one, and it goes to their registered address — this
                   screen never sees it.

                   IT IS ALSO THE WAY PAST A BROKEN MAILBOX (#1033, ADR-0027
                   §7). Every password sign-in here waits on an emailed
                   approval, so somebody whose mail is not arriving cannot get
                   in at all — and this link is the answer, because a setup or
                   recovery link IS the second factor (owner ruling,
                   2026-09-18): opening one signs them in with no approval
                   asked for. It is the same button, the same step-up and the
                   same `setup_link_issue` intent; nothing new was built for
                   it, which is the point. -->
              <button class="place" id={`resend-${person.id}`} onclick={() => challengeThen("setup_link_issue", () => {
                        resendFor = resendFor === person.id ? null : person.id;
                        resendDays = SETUP_LINK_DAYS.fallback;
                        resendPassword = "";
                        resendDelivery = null;
                      }, undefined, { resend: { personId: person.id, days: SETUP_LINK_DAYS.fallback } })}
                      aria-expanded={resendFor === person.id}
                      aria-label={`send a new setup link to ${person.displayName}`}>send a new setup link…</button>
            {/if}
            {#if !view.failed.session && !view.metadata?.locked
                 && person.metadataStatus?.email !== "metadata_integrity_failed"}
              <button class="place" onclick={() => openAddress(person)} aria-expanded={addressFor === person.id}
                      aria-label={person.id === view.user?.id ? "change your address" : `change the address of ${person.displayName}`}>{person.id === view.user?.id ? "change my address…" : "change address…"}</button>
            {/if}
            {#if !view.failed.session && person.id !== view.user?.id && !person.isPrimaryAdministrator
                 && (person.isInstanceAdmin || !person.disabledAt)}
              <!-- #1633: giving or removing administrator access. Never on the
                   primary's row, nor giving to a disabled account: a button
                   that can only be refused would be inert. The pill beside
                   stays a status, never this control (#1624). -->
              <button class="place" id={`admin-access-${person.id}`} onclick={() => openAdmin(person)}
                      aria-expanded={adminFor === person.id}
                      aria-label={person.isInstanceAdmin ? `remove ${person.displayName}'s administrator access` : `give ${person.displayName} administrator access`}
                      >{person.isInstanceAdmin ? "remove admin access…" : "give admin access…"}</button>
            {/if}
            {#if !view.failed.session && person.id !== view.user?.id}
              <!-- #1957: the phone's disable and enable, on the same rows. Not
                   withheld from the primary or other administrators: the server
                   refuses the primary, and its words are said on this card. -->
              {#if person.disabledAt}
                <button class="place" aria-label={`Enable ${person.displayName}`}
                        onclick={() => { peopleSaid = null; setDisabled(person, false, { card: peopleCard, reread, wake: sayPeople }); }}>enable</button>
              {:else}
                <button class="dangerbtn" class:armed={disableArmed === person.id}
                        aria-label={disableArmed === person.id ? `tap again to disable ${person.displayName}` : `Disable ${person.displayName}`}
                        onclick={(event) => {
                          if (!disableArm.tap(person.id, event.currentTarget)) return;
                          peopleSaid = null;
                          setDisabled(person, true, { card: peopleCard, reread, wake: sayPeople });
                        }}>{disableArmed === person.id ? "tap again to disable" : "disable"}</button>
              {/if}
            {/if}
          </div>
          {#if placing === person.id}
            <div class="placerow">
              {#each view.households as household (household.id)}
                <button disabled={peopleCard.busy === person.id} onclick={() => placeNow(person, household)}>{household.name}</button>
              {/each}
            </div>
          {/if}
          {#if resendFor === person.id}
            <form class="localuser resend" onsubmit={(event) => { event.preventDefault();
                                                                 sendSetupLinkNow(person.id, resendDays, resendPassword); }}>
              <label for="resend-days">link valid for</label>
              <span class="days">
                <input id="resend-days" type="number" min={SETUP_LINK_DAYS.min} max={SETUP_LINK_DAYS.max}
                       bind:value={resendDays} required /> days
              </span>
              {#if actorHasPassword}
                <label for="resend-current">your current password</label>
                <input id="resend-current" type="password" autocomplete="current-password"
                       bind:value={resendPassword} required />
              {/if}
              <div class="placerow localuserrow">
                <button type="submit" disabled={resendCard.busy}>send it</button>
                <button type="button" onclick={() => (resendFor = null)}>cancel</button>
              </div>
            </form>
          {/if}
          {#if addressFor === person.id}
            <form class="localuser resend" onsubmit={(event) => { event.preventDefault(); setAddressNow(person); }}>
              <p class="mailboxnote">{person.id === view.user?.id
                ? "Sets the address you sign in with. Your next sign-in waits on an approval mailed to it, so a mistyped address locks you out once this session ends. Check it, then press again."
                : `Sets the address ${person.displayName} is registered with. Their pending setup links and sign-in approvals stop working. No link is sent; send a new one afterwards.`}</p>
              <label for="address-email">address</label>
              <input id="address-email" type="email" autocomplete="off" placeholder="their@example.com"
                     bind:value={addressDraft} required />
              {#if actorHasPassword}
                <label for="address-current">your current password</label>
                <input id="address-current" type="password" autocomplete="current-password"
                       bind:value={addressPassword} required />
              {/if}
              <div class="placerow localuserrow">
                <button type="submit" disabled={addressCard.busy}>{person.id === view.user?.id && ownAddressArmed ? `set my address to ${addressArmed}` : "set it"}</button>
                <button type="button" onclick={() => { addressFor = null; addressArmed = ""; }}>cancel</button>
              </div>
            </form>
          {/if}
          {#if adminFor === person.id}
            <form class="localuser resend" id="admin-band" onsubmit={(event) => { event.preventDefault(); setAdministratorNow(person); }}>
              <p class="mailboxnote">{person.isInstanceAdmin
                ? `Removes ${person.displayName}'s administrator access. They keep their account and their households.`
                : `Gives ${person.displayName} administrator access: they will see every household and every person on this instance, and can change who else is an administrator.`}</p>
              {#if actorHasPassword}
                <label for="admin-current">your current password</label>
                <input id="admin-current" type="password" autocomplete="current-password"
                       onkeydown={escapeAdmin(person.id)} bind:value={adminPassword} required />
              {/if}
              <div class="placerow localuserrow">
                <button type="submit" disabled={adminCard.busy} onkeydown={escapeAdmin(person.id)}>{person.isInstanceAdmin ? "remove it" : "give it"}</button>
                <button type="button" onclick={() => closeAdmin(person.id)} onkeydown={escapeAdmin(person.id)}>cancel</button>
              </div>
            </form>
          {/if}
        {/each}
        {#if addressSaid}
          <div class="adminproblem" class:ok={!addressSaid.failure}>{addressSaid.text}</div>
        {/if}
        {#if addressCard.problem}<div class="adminproblem">{addressCard.problem}</div>{/if}
        <!-- In the page before any text arrives, so a screen reader hears it
             (a region inserted with its text is not reliably announced). -->
        <div class="adminproblem" class:ok={Boolean(adminSaid)} role="status">{adminSaid ?? ""}</div>
        <div class="adminproblem" role="status">{adminCard.problem ?? ""}</div>
        {#if resendDelivery}
          {#if resendDelivery.sendError}
            <div class="adminproblem">{sendWords(resendDelivery.sendError)}</div>
          {:else}
            <div class="adminproblem ok">Setup link sent to {resendDelivery.sentTo}, valid until {lapses(resendDelivery.expiresAt)}</div>
          {/if}
        {/if}
        {#if resendCard.problem}<div class="adminproblem">{resendCard.problem}</div>{/if}
        {#if peopleSaid}<div class="adminproblem ok" role="status">{peopleSaid}</div>{/if}
        {#if peopleCard.problem}<div class="adminproblem">{peopleCard.problem}</div>{/if}
      </div>

      <div class="card">
        <div class="cardhead"><h2>Systems</h2>
          <button onclick={toggleNewSystem} aria-expanded={creatingSystem}
                  aria-controls="newsystem">new system</button></div>

        <!-- A NEW SYSTEM (#1052). The People card's picker, turned around: the
             name is typed, and the PEOPLE are the buttons, because what is
             being chosen is the owner. Pressing one is the submit — there is
             no separate confirm, exactly as pressing a system places a person
             over in the People card. Not a <form>: with the owner buttons as
             the submit there is no single default action for Enter to take,
             and a form whose Enter key does nothing is a dead end. -->
        {#if creatingSystem}
          <div class="localuser newsystem" id="newsystem">
            <label for="newsystem-name">name</label>
            <input id="newsystem-name" autocomplete="off" placeholder="Seaside Cottage"
                   maxlength={NAME_LIMIT} bind:value={systemName} required />
            {#if actorHasPassword}
              <!-- The same inline challenge the sibling admin actions ask for
                   (ADR-0023 §5); an OIDC-only administrator was handed to
                   their provider by the head button instead. -->
              <label for="newsystem-current">your current password</label>
              <input id="newsystem-current" type="password" autocomplete="current-password"
                     bind:value={systemPassword} required />
            {/if}
            <div class="placerow localuserrow" role="group"
                 aria-label="choose who will own the new system">
              {#each view.users ?? [] as person (person.id)}
                <button disabled={systemCard.busy || systemName.trim().length === 0}
                        onclick={() => createSystemNow(person)}>{person.displayName}</button>
              {/each}
            </div>
          </div>
        {/if}
        {#if systemCard.problem}<div class="adminproblem">{systemCard.problem}</div>{/if}

        {#each view.households as household (household.id)}
          <div class="system">
            <svg width="34" height="34" viewBox="0 0 34 34" aria-hidden="true">
              <circle cx="17" cy="17" r="13" fill="none" style="stroke:var(--chart-line)"/>
              <circle cx="17" cy="17" r="2.6" style="fill:var({household.id === view.primary ? "--sun" : "--ink-mid"})"/>
              {#each systemDotsOf(household, need().today) as dot (dot.cx + "-" + dot.cy)}
                <circle cx={dot.cx} cy={dot.cy} r={dot.r} style="fill:var({dot.tone})" opacity=".8"/>
              {/each}
            </svg>
            <div class="who">
              <b>{household.name}</b>
              <span>{[
                plural(household.memberCount ?? 0, "member"),
                view.owners[household.id] ? `owner ${view.owners[household.id]}` : null,
                plural((household.items ?? []).length, "item"),
              ].filter(Boolean).join(" · ")}</span>
            </div>
          </div>
        {/each}
        {#if view.failed.owners}
          <div class="adminproblem" role="alert">owners not shown — Orbit could not reach every system’s members{stillNoAnswer ? " (tried again, still no answer)" : ""}<button class="retry" disabled={retrying} onclick={rereadScreen}>try again</button></div>
        {/if}

        <!-- ON THE CLOCK (#1001): readWorkspace excludes a household with a
             deletion requested from `households` outright
             (isNull(deletionRequestedAt), src/server/workspace-repository.ts)
             -- it never appears in view.households, doomed or not -- so this
             reads `recoverable` on its own rather than matching it against
             the households list above. Same shape pocket.svelte's own clock
             row already uses. It carries no items (id, name, deleteAfter
             only), so its ring is plain -- no ringDots here either, exactly
             as pocket.svelte draws it. -->
        {#each recoverable.filter((doom) => !doomGone[doom.id]) as doom (doom.id)}
          {@const rowExpired = expired(doom, view?.now)}
          <div class="system" class:doomed={!rowExpired}>
            <svg width="34" height="34" viewBox="0 0 34 34" aria-hidden="true">
              {#if rowExpired}
                <circle cx="17" cy="17" r="13" fill="none" style="stroke:var(--chart-line)"/>
                <circle cx="17" cy="17" r="2.6" style="fill:var(--ink-mid)"/>
              {:else}
                <circle cx="17" cy="17" r="13" class="ring" fill="none"/>
                <circle cx="17" cy="17" r="2.6" class="sun"/>
              {/if}
            </svg>
            <div class="who">
              <b>{doom.name}</b>
              <span>{rowExpired ? "past its window · removing"
                : `on the clock · ${plural(daysLeft(doom.deleteAfter, view?.now), "day")} left · gone for good ${dayMonth(doom.deleteAfter)}`}</span>
            </div>
            {#if !rowExpired}
              <div class="acts">
                <button class="rebtn" onclick={() => restoreSystem(doom, clockSaid, reread)}>restore</button>
                {#if !doomConfirming[doom.id]}
                  <button class="dangerbtn" onclick={() => openDoomConfirm(doom)}>delete now →</button>
                {:else}
                  <button class="dangerbtn" class:armed={doomArmed === doom.id} disabled={!doomNameOk(doom)}
                          onclick={(event) => twoTapDoom(doom, event.currentTarget)}>
                    {doomArmed === doom.id ? "tap again to delete for good" : "delete now"}</button>
                {/if}
              </div>
              {#if doomConfirming[doom.id]}
                <div class="confirm">
                  <p class="stake">Deleting now skips the {plural(daysLeft(doom.deleteAfter, view?.now), "day")}. Nothing comes
                    back after this — not for you, not for anyone.</p>
                  <div class="field">
                    <label for="doomname-{doom.id}">type the system’s name exactly to wake the button</label>
                    <input id="doomname-{doom.id}" placeholder={doom.name} autocomplete="off"
                           bind:value={doomTypedName[doom.id]} />
                  </div>
                  {#if doomProblem[doom.id]}<div class="adminproblem">{doomProblem[doom.id]}</div>{/if}
                </div>
              {/if}
            {/if}
            {#if clockSaid[doom.id]}
              <div class="adminproblem said" class:ok={clockSaid[doom.id].ok}>{clockSaid[doom.id].text}</div>
            {/if}
          </div>
        {/each}
        {#each Object.entries(doomGone) as [id, text] (id)}
          <div class="system settled"><div class="adminproblem gone">{text}</div></div>
        {/each}
      </div>

      <!-- #1676 round 3, "the one line" (ADR-0041 §6; design/v19/provider-removal/
           round-3/t-the-one-line.html). Built only of this page's own parts: a
           .kv row per provider that is off with links left (a configured
           provider has no row, it cannot be removed), the .mailboxform confirm,
           .adminproblem lines. Absent when there is nothing to remove. -->
      {#if providerRows(providers).length}
        <div class="card" id="providers-card">
          <div class="cardhead"><h2>Sign-in providers</h2></div>
          {#each providerRows(providers) as row (row.issuer)}
            {@const provider = row.provider}
            {@const done = row.done}
            <div class="kv">
              <span>{providerHost(row.issuer)}</span>
              {#if done}
                {#if done.count === 1}<span><b class="on">removed</b> &middot; 1 link &middot; {done.at} today</span>
                {:else}<span><b class="on">removed</b> &middot; {done.count} links &middot; {done.at} today</span>{/if}
              {:else if provider}
                {@const openIt = () => openConfirm(providers, provider)}
                <span><b>off</b> &middot; {provider.members.length} linked &middot; {provider.stranded.length} without a password</span>
                {#if canRemove(providers)}
                  <button onclick={openIt}>remove links&hellip;</button>
                {:else if providers.links?.viewerIsPrimary}
                  <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -->
                  <span class="note"><a href="/settings#sign-in-methods">set a password in Settings first</a></span>
                {:else}
                  <span class="note">only the primary administrator, {providers.links?.primary?.displayName}, can do this</span>
                {/if}
              {/if}
            </div>
            {#if provider && providers.refusal === row.issuer}
              {@const needy = provider.stranded.map((one) => one.displayName)}
              <div class="adminproblem" role="alert">not started &mdash; outgoing mail isn&rsquo;t set up, and
                {#if needy.length > 1}{namesOf(needy)} need a setup link. Set it up under <a href="#mail-card">Mail</a> first.
                {:else}{needy[0]} needs a setup link. Set it up under <a href="#mail-card">Mail</a> first.{/if}</div>
            {/if}
            {#if provider && providers.open === row.issuer}
              {@const needy = provider.stranded.map((one) => one.displayName)}
              {@const submit = (/** @type {SubmitEvent} */ event) => { event.preventDefault(); tapRemove(providers, providerArm, provider, /** @type {HTMLElement | null} */ (event.submitter)); }}
              {@const cancel = () => closeConfirm(providers, providerArm)}
              <form class="mailboxform" onsubmit={submit}>
                <p class="mailboxnote">
                  {#if needy.length === 1}{needy[0]} has no password, so a setup link is mailed, good for {SETUP_LINK_DAYS.fallback} days.
                  {:else if needy.length > 1}{namesOf(needy)} have no password, so each is mailed a setup link good for {SETUP_LINK_DAYS.fallback} days.{/if}
                  {#if signedOutToo(providers, provider, view)}You signed in through it today, so you&rsquo;ll be signed out too.{/if}
                </p>
                <label>your password
                  <input type="password" autocomplete="current-password" bind:value={providers.password} required /></label>
                <div class="placerow mailboxrow">
                  <button type="submit" class="dangerbtn" class:armed={providers.armed} disabled={providers.card.busy || providers.password === ""}>
                    {#if providers.armed}tap again to remove {provider.members.length} links{:else}remove {provider.members.length} links{/if}</button>
                  <button type="button" onclick={cancel}>cancel</button>
                </div>
              </form>
            {/if}
            {#if done}
              {#if done.sent > 0}
                <div class="adminproblem ok">
                  {#if done.sent === done.planned}
                    {#if done.planned === 1}Setup link sent to 1 person{:else}Setup links sent to {done.planned} people{/if}, valid until {done.until}
                  {:else if done.sent === 1}Setup link sent to {done.sent} of {done.planned} people, valid until {done.until}
                  {:else}Setup links sent to {done.sent} of {done.planned} people, valid until {done.until}{/if}
                </div>
              {/if}
              {#each done.notMailed as one (one.userId)}
                {@const again = () => sendAgain(one.userId)}
                <div class="adminproblem" role="alert">{one.name} not sent &mdash; {notMailedWords(one.reason)}<button class="retry" onclick={again}>send again</button></div>
              {/each}
            {/if}
          {/each}
          {#if providers.card.problem}<div class="adminproblem" role="alert">{providers.card.problem}</div>{/if}
        </div>
      {/if}

      <!-- #860: one published address, never a real administrator's own
           mailbox. Read by the sign-in door's third state (#788) with no
           session at all, so this card is the only place it is ever set. -->
      <div class="card">
        <div class="cardhead"><h2>Public contact</h2>
          {#if view.contact && !editingContact}
            <button onclick={openContactEditor}>{view.contact.address ? "change…" : "set…"}</button>
          {/if}
        </div>
        {#if view.failed.contact}
          <div class="adminproblem" role="alert">not shown — Orbit could not reach the public contact{stillNoAnswer ? " (tried again, still no answer)" : ""}<button class="retry" disabled={retrying} onclick={rereadScreen}>try again</button></div>
        {:else}
          <div class="kv"><span>address</span><b>{view.contact?.address ?? "not set"}</b></div>
        {/if}
        {#if view.contact}
          {#if editingContact}
            <form class="mailboxform" onsubmit={(event) => {
              event.preventDefault();
              saveContact({ action: "set", address: contactDraft });
            }}>
              <label>address <input type="email" bind:value={contactDraft} placeholder="ops@example.com" required /></label>
              <p class="mailboxnote">Shown on the sign-in door if it ever cannot open safely — never
                a real administrator's own mailbox. Anyone can read it, signed in or not.</p>
              <div class="placerow mailboxrow">
                <button type="submit" disabled={contactCard.busy}>save</button>
                {#if view.contact.address}
                  <button type="button" disabled={contactCard.busy} onclick={() => saveContact({ action: "clear" })}>clear</button>
                {/if}
                <button type="button" onclick={() => (editingContact = false)}>cancel</button>
              </div>
            </form>
          {/if}
          {#if contactCard.problem}<div class="adminproblem">{contactCard.problem}</div>{/if}
        {/if}
      </div>

      <!-- DOCUMENT JOBS (#1071, #1055 round 2): a People row without an
           avatar, sibling to People and Systems, in the grid cell that was
           empty beside Public contact. Kind only — never the document's name
           (owner, 2026-09-19). -->
      <div class="card" id="jobs-card">
        <div class="cardhead"><h2>Document jobs</h2>
          {#if jobCounts}<span class="count">{jobCounts}</span>{/if}</div>
        {#if view.failed.operations}
          <div class="adminproblem" role="alert">not shown — Orbit could not reach the document jobs{stillNoAnswer ? " (tried again, still no answer)" : ""}<button class="retry" disabled={retrying} onclick={rereadScreen}>try again</button></div>
        {/if}
        {#each jobs as job (job.id)}
          <div class="person">
            <div class="who"><b>{JOB_KINDS[job.kind] ?? job.kind}</b><span>{jobMetaOf(job, jobsClock, retriedJobs, { tries: true })}</span></div>
            <span class="role {ROLE_TONE[JOB_STATES[job.status]?.tone ?? ''] ?? ''}">{JOB_STATES[job.status]?.word ?? job.status}</span>
            {#if job.status === "failed"}
              <button class="place" onclick={() => retryJob(job, { card: jobsCard, retried: retriedJobs })}>retry</button>
            {/if}
          </div>
        {:else}
          {#if !view.failed.operations}<p class="jobfoot">no document jobs yet</p>{/if}
        {/each}
        <!-- #1433 D20 (note 55173): the kept page previews, Orbit's own data outside every quota. -->
        {#if view.previews}
          <div class="kv"><span>page previews kept</span><b>{storeSize(view.previews.bytes)}</b></div>
          <div class="kv"><span>not yet drawn</span><b>{documentsOwed(view.previews.pending)}</b></div>
        {/if}
        {#if !view.failed.operations}<div class="jobfoot">the 25 most recently touched jobs are kept; older ones are not</div>{/if}
        {#if jobsCard.problem}<div class="adminproblem">{jobsCard.problem}</div>{/if}
      </div>

      <!-- #1285: the document upload size limit — the configured default
           until an administrator sets their own. -->
      {#if view.failed.uploadLimit}
        <div class="card" id="upload-limit-card">
          <div class="cardhead"><h2>Upload size limit</h2></div>
          <div class="adminproblem" role="alert">not shown — Orbit could not reach the upload limit{stillNoAnswer ? " (tried again, still no answer)" : ""}<button class="retry" disabled={retrying} onclick={rereadScreen}>try again</button></div>
        </div>
      {/if}
      {#if view.uploadLimit}
        {@const limit = view.uploadLimit}
        <div class="card" id="upload-limit-card">
          <div class="cardhead"><h2>Upload size limit</h2>
            {#if !editingUploadLimit}
              <button onclick={openUploadLimitEditor}>change…</button>
            {/if}
          </div>
          <div class="kv"><span>largest document</span><b>{megabytes(limit.maxBytes)}</b></div>
          <div class="kv"><span>set by</span>
            <b>{limit.overrideBytes === null ? "the configured default" : `an administrator · default ${megabytes(limit.defaultBytes)}`}</b></div>
          {#if editingUploadLimit}
            <form class="mailboxform" onsubmit={(event) => {
              event.preventDefault();
              if (uploadLimitDraft !== null) saveUploadLimit({ action: "set", megabytes: uploadLimitDraft });
            }}>
              <label>limit in MB <input type="number" inputmode="numeric" step="1"
                min={Math.round(limit.minBytes / 1048576)} max={Math.round(limit.ceilingBytes / 1048576)}
                bind:value={uploadLimitDraft} required /></label>
              <p class="mailboxnote">From {megabytes(limit.minBytes)} to {megabytes(limit.ceilingBytes)}. It applies to the
                next upload from the create form or an item. Mail has its own limit, under Mail.
                Documents already kept are unaffected.</p>
              <div class="placerow mailboxrow">
                <button type="submit" disabled={uploadLimitCard.busy}>save</button>
                {#if limit.overrideBytes !== null}
                  <button type="button" disabled={uploadLimitCard.busy}
                          onclick={() => saveUploadLimit({ action: "default" })}>use the default ({megabytes(limit.defaultBytes)})</button>
                {/if}
                <button type="button" onclick={() => (editingUploadLimit = false)}>cancel</button>
              </div>
            </form>
          {/if}
          <p class="jobfoot">A reverse proxy in front of Orbit must allow uploads at least this large —
            <a href="https://github.com/tomlawesome/orbit/blob/main/docs/installing.md#what-you-need" target="_blank" rel="noopener noreferrer">see the install guide</a>.</p>
          {#if uploadLimitCard.problem}<div class="adminproblem">{uploadLimitCard.problem}</div>{/if}
        </div>
      {/if}

      <!-- #1792: the exports kept — how long, how many per system and the
           space for them all; the upload limit card's markup and form. -->
      {#if view.failed.archiveStorage}
        <div class="card" id="archive-storage-card">
          <div class="cardhead"><h2>Exports kept</h2></div>
          <div class="adminproblem" role="alert">not shown — Orbit could not reach the export settings{stillNoAnswer ? " (tried again, still no answer)" : ""}<button class="retry" disabled={retrying} onclick={rereadScreen}>try again</button></div>
        </div>
      {/if}
      {#if view.archiveStorage}
        {@const kept = view.archiveStorage}
        {@const overridden = Object.values(kept.overrides).some((value) => value !== null)}
        <div class="card" id="archive-storage-card">
          <div class="cardhead"><h2>Exports kept</h2>
            {#if !editingArchiveStorage}
              <button onclick={openArchiveStorageEditor}>change…</button>
            {/if}
          </div>
          <div class="kv"><span>kept for</span><b>{kept.retentionHours} {kept.retentionHours === 1 ? "hour" : "hours"}</b></div>
          <div class="kv"><span>kept per system</span><b>{kept.keepPerHousehold}</b></div>
          <div class="kv"><span>space for them all</span><b>{gigabytes(kept.maxTotalBytes)}</b></div>
          <div class="kv"><span>set by</span>
            <b>{overridden ? `an administrator · defaults ${exportsKeptShort(kept.defaults)}` : "the defaults"}</b></div>
          {#if editingArchiveStorage}
            <form class="mailboxform" onsubmit={(event) => {
              event.preventDefault();
              const { retentionHours, keepPerHousehold, maxTotalGigabytes } = archiveStorageDraft;
              if (retentionHours !== null && keepPerHousehold !== null && maxTotalGigabytes !== null) {
                saveArchiveStorage({ action: "set", retentionHours, keepPerHousehold, maxTotalGigabytes });
              }
            }}>
              <label>kept for, in hours <input type="number" inputmode="numeric" step="1"
                min={kept.bounds.retentionHours[0]} max={kept.bounds.retentionHours[1]}
                bind:value={archiveStorageDraft.retentionHours} required /></label>
              <label>exports kept per system <input type="number" inputmode="numeric" step="1"
                min={kept.bounds.keepPerHousehold[0]} max={kept.bounds.keepPerHousehold[1]}
                bind:value={archiveStorageDraft.keepPerHousehold} required /></label>
              <label>space for all exports, in GB <input type="number" inputmode="numeric" step="1"
                min={kept.bounds.maxTotalGigabytes[0]} max={kept.bounds.maxTotalGigabytes[1]}
                bind:value={archiveStorageDraft.maxTotalGigabytes} required /></label>
              <p class="mailboxnote">From 1 to 720 hours, 1 to 10 per system, 1 GB and up. A shorter time
                applies to exports already written. When a system has more than its number, the oldest goes;
                when all exports pass the space, the oldest downloaded one goes first.</p>
              <div class="placerow mailboxrow">
                <button type="submit" disabled={archiveStorageCard.busy}>save</button>
                {#if overridden}
                  <button type="button" disabled={archiveStorageCard.busy}
                          onclick={() => saveArchiveStorage({ action: "default" })}>use the defaults</button>
                {/if}
                <button type="button" onclick={() => (editingArchiveStorage = false)}>cancel</button>
              </div>
            </form>
          {/if}
          {#if archiveStorageCard.problem}<div class="adminproblem">{archiveStorageCard.problem}</div>{/if}
        </div>
      {/if}

      <!-- §15: the one Mail card (#1629, direction J) sits WITH operations —
           one panel, two halves. The Mail half holds the Mailbox, then
           Sending; the two tests stay in its head. -->
      <div class="card wide machinery" id="mail-card">
        <!-- One mail test's row (#1071), in the half it belongs to (#1629). -->
        {#snippet testRow(which = MAILBOX_TEST)}
          {@const pill = testPill(which)}
          <div class="person">
            <div class="who">
              <b>{which === "mailbox" ? "mailbox test" : "outgoing mail test"}</b>
              <span>{testMetaOf(which, testCard.busy, mailProbes)}</span>
            </div>
            {#if pill}<span class="role {pill.tone}">{pill.word}</span>{/if}
          </div>
        {/snippet}
        <div class="half">
          <div class="cardhead">
            <h2>Mail</h2>
            <button disabled={testCard.busy !== null} class:busy={testCard.busy === "mailbox"}
                    onclick={() => runMailTest("mailbox", { card: testCard, reread })}>test this mailbox</button>
            <button disabled={testCard.busy !== null} class:busy={testCard.busy === "relay"}
                    onclick={() => runMailTest("relay", { card: testCard, reread })}>test outgoing mail</button>
          </div>
          <div class="sublabel">Mailbox</div>
          {#if view.failed.relay}
            <div class="adminproblem" role="alert">not shown — Orbit could not reach the mail settings{stillNoAnswer ? " (tried again, still no answer)" : ""}<button class="retry" disabled={retrying} onclick={rereadScreen}>try again</button></div>
          {/if}
          {#each view.relay ?? [] as [label, value, extra] (label)}
            <div class="kv"><span>{label}</span>
              {#if extra === "on"}<b class="on">{value}</b>
              {:else if extra}<span><b>{value.split(" · ")[0]}</b> · {value.split(" · ")[1]}</span><button>{extra}</button>
              {:else}<b>{value}</b>{/if}
            </div>
          {/each}

          <!-- The two live tests' last answer (#1071): a pill on its own row
               that stays until the next test, the server's own memory of it
               rather than this screen's. Each sits in its own half (#1629):
               the mailbox test here, the outgoing mail test under Sending. -->
          {@render testRow("mailbox")}
          {#if testCard.problem}<div class="adminproblem">{testCard.problem}</div>{/if}

          {#if view.mailbox}
            {@const mailbox = view.mailbox}
            <div class="kv"><span>verification</span><b>{plainly(mailbox.verificationState)} · {stamp(mailbox.verifiedAt)}</b></div>
            {#each failedHalvesOf(mailbox.health) as said (said)}
              <div class="adminproblem" role="alert">{said} · the server log names the reason</div>
            {/each}
            {#if mailbox.configured}
              <div class="kv"><span>credential set</span>
                <b>{stamp(mailbox.credentialSetAt)}{mailbox.credentialSetBy ? ` · ${mailbox.credentialSetBy}` : ""}</b></div>
              <!-- The pattern, never a member's address: the database holds
                   alias digests only, and an administrator is not a reader of
                   anyone's relay (ADR-0017 decision 5). -->
              <div class="kv"><span>address shape</span><b>{mailbox.aliasPattern ?? "—"}</b></div>
              <div class="kv"><span>envelope header</span><b>{mailbox.trustedRecipientHeader || "not set"}</b></div>
              <div class="kv"><span>provider profile</span><b>{mailbox.providerProfile}</b></div>
              <div class="kv"><span>tls name</span><b>{mailbox.tlsServerName || mailbox.host}</b></div>
            {/if}
          {/if}

          <!-- #1388: the mail size limit, a mailbox fact, set apart from the
               upload limit. When #1629 folds this card into one Mail section
               the row moves with the mailbox rows. -->
          {#if view.failed.mailLimit}
            <div class="adminproblem" role="alert">largest message not shown — Orbit could not reach the mail limit{stillNoAnswer ? " (tried again, still no answer)" : ""}<button class="retry" disabled={retrying} onclick={rereadScreen}>try again</button></div>
          {/if}
          {#if view.mailLimit}
            {@const mailLimit = view.mailLimit}
            <div class="kv" id="mail-limit-row"><span>largest message</span>
              <span><b>{megabytes(mailLimit.maxBytes)}</b> · {mailLimit.overrideBytes === null ? "the default" : "set here"}</span>
              {#if !editing && !editingMailLimit}<button onclick={openMailLimitEditor}>change…</button>{/if}
            </div>
            {#if editingMailLimit}
              <form class="mailboxform" onsubmit={(event) => {
                event.preventDefault();
                if (mailLimitDraft !== null) saveMailLimit({ action: "set", megabytes: mailLimitDraft });
              }}>
                <label>limit in MB <input type="number" inputmode="numeric" step="1"
                  min={Math.round(mailLimit.minBytes / 1048576)} max={Math.round(mailLimit.ceilingBytes / 1048576)}
                  bind:value={mailLimitDraft} required /></label>
                <p class="mailboxnote">From {megabytes(mailLimit.minBytes)} to {megabytes(mailLimit.ceilingBytes)}. It applies to the
                  next message collected; a message larger than this is refused and shown in the inbox as too large.
                  Documents already kept are unaffected.</p>
                <div class="placerow mailboxrow">
                  <button type="submit" disabled={mailLimitCard.busy}>save</button>
                  {#if mailLimit.overrideBytes !== null}
                    <button type="button" disabled={mailLimitCard.busy}
                            onclick={() => saveMailLimit({ action: "default" })}>use the default ({megabytes(mailLimit.defaultBytes)})</button>
                  {/if}
                  <button type="button" onclick={() => (editingMailLimit = false)}>cancel</button>
                </div>
              </form>
            {/if}
            {#if mailLimitCard.problem}<div class="adminproblem">{mailLimitCard.problem}</div>{/if}
          {/if}

          {#if view.mailbox}
            {@const mailbox = view.mailbox}

            {#if !mailbox.configured && !editing}
              <div class="placerow mailboxrow"><button onclick={openMailboxEditor}>set up mailbox…</button></div>
            {/if}
            {#if mailbox.configured && !editing && !rotating && !aliasRotating}
              <!-- "check connection" is gone (#1071): "test this mailbox"
                   above runs the same IMAP verify, plus the outgoing mail half.
                   "change mailbox…" leads the row (#1629, direction J). -->
              <div class="placerow mailboxrow">
                <!-- #1651: first in the Mailbox half's row (design J, one card). -->
                <button disabled={mailCard.busy !== null || fetchNowRefusal(mailbox) !== ""}
                        title={fetchNowRefusal(mailbox)}
                        onclick={() => mailboxAction("fetch", { action: "fetch_now" })}>{mailCard.busy === "fetch" ? "fetching…" : "fetch now"}</button>
                <button onclick={openMailboxEditor}>change mailbox…</button>
                <button disabled={mailCard.busy !== null}
                        onclick={() => mailboxAction("probe", { action: "probe" })}>run setup probe</button>
                <button disabled={mailCard.busy !== null}
                        onclick={() => mailboxAction("enabled", {
                          action: mailbox.enabled ? "disable" : "enable",
                          expectedVersion: mailbox.version,
                        })}>{mailbox.enabled ? "pause ingest" : "resume ingest"}</button>
                <button disabled={mailCard.busy !== null} onclick={() => { rotating = true; password = ""; }}>
                  rotate password…</button>
                <!-- #1151 A1-F3: the phone layout's own "rotate every address",
                     missing here until now. -->
                <button disabled={mailCard.busy !== null}
                        onclick={() => { aliasRotating = true; aliasGraceDays = ALIAS_GRACE_DAYS; }}>
                  rotate every address…</button>
                <!-- #1151 A1-S2: armed first, same two-tap as the phone's own
                     remove-credential ArmButton — this used to fire on one
                     unconfirmed click. -->
                <button class="dangerbtn" class:armed={mailboxArmed === "remove"} disabled={mailCard.busy !== null}
                        onclick={(event) => twoTapMailbox("remove",
                          () => mailboxAction("remove", { action: "remove", expectedVersion: mailbox.version }),
                          event.currentTarget)}>
                  {mailboxArmed === "remove" ? "tap again to remove the credential" : "remove credential"}</button>
              </div>
            {/if}

            {#if aliasRotating}
              <!-- #1151 A1-F3: every member's relay address gets a fresh one;
                   old addresses keep collecting for the grace period below.
                   Same act, same default grace, same two-tap as the phone's
                   own "rotate every address" sheet. -->
              <form class="mailboxform" onsubmit={(event) => {
                event.preventDefault();
                twoTapMailbox("alias", () => mailboxAction("alias", {
                  action: "rotate_alias_key", expectedVersion: mailbox.version, graceDays: aliasGraceDays,
                }), event.submitter);
              }}>
                <p class="mailboxnote">Every member gets a new relay address. Mail sent to an old one still arrives until its
                  grace period runs out.</p>
                <label>old addresses keep working for (days)
                  <input type="number" min="0" max="90" bind:value={aliasGraceDays} required /></label>
                <div class="placerow mailboxrow">
                  <button type="submit" class="dangerbtn" class:armed={mailboxArmed === "alias"} disabled={mailCard.busy !== null}>
                    {mailboxArmed === "alias" ? "tap again to rotate every address" : "rotate every address"}</button>
                  <button type="button" onclick={() => { aliasRotating = false; mailboxArm.disarm(); }}>cancel</button>
                </div>
              </form>
            {/if}

            {#if rotating}
              <!-- The new password is proven against the provider before it
                   is committed; a refusal leaves the old one active. -->
              <form class="mailboxform" onsubmit={(event) => {
                event.preventDefault();
                mailboxAction("rotate", { action: "rotate", expectedVersion: mailbox.version, password });
              }}>
                <label>new password
                  <input type="password" autocomplete="new-password" bind:value={password} required /></label>
                <div class="placerow mailboxrow">
                  <button type="submit" disabled={mailCard.busy !== null}>verify and rotate</button>
                  <button type="button" onclick={() => { rotating = false; password = ""; }}>cancel</button>
                </div>
              </form>
            {/if}

            {#if editing}
              <form class="mailboxform" onsubmit={(event) => {
                event.preventDefault();
                mailboxAction("set", { action: "set", expectedVersion: mailbox.version, ...draft, password });
              }}>
                <label>host <input bind:value={draft.host} required /></label>
                <label>port <input type="number" min="1" max="65535" bind:value={draft.port} required /></label>
                <label>account <input bind:value={draft.accountUser} placeholder="intake@example.com" required /></label>
                <label>folder <input bind:value={draft.mailbox} required /></label>
                <label>tls name <input bind:value={draft.tlsServerName} placeholder="same as host" /></label>
                <div class="provfield">
                  <label for="ad-provider">provider</label>
                  <button type="button" id="ad-provider" class="provbtn" aria-haspopup="dialog" aria-expanded={providerOpen}
                          onclick={() => { providerOpen = !providerOpen; }}>{draft.providerProfile}</button>
                  {#if providerOpen}
                    <div class="provseat" data-chooser-card>
                      <ChooserCard ask={providerAsk(draft.providerProfile)} layout="beside" onpick={(profile) => { draft.providerProfile = profile; closeProvider(true); }}
                                   onclose={() => closeProvider(true)} />
                    </div>
                  {/if}
                </div>
                <label>envelope header <input bind:value={draft.trustedRecipientHeader} required /></label>
                <label>poll seconds
                  <input type="number" min="30" max="3600" bind:value={draft.pollSeconds} required /></label>
                <label>password
                  <input type="password" autocomplete="new-password" bind:value={password} required /></label>
                <p class="mailboxnote">Relay addresses are plus-addresses of this account, so it has to be one the
                  provider delivers sub-addressed mail to. The password is stored encrypted and never shown again.</p>
                <div class="placerow mailboxrow">
                  <button type="submit" disabled={mailCard.busy !== null}>verify and save</button>
                  <button type="button" onclick={() => { editing = false; providerOpen = false; password = ""; }}>cancel</button>
                </div>
              </form>
            {/if}

            {#if view.mailbox?.configured && !editing && fetchNowRefusal(view.mailbox)}<div class="adminproblem">fetch now is off: {fetchNowRefusal(view.mailbox)}</div>{/if}
            {#if mailCard.outcome}<div class="adminproblem" class:ok={mailCard.outcome === "verified" || mailCard.outcome === "delivered" || mailCard.outcome === "fetched"}>{mailCard.fetched ? fetchNowWords(mailCard.outcome, mailCard.fetched) : probeWords(mailCard.outcome, view.mailbox?.providerProfile)}</div>{/if}
            {#if mailCard.problem}<div class="adminproblem">{mailCard.problem}</div>{/if}
          {/if}

          <!-- The Sending half (#1629): how Orbit sends invitations, reminders
               and address checks. -->
          <div class="sublabel next">Sending</div>
          {#if view.failed.sending}
            <div class="adminproblem" role="alert">sending not shown — Orbit could not reach the sending settings{stillNoAnswer ? " (tried again, still no answer)" : ""}<button class="retry" disabled={retrying} onclick={rereadScreen}>try again</button></div>
          {:else}
            {@const sending = view.sending}
            {#if sending?.via}
              {@const rows = sendingRowsOf(sending, jobsClock)}
              <div class="kv"><span>sends as</span><b>{rows.sendsAs}</b></div>
              <div class="kv"><span>via</span><span><b>{rows.viaWho}</b> · {rows.viaWhere}</span></div>
              <div class="kv"><span>password</span>
                {#if sending.password === "mailbox"}<b>the mailbox’s</b>
                {:else if sending.credentialSetBy}<b>set by {sending.credentialSetBy} · {dayMonthYear(sending.credentialSetAt ?? "")}</b>
                {:else if sending.password === "set"}<b>set · {dayMonthYear(sending.credentialSetAt ?? "")}</b>
                {:else}<b>not set</b>{/if}
              </div>
              <div class="kv"><span>last sent</span>
                {#if rows.lastSent}<span><b>{rows.lastSent.what}</b> · {rows.lastSent.when}</span>{:else}<b>nothing yet</b>{/if}
              </div>
              {@render testRow("relay")}
              {#if !sending.configured}<div class="adminproblem" role="alert">{SENDING_NOT_SET}</div>{/if}
              {#if sending.source === "imported"}
                <div class="adminproblem calm" role="status">copied from .env-orbit on {dayMonthYear(sending.setAt ?? "")} · the SMTP lines there can go now · <a class="how" href={SENDING_HOW_HREF} target="_blank" rel="noopener noreferrer">how</a></div>
              {/if}
            {:else}
              {@render testRow("relay")}
              <div class="adminproblem" role="alert">{SENDING_NOT_SET}</div>
              {#if importSkipped}
                <div class="adminproblem calm" role="status">the SMTP lines in .env-orbit could not be copied: {importSkippedWords(importSkipped.reason)} · set sending up here · <a class="how" href={SENDING_HOW_HREF} target="_blank" rel="noopener noreferrer">how</a></div>
              {/if}
            {/if}

            {#if sendingEditing}
              {@const submission = mailboxSubmissionHost(view.mailbox)}
              <form class="mailboxform" onsubmit={(event) => { event.preventDefault(); submitSending(); }}>
                <div class="choice" role="group" aria-label="send through"><span>send through</span>
                  <div class="opts">
                    <button type="button" aria-pressed={sendDraft.via === "mailbox"} disabled={!view.mailbox?.configured}
                            onclick={() => (sendDraft.via = "mailbox")}>the mailbox account</button>
                    <button type="button" aria-pressed={sendDraft.via === "account"}
                            onclick={() => (sendDraft.via = "account")}>another account</button>
                  </div>
                </div>
                {#if sendDraft.via === "account"}
                  <label>host <input bind:value={sendDraft.host} autocomplete="off" required /></label>
                  <label>port <input type="number" min="1" max="65535" bind:value={sendDraft.port} required /></label>
                  <div class="choice cell" role="group" aria-label="security"><span>security</span>
                    <div class="opts">
                      <button type="button" aria-pressed={sendDraft.security === "starttls"}
                              onclick={() => pickSecurity("starttls")}>STARTTLS</button>
                      <button type="button" aria-pressed={sendDraft.security === "implicit_tls"}
                              onclick={() => pickSecurity("implicit_tls")}>TLS</button>
                    </div>
                  </div>
                  <label>user <input bind:value={sendDraft.user} autocomplete="off" required /></label>
                  <label class="whole">password
                    <input type="password" autocomplete="new-password" bind:value={sendPassword} required /></label>
                {/if}
                <label>sender name <input bind:value={sendDraft.senderName} maxlength="80" required /></label>
                <label>sender address <input type="email" bind:value={sendDraft.senderAddress} required /></label>
                {#if sendDraft.via === "mailbox"}
                  <p class="mailboxnote">via {submission}, port 587, STARTTLS, signed in as {view.mailbox?.accountUser ?? ""}</p>
                {/if}
                <div class="placerow mailboxrow">
                  <button type="submit" disabled={sendCard.busy}>verify and save</button>
                  <button type="button" onclick={() => { sendingEditing = false; sendPassword = ""; }}>cancel</button>
                </div>
                <p class="mailboxnote">Orbit signs in to the server before saving. The password is never shown again.</p>
              </form>
            {:else if !view.failed.sending}
              <div class="placerow mailboxrow">
                <button onclick={openSendingEditor}>{sending?.via ? "change sending…" : "set up sending…"}</button>
              </div>
            {/if}
            {#if sendCard.outcome}<div class="adminproblem" class:ok={sendCard.outcome === "verified"}>{sendingOutcomeWords(sendCard.outcome)}</div>{/if}
            {#if sendCard.problem}<div class="adminproblem">{sendCard.problem}</div>{/if}
          {/if}
        </div>

        <div class="half">
          <div class="cardhead"><h2>Operations</h2></div>
          {#each view.services ?? [] as [tone, name, detail] (name)}
            <div class="svc"><i style="background:var(--{tone})"></i><b>{name}</b><small>{detail}</small></div>
          {/each}
          {#if view.failed.services}
            <div class="adminproblem" role="alert">not shown — Orbit could not reach the service checks{stillNoAnswer ? " (tried again, still no answer)" : ""}<button class="retry" disabled={retrying} onclick={rereadScreen}>try again</button></div>
          {/if}
        </div>
      </div>

    </div>

    {#if view.instance}
      <div class="strip">{view.instance}</div>
    {:else if view.failed.instance}
      <div class="strip" role="alert">version not shown — Orbit could not reach this instance’s build{stillNoAnswer ? " (tried again, still no answer)" : ""}<button class="retry" disabled={retrying} onclick={rereadScreen}>try again</button></div>
    {/if}
  {/if}
</div>
</div>
