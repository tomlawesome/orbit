import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import pixelmatch from "pixelmatch";
// Kept by owner decision on #1063 (#1115 evidence, 2026-09-24): a trial swap
// to @napi-rs/canvas (already a runtime dependency, decode via loadImage +
// getImageData, encode via toBuffer("image/png")) moved the "item" screen's
// baseline diff from 1379 to 1510 pixels on an unchanged tree -- canvas's
// colour handling shifts pixel values, so it fails the zero-move bar this
// swap needed. Every other screen was unaffected. Reconsider on a pngjs CVE
// or a Node version pngjs stops supporting.
// @ts-expect-error -- pngjs ships no declaration file and none is vendored for this project;
// there is no `@type`/`@typedef` spelling that fixes a missing module declaration.
import { PNG } from "pngjs";
import { settled } from "./settled.js";
import { APP } from "./pocket-states.js";
import { turnTourOn } from "./tour-switch.js";

/** @typedef {{ width: number, height: number, data: Buffer }} PngImage */

const here = dirname(fileURLToPath(import.meta.url));
const baselines = resolve(here, "baselines");
const artifacts = resolve(here, "../../test-results/fidelity");

/*
 * The two hosts the gate photographs. Overridable by environment, and
 * defaulted to the ports the config starts: more than one of these can be
 * running at a time on a shared machine — a screen being built, a gate being
 * re-run, an evidence capture — and a second run must be able to stand up its
 * own pair rather than silently reusing, or fighting over, somebody else's.
 * Unset, nothing about this file's behaviour changes.
 */
const MOCKUPS = process.env.FIDELITY_MOCKUPS ?? "http://127.0.0.1:5174";

/**
 * The visual gate, in two stages.
 *
 * `porting` — the screen has just been built and is compared against its
 * mockup. The budget is there to catch *drift of substance* — a missing
 * starfield, a reworded button, a restructured layout — not sub-perceptual
 * noise like a star mid-twinkle. This is the check that did not exist when the
 * v19 work was reverted (#408): the app was compared only against itself, so a
 * screen could be green while missing an entire sky.
 *
 * `owned` — the owner has seen the screen and iterated on it, so it has
 * deliberately moved away from the mockup, which becomes a historical record.
 * From then on the comparison is against the approved baseline: whatever the
 * owner last ratified. Every screen records *why* it moved.
 *
 * Baselines are written deliberately, never automatically:
 *
 *   UPDATE_BASELINE=1 pnpm fidelity
 *
 * Run that only once a change has been seen and approved.
 */
const PIXEL_THRESHOLD = 0.1;
const MAX_DIFF_RATIO = 0.001;

/**
 * Holds the one-take film at one of its own marks and settles there (#1098).
 *
 * Runs in the page, polled by waitForFunction, so it has to be safe to
 * evaluate over and over. The film is not a walk that stops and waits: it is
 * twelve chapters on a clock (web/src/lib/tour/film.js). What makes a frame
 * of it photographable is the film's own review hook, `window.__hold`: the
 * next time the film reaches the mark of that name it parks its clock and
 * holds the coroutine there (vocabulary.js, `mark`), with the veil, the
 * ring, the callout and the pill all left standing. `__held` says the hold
 * has happened.
 *
 * The chapter is asked for by id, never by index, and asked for exactly once
 * (the marker below): `__jump` restarts a chapter from its first line, so
 * pressing it on every poll would never let the film reach the mark.
 *
 * Settled means the galaxy has been placed, the film is held at the mark,
 * the veil is up over the sky with something actually lit through it — the
 * ring is the mark the whole screen exists to guard — the callout is on the
 * screen, and nothing on the film's own chrome is still in a transition
 * (the callout's .24s slide-in, the veil's fade): photographed mid-fade, the
 * same mark measures differently on every run.
 */
function tourHeldAtOthers() {
  const w = /** @type {any} */ (window);
  w.__hold = "others-gran";
  if (document.querySelectorAll(".minisys").length === 0) return false;
  if (typeof w.__jump !== "function" || !Array.isArray(w.__chapters)) return false;
  if (!w.__fidelityJumped) {
    const k = w.__chapters.findIndex((/** @type {{ id: string }} */ c) => c.id === "others");
    if (k < 0) return false;
    w.__fidelityJumped = true;
    w.__jump(k);
    return false;
  }
  if (w.__held !== "others-gran") return false;
  const veil = document.getElementById("orbit-tour-veil");
  const chrome = document.getElementById("orbit-tour-film");
  const pill = document.getElementById("orbit-tour-transport");
  if (!veil || !chrome || !pill) return false;
  if (getComputedStyle(veil).opacity === "0") return false;
  if (!chrome.querySelector(".tourfilm-ring")) return false;
  if (!chrome.querySelector(".tourfilm-callout")) return false;
  return [veil, chrome, pill].every(
    (el) => !el.getAnimations({ subtree: true }).some((a) => a instanceof CSSTransition),
  );
}

/**
 * #1083: the same hold as `tourHeldAtOthers`, above, but for the pocket
 * dialect — keyed on `.msys` (the pocket's own pill chips) rather than the
 * desk's `.minisys`, and reading the pocket's own chapter id (`others`,
 * unchanged — the registry is one list for both dialects).
 */
function tourHeldAtOthersPocket() {
  const w = /** @type {any} */ (window);
  w.__hold = "others-gran";
  if (document.querySelectorAll(".msys").length === 0) return false;
  if (typeof w.__jump !== "function" || !Array.isArray(w.__chapters)) return false;
  if (!w.__fidelityJumped) {
    const k = w.__chapters.findIndex((/** @type {{ id: string }} */ c) => c.id === "others");
    if (k < 0) return false;
    w.__fidelityJumped = true;
    w.__jump(k);
    return false;
  }
  if (w.__held !== "others-gran") return false;
  const veil = document.getElementById("orbit-tour-veil");
  const chrome = document.getElementById("orbit-tour-film");
  const pill = document.getElementById("orbit-tour-transport");
  if (!veil || !chrome || !pill) return false;
  if (getComputedStyle(veil).opacity === "0") return false;
  if (!chrome.querySelector(".tourfilm-ring")) return false;
  if (!chrome.querySelector(".tourfilm-callout")) return false;
  return [veil, chrome, pill].every(
    (el) => !el.getAnimations({ subtree: true }).some((a) => a instanceof CSSTransition),
  );
}

/**
 * #1083: the pocket's own chapter 11 ("Your sky"), held at `sky-settings` —
 * the account hatch up, the settings row ringed, the pill docked to the top
 * (owner's 1a). Settle also requires the sheet to be open and the pill's own
 * `.top` class, so the frame is never photographed mid-dock.
 */
function tourHeldAtSkySettingsPocket() {
  const w = /** @type {any} */ (window);
  w.__hold = "sky-settings";
  if (typeof w.__jump !== "function" || !Array.isArray(w.__chapters)) return false;
  if (!w.__fidelityJumped) {
    const k = w.__chapters.findIndex((/** @type {{ id: string }} */ c) => c.id === "sky");
    if (k < 0) return false;
    w.__fidelityJumped = true;
    w.__jump(k);
    return false;
  }
  if (w.__held !== "sky-settings") return false;
  const veil = document.getElementById("orbit-tour-veil");
  const chrome = document.getElementById("orbit-tour-film");
  const pill = document.getElementById("orbit-tour-transport");
  if (!veil || !chrome || !pill) return false;
  if (getComputedStyle(veil).opacity === "0") return false;
  if (!chrome.querySelector(".tourfilm-ring")) return false;
  if (!chrome.querySelector(".tourfilm-callout")) return false;
  if (!document.querySelector(".p-sheet-layer.open")) return false;
  if (!pill.classList.contains("top")) return false;
  return [veil, chrome, pill].every(
    (el) => !el.getAnimations({ subtree: true }).some((a) => a instanceof CSSTransition),
  );
}

/**
 * #1618: the what's-new card is up, its heading focused (both sides: the
 * sheet marks `__ready` once drawn, the app's home marks itself ready).
 */
function whatsNewUp() {
  const ready = (/** @type {any} */ (window)).__ready === true || document.body.dataset.homeReady === "true";
  const dialog = document.querySelector('[role="dialog"][aria-labelledby]');
  if (!ready || !dialog) return false;
  const heading = document.getElementById(dialog.getAttribute("aria-labelledby") ?? "");
  return heading !== null && document.activeElement === heading;
}

/*
 * #1618: the sheet sets its root at 14px (`html,body{font:14px/1.5 ...}`), so
 * the two sizes it lifted from the sign-in door in rem -- `Got it` and `All
 * release notes`, `.75rem` -- draw at 10.5px there, under the app's 12px floor
 * (pocket/tokens.css), while the door they were lifted from draws them at 12px
 * on the app's 16px root. The build keeps the door's 12px. Only rem reads the
 * root, and those two rules are the sheet's only rem, so giving the sheet the
 * browser's 16px root changes those two and nothing else (body text keeps its
 * 14px). If the sheet ever drops the rule the replacement matches nothing.
 */
const whatsNewSheetRoot = (/** @type {string} */ html) =>
  html.replace("html,body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 var(--ui)}",
    "html,body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 var(--ui)}html{font-size:16px}");

/* The sheet's draft copy (j-whats-new.html), as GET /api/whats-new answers it. */
const WHATS_NEW_EVERYONE = [
  { lead: "Planets wear your section’s colour.", text: "Each section has a colour you choose; its items show it on the sky." },
  { lead: "Size is cost or importance.", text: "Pick which one planet size shows, in Settings." },
  { lead: "Items now have an importance.", text: "Your existing items say “not set” until you give them one." },
  { lead: "Names up close.", text: "Planets due within 30 days show their name. Change the days in Settings." },
];
const WHATS_NEW_ADMINS = [
  { lead: "The first-run tour is off.", text: "New members land straight on the sky." },
  { lead: "Notes like this one.", text: "Every release can carry a note for members and one for administrators; people see each once." },
];
const WHATS_NEW_MEMBER = { version: "v0.3.4", releases: [{ version: "v0.3.4", forEveryone: WHATS_NEW_EVERYONE }] };
const WHATS_NEW_ADMIN = {
  version: "v0.3.4",
  releases: [{ version: "v0.3.4", forEveryone: WHATS_NEW_EVERYONE, forAdministrators: WHATS_NEW_ADMINS }],
};

/**
 * @typedef {{
 *   name: string,
 *   path: string,
 *   stage?: "porting" | "owned",
 *   baseline?: false,
 *   mockup?: string,
 *   settle: () => boolean,
 *   mockupOnly?: string[],
 *   signedOut?: boolean,
 *   reducedMotion?: "reduce" | null,
 *   mockupTrim?: (html: string) => string,
 *   viewport?: { width: number, height: number },
 *   pack?: string,
 *   tourDue?: boolean,
 *   availability?: Record<string, unknown> | null,
 *   claimAccepted?: boolean,
 *   whatsNew?: Record<string, unknown> | null,
 *   region?: string,
 *   relay?: Record<string, unknown> | null,
 *   waiting?: number,
 * }} Screen
 */

/** @type {Screen[]} */
const SCREENS = [
  {
    name: "login",
    path: "/login",
    /*
     * Back to PORTING, and against a different sheet (#410, §15). The owner
     * ratified the login/logout flight verbatim on 2026-08-16 — "nothing short
     * of amazing... Ship these in that exact form" — and ruled in the same
     * breath that they are not first-run dressing: "they ship as THE login and
     * logout screens for every user, every time". So the sign-in is a fresh
     * port of first-run.html's own login layer and has to earn its baseline
     * against it.
     *
     * CORRECTED 2026-08-17. The line that used to end this note — that the
     * 2026-08-14 hero lockup was history from that ruling on — read the
     * ratification too widely. What the owner ratified verbatim was the
     * FLIGHT; the sheet's login CHROME was design/family/login.html's older
     * v18 drawing, reproduced by accident, and the owner struck it: "the
     * flight's login screen uses THE MOST RECENT APPROVED LOGIN (the 08-14
     * rulings: no ribbon, the current lockup)... there shouldnt be a footer."
     * The 08-14 hero is therefore current, in the sheet and in the app alike,
     * which is why this entry still ports against the sheet and still reads 0.
     */
    /* owned (owner, 2026-10-08): the door follows orbit-site now (#1253, #1321), not design/v19/first-run.html. */
    stage: "owned",
    mockup: "/design/v19/first-run.html",
    /*
     * The sheet's DEFAULT state is the first-run card standing on the login.
     * The state this screen ships is the one UNDER it, and toLogin() is the
     * sheet's own name for it — the demos toolbar's button calls exactly this.
     * Asking for it here rather than clicking keeps the selection in the gate,
     * where it is read alongside the budget.
     *
     * The same predicate settles the app, which has no such function and no
     * card: `lit` is first light, in both.
     */
    settle: () => {
      if (typeof (/** @type {any} */ (window)).toLogin === "function" && document.body.classList.contains("showform")) {
        (/** @type {any} */ (window)).toLogin();
      }
      return document.body.classList.contains("lit")
        && !document.body.classList.contains("showform");
    },
    /* The sheet's own scaffolding: the demos toolbar that replays the flight
       and switches packs, and the footer line describing the proposal. */
    mockupOnly: [".demos", ".sheet"],
  },
  {
    name: "logout",
    path: "/logout",
    /*
     * A RATIFIED REPLACEMENT, not a drift (§15, owner 2026-08-17): "the
     * descent is the default logout (re-confirmed)... the old /logout sunset
     * retires." What this entry used to watch was CON-17's sunset, owned since
     * 2026-08-14 against design/family/logout.html. That screen is gone from
     * the product, so watching it would be watching nothing.
     *
     * What /logout serves now is the surface the ratified descent lands on, so
     * this goes back to PORTING against the sheet that draws it — the same
     * sheet the login is ported from, which is the point: one drawing, two
     * ends of one session. It earns a fresh baseline against the design the
     * way every ported screen does.
     */
    /* owned (owner, 2026-10-08): the door follows orbit-site now (#1253, #1321), not design/v19/first-run.html. */
    stage: "owned",
    mockup: "/design/v19/first-run.html",
    /*
     * The sheet's DEFAULT state is the first-run card on the login; the state
     * this screen ships is the far end of the descent, and toDusk() is the
     * sheet's own name for it (as toLogin() is for the login's). Asking for it
     * rather than playing five seconds of flight keeps the selection in the
     * gate, where it is read alongside the budget.
     *
     * The same predicate settles the app, which has no such function: the
     * goodbye is two body classes in both, because the staging is
     * class-driven — which is also why the reduced-motion descent can drop
     * every frame of the journey and still arrive here.
     */
    settle: () => {
      if (typeof (/** @type {any} */ (window)).toDusk === "function" && !document.body.classList.contains("showdusk")) {
        (/** @type {any} */ (window)).toDusk();
      }
      return document.body.classList.contains("showdusk")
        && document.body.classList.contains("farewell");
    },
    /*
     * The one screen in the family that has only ONE reader. A signed-in
     * visitor to /logout is handed on to /home — the goodbye is the end of the
     * descent, earned by revocation, and showing "You are signed out." to a
     * live session would be a lie the interface tells before doing the work.
     * The fixture harness answers every session question with "yes, signed
     * in", which for this address is precisely the wrong reader, so the gate
     * says who is knocking.
     */
    signedOut: true,
    /* The sheet's own scaffolding: the demos toolbar that replays the flight
       and switches packs, and the footer line describing the proposal. */
    mockupOnly: [".demos", ".sheet"],
  },
  {
    /*
     * THE "NAME YOUR OWN SYSTEM" DRAWER (#1263, ruling revised 2026-10-06).
     * The create questions stand in the belong card since the arrival flies
     * once: the newcomer's question arrived at, its footer's handle open and
     * the three fields, the sections note and Create dropped in below. It
     * replaces the ported create card (`first-run`, against
     * design/v19/first-run.html), which the ruling supersedes for the
     * arrival, so like `newcomer` it is the app against itself: there is no
     * sheet for the drawer to port against.
     *
     * The fixture pins the two answers the drawer reads off the browser — the
     * time zone and the currency — to the card's own first options, because
     * a select shows what the machine running the gate is set to otherwise.
     */
    name: "newcomer-drawer",
    path: "/?arrival=newcomer&drawer=1",
    settle: () => document.querySelectorAll(".minisys").length > 0
      && document.body.classList.contains("belong")
      && Boolean(document.querySelector(".nf .belong #hhname")),
  },
  {
    /*
     * THE ONE-LINE REFUSAL, in the drawer (§15 third pass: "the rejection is
     * one line"; #1263): the warm line under the name, naming the system that
     * holds it and offering the road to it. The ring's settle-back went with
     * the ring, so this is at rest as soon as it is drawn.
     */
    name: "newcomer-drawer-error",
    path: "/?arrival=newcomer&drawer=1&reject=Harlow%20Home",
    settle: () => document.querySelectorAll(".minisys").length > 0
      && document.body.classList.contains("belong")
      && document.body.classList.contains("rejected"),
  },
  /*
   * ══ THE DOOR'S FOUR CARDS AND THE SETUP SCREEN (#914) ═══════════════════
   *
   * Composition ruled by the owner on 2026-09-09 (design/owner-decisions.md
   * §17; docs/plans/m7-local-accounts.md §2.7), with no design round: #906
   * was closed as superseded. There is therefore no mockup to port against —
   * these five earn a baseline directly, which is what "owned" means here,
   * and the drawing they are judged against is the first-household card's,
   * shared rather than copied (web/src/lib/ringcard.css). If one of them
   * drifts a padding from `first-run`, that entry's own 0-pixel port against
   * design/v19/first-run.html is what catches it.
   *
   * Each names the availability body that puts its card on the screen, the
   * same way the goodbye names its reader: the state is stated in the gate,
   * beside the budget, rather than clicked into being.
   */
  {
    /* UNCLAIMED: one field, one sentence, and no Sign in gate at all. */
    name: "door-claim",
    path: "/login",
    availability: {
      configured: true, phase: "running", contactAddress: null,
      claimed: false, methods: { local: true, oidc: true },
    },
    settle: () => document.body.classList.contains("lit")
      && document.body.classList.contains("showform")
      && Boolean(document.querySelector("#claimcode"))
      && document.querySelectorAll("#gate").length === 0,
  },
  {
    /*
     * CREATE MODE, reached the way an operator reaches it: by the link in the
     * container's own start-up notice. The fragment carries an obviously
     * fake code, the claim POST is answered as accepted (capture()'s
     * `claimAccepted`), and the card that appears is the first
     * administrator's identity — with the one identity-provider line under
     * the fields, because this body says a provider is configured.
     *
     * It also photographs ADR-0022 §1's other half: by the time the shutter
     * opens the fragment is gone from the address bar, cleared by
     * `history.replaceState` before the first request went out.
     */
    name: "door-identity",
    path: "/login#claim=ABCD-EFGH-2345",
    availability: {
      configured: true, phase: "running", contactAddress: null,
      claimed: false, methods: { local: true, oidc: true },
    },
    claimAccepted: true,
    settle: () => document.body.classList.contains("lit")
      && document.body.classList.contains("showform")
      && Boolean(document.querySelector("#idname"))
      && location.hash === "",
  },
  {
    /* LOCAL-ONLY, CLAIMED: the ring holds the sign-in card outright. */
    name: "door-local",
    path: "/login",
    availability: {
      configured: true, phase: "running", contactAddress: null,
      claimed: true, methods: { local: true, oidc: false, localAccounts: true },
    },
    settle: () => document.body.classList.contains("lit")
      && document.body.classList.contains("showform")
      && Boolean(document.querySelector("#idemail"))
      && document.querySelectorAll("#idname").length === 0,
  },
  {
    /*
     * MIXED MODE: the ratified door, unchanged, plus the one quiet line. The
     * `login` entry above photographs the same screen WITHOUT the line — its
     * body carries no methods at all — so the pair is what proves the ruling
     * was kept: everything but the line is the same pixels.
     */
    name: "door-mixed",
    path: "/login",
    availability: {
      configured: true, phase: "running", contactAddress: null,
      claimed: true, methods: { local: true, oidc: true, localAccounts: true },
    },
    settle: () => document.body.classList.contains("lit")
      && !document.body.classList.contains("showform")
      && Boolean(document.querySelector("#gate"))
      && Boolean(document.querySelector("#localopen")),
  },
  {
    /*
     * THE SETUP SCREEN: the same card in its fourth mode. The token in the
     * path is an obvious placeholder and is never presented — the screen
     * draws before anything is asked of the server, and the gate never
     * presses the button.
     */
    name: "setup",
    path: "/setup/fidelity-gate-placeholder-token",
    settle: () => document.body.classList.contains("lit")
      && document.body.classList.contains("showform")
      && Boolean(document.querySelector("#idagain")),
  },
  {
    /*
     * THE NEWCOMER'S QUESTION (§15 second pass, ruling 4), arrived at: the
     * labelled sky, the north star, and the centred "where do you belong?" with
     * its rows and its other road. The state a reader is left in at the end of
     * the climb, and the state a refresh of it serves directly — which is why
     * it can be photographed at all.
     *
     * BASELINE ONLY, deliberately, and this is the justification. The sheet
     * hand-places its five systems at literal coordinates; the app places every
     * constellation at its own identity-derived bearing (#428's law, one pure
     * function of (households, camera, viewport)), so no fixture can put the
     * app's sky where the sheet's is drawn without faking the ids that produce
     * it. And §11's labelled sky carries NO planets — "id and name are the
     * entire surface a non-member sees" — where the sheet's constellations
     * carry theirs. Both differences are ratified product, so a porting
     * comparison here would measure the ratification rather than drift. What
     * this entry guards is the app against itself from here on.
     */
    name: "newcomer",
    path: "/?arrival=newcomer",
    /* Settled once the sky is placed and the question has arrived in the space
       the count left. */
    settle: () => document.querySelectorAll(".minisys").length > 0
      && document.body.classList.contains("belong"),
  },
  {
    name: "notfound",
    /* Reached the way a user reaches it: by asking for something that isn't there. */
    path: "/this-page-does-not-exist",
    /* owned (owner 105a, 2026-12-21, #2125): approved as built, with the language row from orbit-site#192 round 3 under the line and link and the glow fitted above the words on short phones. The mock-up no longer draws this screen, so it is not compared with it any more; the baseline is the approved build. */
    stage: "owned",
    mockup: "/design/family/404-gravity.html",
    /* No dawn here — it settles once the lensed arcs have been drawn. */
    settle: () => document.querySelectorAll("#lensarcs path").length > 0,
    /* The mockup explains its own concept to the reviewer; the product does not. */
    mockupOnly: [".foot"],
  },
  {
    name: "stumble",
    /* The 500 (#1139): a fixtures-only route that genuinely fails in load. */
    path: "/kit/stumble",
    stage: "owned",
    settle: () => document.querySelectorAll(".stumble .digit").length === 3,
  },
  {
    name: "maintenance",
    /* The fixture window has three entries, so this is the state WITH the
       arrow — the drawer closed, as it first renders. The one-entry state,
       which is what almost every real window looks like, is the same screen
       with `?entries=one` and is asserted in web/tests/rig/maintenance.spec.js
       rather than photographed: it is the three-entry frame minus the arrow. */
    path: "/maintenance",
    stage: "porting",
    mockup: "/design/family/maintenance.html",
    settle: () => document.querySelectorAll("#farstars circle").length > 0,
    /* The mockup annotates its own demo loop for the reviewer; the product does not. */
    mockupOnly: [".foot"],
  },
  {
    name: "maintenance-mobile",
    /* The same screen in the pocket (#526): the notice column has to clear
       the ring and the drawer has to stop at the screen's edge on a phone. */
    path: "/maintenance",
    stage: "porting",
    mockup: "/design/family/maintenance.html",
    viewport: { width: 400, height: 850 },
    settle: () => document.querySelectorAll("#farstars circle").length > 0,
    mockupOnly: [".foot"],
  },
  {
    name: "mobile",
    /* Same path as home: the pocket is a dialect of it, not a second screen
       (#430). What selects between them is the viewport below, which is why
       the gate having per-screen frames is what makes one URL possible. */
    path: "/home",
    /* Accepted by the owner after the #1120 review round, 2026-09-26: the
       phone home is done, not still being ported, so `/design/family/
       mobile-home.html` is now a historical record rather than a live
       comparison target. Re-cut 2026-09-28 with the owner's approval: each
       signal its own dashed card (#1142) and no doubled top edge on a
       group's second card (#1157). */
    stage: "owned",
    /* The dialect's own frame: `.mpage` is drawn at max-width 400 and the sky
       behind it at a 400×850 viewBox, so that is the sheet of glass to
       compare, not a desk viewport with a narrow column down the middle. */
    viewport: { width: 400, height: 850 },
    /* The dial is static chrome and exists before the workspace fetch
       resolves, so waiting on it alone photographed an empty pocket --
       no households, no rows, no bodies on the dial. `.msys` is drawn
       from the data, so it is the dialect's own `.minisys`: the same
       "the galaxy has been placed" condition home settles on. */
    settle: () => Boolean(document.querySelector(".mdial svg"))
      && document.querySelectorAll(".msys").length > 0,
  },
  {
    name: "about",
    /* #1256: built from the design record on the issue, which has no mockup
       sheet to port against, so the screen is judged against its own
       baseline from the first one. Settled once card 1's fixture rows are in
       (they arrive client-side); cards 2 and 3 are in the server render. */
    path: "/about",
    stage: "owned",
    settle: () => document.querySelectorAll(".about-page .orbit .kv").length > 0,
  },
  {
    name: "about-pocket",
    /* The same one layout at a phone's width (#1256, owner answer 8): the
       pocket chrome above it and the kit's floor in the type. */
    path: "/about",
    stage: "owned",
    viewport: { width: 390, height: 844 },
    settle: () => document.querySelectorAll(".about-page .orbit .kv").length > 0,
  },
  {
    name: "relay",
    /* The relay moved into Settings (#1509, direction N, ratified): it is the
       `your relay` tab of the Mail card, so the screen is Settings opened
       on it, compared with the ratified sheet's `working` scene. The
       standalone page (`/settings/mail`, against relay-satellites.html) is
       gone: the route only redirects here. */
    path: "/settings#mail",
    /* owned (owner 27a, 2026-11-19): approved as built after room stars following the Planets setting and the "click to copy" button text (#1738); no longer compared with its mock-up (#1917). */
    stage: "owned",
    mockup: "/design/v19/relay-settings/round-2/n-relay-tab.html?shot#working",
    /* At rest, for the reason capture() gives: the sky streams on a
       requestAnimationFrame clock that `animations: "disabled"` cannot reach,
       and the design's own reduced-motion state holds it still on both sides. */
    reducedMotion: "reduce",
    /* Settled once the Mail card is up on its `your relay` tab with the
       relay's rows drawn (the relay arrives client-side). */
    settle: () =>
      document.querySelector('#mail [role="tab"][aria-selected="true"]')?.textContent?.trim() === "your relay"
      && document.querySelectorAll("#mail .kv").length > 0,
    /* ?shot already hides the sheet's demos rail and vignette. */
    /* Just the Mail card: the sheet draws the rest of Settings with its own
       person and without the Planets group (#1461), which are other screens'. */
    region: "#mail",
    /* After dark, the pack the sheet is drawn in (its default, as every sheet
       since round 8): the Mail card's accents are the pack's. */
    pack: "afterdark",
    waiting: 2,
    relay: {
      address: "orbit+k7q2@harlow.example", listening: "connected · listening",
      lastReceived: "2026-08-11T12:00:00.000Z", lastReceivedLabel: "2 hours ago", ingest: "enabled",
      sender: { address: "mira.harlow@mailbox.example", verified: true, verificationPending: false, expiresAt: null },
      senders: [
        { id: "row-seeded", address: "mira.harlow@mailbox.example", source: "account", verified: true, verificationPending: false, expiresAt: null, daysLeft: null },
        { id: "row-work", address: "mira.h@work.example", source: "manual", verified: false, verificationPending: false, expiresAt: null, daysLeft: 11 },
      ],
    },
  },
  {
    name: "create",
    path: "/create",
    stage: "porting",
    /*
     * The living backdrop (#474/#475/#476, §14), ratified 2026-09-02, replaces
     * the family sheet's still starfield: the instance's own households now
     * float in the distance, drawn by the same streamed generator (sky.js's
     * streamFactory, copied verbatim into the sheet) that the relay uses. The
     * sheet is pinned to the same seed the app derives under fixtures, which
     * is the only reason a living sky can be compared to a mockup at all.
     */
    mockup: "/design/v19/create-v3.html",
    /*
     * At rest, for the reason capture() gives: the sky streams on a
     * requestAnimationFrame clock that `animations: "disabled"` cannot reach.
     * The design's own reduced-motion state holds the clock at zero on both
     * sides, and both are photographed in it.
     */
    reducedMotion: "reduce",
    /* Settled once the card is up, the households have been sown, and the
       section row (#1058b/#1069, drawn once the household loads) has its
       buttons — none pressed, as the mockup's own row never is. */
    settle: () =>
      Boolean(document.getElementById("card"))
      && document.querySelectorAll(".chartback .csys").length > 0
      && document.querySelectorAll("#sections button").length > 0,
    /* The sheet's own scaffolding: the demos rail (re-roll, state switcher)
       and the footer naming the proposal. The account chrome the sheet
       draws was scaffolding too until #1010 -- the route renders it now, so
       it is compared like everything else. */
    mockupOnly: [".demos", "footer"],
  },
  {
    /*
     * THE ITEM SCREEN IS HOME'S DRAWER (#1319, owner-decisions §34). The
     * belt that stood here (#458, §15; ported against
     * design/v19/item-belt.html) retired in stage 3b and `/item/<id>` with
     * it: the drawer opens from `/home?item=<id>`, and the item is read, edited and
     * managed in its drawer on home, the preview card beside it. So this
     * screen is that arrival: the MOT's row open in place, the drawer's
     * rows, notes, documents and foot row (design/v19/belt-purpose/round-3/
     * f-preview-beside-tracked.html's `open` scene, with round 8's colour
     * per section and type).
     *
     * OWNED from its first baseline, as home is: the round-3 and round-8
     * sheets draw the drawer over home's old sun (home's own entry says
     * why that sheet no longer ports), so comparing against them would
     * measure the two suns, not the drawer. Re-cut 2026-10-08 for #1319:
     * the belt's screen became the drawer's.
     *
     * In after dark, the app's default pack, the pack the belt-purpose
     * sheets open in since round 8 (owner, 2026-10-08). At rest, for the
     * reason the relay and create give: home's sky drifts on a clock
     * `animations: "disabled"` cannot reach, and the design's own
     * reduced-motion state holds it still.
     */
    name: "item",
    path: "/home?item=i-mot",
    stage: "owned",
    pack: "afterdark",
    reducedMotion: "reduce",
    /* Settled once the galaxy has been placed (home's own condition) and the
       MOT's drawer is open with its documents listed -- the papers arrive
       client-side after the drawer does. */
    settle: () =>
      document.querySelectorAll(".minisys").length > 0
      && Boolean(document.querySelector('[id="i-mot-view"] [data-doc-row]')),
  },
  {
    name: "administration",
    path: "/administration",
    /* owned (owner 27a, 2026-11-19): approved as built after per-person actions (#1869); no longer compared with its mock-up (#1917). Moved on purpose: the rebuilt administration screen, ratified by the owner and reviewed against the redesign (#2131); the baseline is the approved build. */
    stage: "owned",
    /*
     * The living station backdrop (#472/#475, §14), ratified 2026-09-02,
     * replaces the family sheet's still starfield: the ISS — this instance's
     * own platform — drawn in the family's chart pen, streamed past on the
     * same non-looping generator (sky.js's streamFactory, copied verbatim
     * into the sheet) the relay and create use. The sheet is pinned to the
     * same seed the app derives under fixtures, which is the only reason a
     * living sky can be compared to a mockup at all.
     */
    mockup: "/design/v19/administration-iss.html",
    /*
     * At rest, for the reason capture() gives: the sky streams and the station drifts
     * on a requestAnimationFrame clock that `animations: "disabled"` cannot
     * reach. The design's own reduced-motion state holds the clock at zero
     * on both sides, and both are photographed in it.
     */
    reducedMotion: "reduce",
    /* Settled once the screen's first section is drawn (client-side data)
       and the station has flown a pass into the window. */
    settle: () =>
      Boolean(document.querySelector("[data-administration] .ad-panel"))
      && Boolean(document.querySelector(".station .att")),
    /* The sheet's own scaffolding: the demos rail (re-roll, freeze, the seed
       tag it carries) and the footer naming the proposal. */
    mockupOnly: [".demos", "footer"],
  },
  {
    name: "settings",
    path: "/settings",
    /* owned (owner, 2026-11-05): the built screen at d316a3df was approved,
       with round 6 L's Planets group, which design/v19/settings.html does
       not draw (#1461). Compared with its own baseline from here on. Moved on purpose: the example sky with the sun "Example home", the longer warning text, sky left and rows right (owner 52a, #2078), and "key date" for "due date" (61a, #2087). Re-baselined (#2125). */
    stage: "owned",
    mockup: "/design/v19/settings.html",
    /* Settled once the helm has its pack cards — the data arrives client-side. */
    settle: () => document.querySelectorAll(".pack").length > 0 && Boolean(document.querySelector(".memb")),
    mockupOnly: ["footer"],
  },
  {
    name: "inbox",
    path: "/inbox",
    /* owned (owner 27a, 2026-11-19): approved as built after "remove" left the unreadable fixture item (#1605); no longer compared with its mock-up (#1917). Moved on purpose (owner 2026-12-12, #2086): round 3 direction AA (73a), one column with the relay drawer on top, then review, still reading, failed, Filed; "key date" is 61a. Re-baselined (#2125). */
    stage: "owned",
    mockup: "/design/v19/inbox-layout/round-3/aa-several.html",
    /* Settled once the queue has its review card — the data arrives client-side. */
    settle: () => Boolean(document.querySelector(".receipt .actions")),
    /* The mockup's empty-queue demo toolbar and self-description. */
    mockupOnly: [".demos", "footer"],
  },
  {
    name: "household",
    /* The workspace fixture's own primary household, so the screen is read in
       its OWNER state — the one the mockup draws by default. */
    path: "/household/hh-harlow-1",
    /* owned (owner, 2026-11-05): the built screen at d316a3df was approved;
       its backdrop sky follows the log spacing (#1464, owner answer 7a),
       which household-manage.html predates. */
    stage: "owned",
    mockup: "/design/v19/household-manage.html",
    /* Settled once the roster has arrived — every payload this screen needs is
       fetched client-side, and the sections editor lays out beside it. */
    settle: () => document.querySelectorAll(".memb").length > 0 && Boolean(document.querySelector(".sec .toggle")),
    /* The mockup's owner/non-owner state toolbar and its self-description. */
    mockupOnly: [".demos", "footer"],
  },
  {
    name: "home",
    path: "/home",
    /* owned (owner, 2026-10-08): the sun is the live Furnace (#1250); design/v19/home.html still draws the old one. */
    stage: "owned",
    mockup: "/design/v19/home.html",
    /* Home settles once the galaxy has been placed, rather than on a dawn. */
    settle: () => document.querySelectorAll(".minisys").length > 0,
    /*
     * Mockup-only scaffolding, deliberately absent from the product: a DEMOS
     * toolbar for replaying POL states on demand, and a footer describing the
     * proposal and its issue number. Masked by name rather than by coordinates,
     * and masked in *both* images, so the budget measures real drift instead of
     * being quietly consumed by a known, intended difference.
     */
    mockupOnly: [".demos", "footer"],
  },
  /*
   * THE ONE-TAKE FILM, ONE FRAME PER GROUND (#1098; the walk these replaced
   * was #752's). Both photograph the SAME held mark — chapter 10's
   * `others-gran`, on /home: the veil up over the whole sky with one hole
   * cut round a real neighbouring sun, that sun lifted and ringed, its
   * callout beside it, and the transport pill parked — and differ only in
   * the pack in force:
   *
   *   tour-dark     star-chart, the veil graded against a dark ground;
   *   tour-light    dawn, against a light one, and the tight case: the ring
   *                 measures 3.03:1 against dawn's --bg where the floor is 3
   *                 (#866). A pack that moves the ring under that floor
   *                 moves this frame.
   *
   * Why this mark and not the dial's. The film has no dim and no forward
   * mode any more: one veil, the pack's own --bg at veil.js's OPACITY, with
   * holes, is the whole emphasis in every pack (veil.js). So the
   * frame worth guarding is the one where that veil is UP over the reader's
   * real sky with a real hole in it. Chapter 1 rings the dial on an unveiled
   * sky and chapters 3 and 5 are the same; the only unscrolled /home moment
   * with the veil up is chapter 10 — chapter 4 has it up too, but over a
   * page it has scrolled, which is a frame about scroll position, not the
   * veil. The pill is in every frame; held, it shows its paused face.
   *
   * OWNED, not porting, for the reason the walk's pair gave: the ratified
   * sheets (design/v19/tour/round-5/) are drawn over a synthetic sky to show
   * the TREATMENT, not a second drawing of home. Photographing the real
   * /home under the film against them would measure the difference between
   * two skies, not drift in the film.
   *
   * Both are photographed in the design's reduced-motion state, for the
   * reason capture() gives: home's sky drifts and its rotor turns on clocks
   * the film cannot pin, and the film takes seconds to reach a mark, so two
   * captures of the same mark otherwise land on different frames of the
   * drift — measured at 0.8%, eight times the budget. In that state the sky
   * holds still, the rotor stands, and the film's own motion (the dot's
   * travel, the lift, the veil's fade) arrives instead of playing, which is
   * the film's own reduced-motion rule (clock.js: `w()` waits nothing).
   */
  {
    name: "tour-dark",
    path: "/home",
    stage: "owned",
    pack: "starchart",
    tourDue: true,
    reducedMotion: "reduce",
    settle: tourHeldAtOthers,
  },
  {
    name: "tour-light",
    path: "/home",
    stage: "owned",
    pack: "dawn",
    tourDue: true,
    reducedMotion: "reduce",
    settle: tourHeldAtOthers,
  },
  /*
   * #1083: the pocket cut's own three owned frames, at 390x844 — the same
   * `others-gran` mark as the desk pair (dark and light, the ring's 3.03:1
   * case on dawn), plus one frame the desk has no equivalent for: the
   * transport docked to the top edge while a kit sheet is up (owner's 1a).
   */
  {
    name: "tour-pocket-dark",
    path: "/home",
    stage: "owned",
    pack: "starchart",
    tourDue: true,
    reducedMotion: "reduce",
    viewport: { width: 390, height: 844 },
    settle: tourHeldAtOthersPocket,
  },
  {
    name: "tour-pocket-light",
    path: "/home",
    stage: "owned",
    pack: "dawn",
    tourDue: true,
    reducedMotion: "reduce",
    viewport: { width: 390, height: 844 },
    settle: tourHeldAtOthersPocket,
  },
  {
    name: "tour-pocket-docked",
    path: "/home",
    stage: "owned",
    pack: "starchart",
    tourDue: true,
    reducedMotion: "reduce",
    viewport: { width: 390, height: 844 },
    settle: tourHeldAtSkySettingsPocket,
  },
  /*
   * THE WHAT'S-NEW CARD (#1618), ported from home-sun round 5, direction J
   * (design/v19/home-sun/round-5/j-whats-new.html, owner decision 42: "14a
   * looks fantastic"). Ratified as drawn: the desk card and the phone sheet,
   * member and administrator variants, so four frames, each against the
   * sheet's own `?scene=` and `?who=`.
   *
   * The fixture route answers no releases (as /api/settings/tour answers
   * "already taken"), so each frame states the notice it photographs: the
   * sheet's own draft copy and version (0.3.4), so the comparison is about
   * the card and not its words.
   *
   * KNOWN, FOR THE GATE'S FIRST RUN. The sheet draws the card over round 4's
   * sky (the desk's at 1.2x) behind a .45 scrim; the build keeps the planets
   * faintly readable through the glass on desk (the owner's build tweak), and
   * the sky behind is the real /home. Both move pixels outside the card and,
   * through the glass's blur, inside it. So, like the tour frames above,
   * these four are OWNED (owner, 2026-11-05, 59a on #1618, after looking at
   * the side-by-side): the card matched the sheet, and the baseline is the
   * built card over the real sky.
   *
   * Reduced motion on both sides: the sheet drops its fade, and home's sky
   * holds still. Settled once the dialog is up with its heading focused (the
   * sheet sets `__ready`; the app, home's own ready mark).
   */
  {
    name: "whats-new-desk-member",
    path: "/home",
    stage: "owned",
    pack: "afterdark",
    mockup: "/design/v19/home-sun/round-5/j-whats-new.html?scene=desk&who=member",
    viewport: { width: 1440, height: 900 },
    reducedMotion: "reduce",
    whatsNew: WHATS_NEW_MEMBER,
    mockupTrim: whatsNewSheetRoot,
    settle: whatsNewUp,
  },
  {
    name: "whats-new-desk-admin",
    path: "/home",
    stage: "owned",
    pack: "afterdark",
    mockup: "/design/v19/home-sun/round-5/j-whats-new.html?scene=desk&who=admin",
    viewport: { width: 1440, height: 900 },
    reducedMotion: "reduce",
    whatsNew: WHATS_NEW_ADMIN,
    mockupTrim: whatsNewSheetRoot,
    settle: whatsNewUp,
  },
  {
    name: "whats-new-phone-member",
    path: "/home",
    stage: "owned",
    pack: "afterdark",
    mockup: "/design/v19/home-sun/round-5/j-whats-new.html?scene=phone&who=member",
    viewport: { width: 390, height: 844 },
    reducedMotion: "reduce",
    whatsNew: WHATS_NEW_MEMBER,
    mockupTrim: whatsNewSheetRoot,
    settle: whatsNewUp,
  },
  {
    name: "whats-new-phone-admin",
    path: "/home",
    stage: "owned",
    pack: "afterdark",
    mockup: "/design/v19/home-sun/round-5/j-whats-new.html?scene=phone&who=admin",
    viewport: { width: 390, height: 844 },
    reducedMotion: "reduce",
    whatsNew: WHATS_NEW_ADMIN,
    mockupTrim: whatsNewSheetRoot,
    settle: whatsNewUp,
  },
];

/**
 * Point the mockup's Google Fonts request at the same self-hosted files the
 * app uses, so the comparison is about design rather than font delivery.
 */
const LOCAL_FONT_CSS = [500, 600]
  .map(
    (weight) =>
      `@font-face{font-family:'Space Grotesk';font-style:normal;` +
      `font-weight:${weight};font-display:block;` +
      `src:url(${MOCKUPS}/fonts/space-grotesk-latin-${weight}-normal.woff2) format('woff2')}`,
  )
  .concat([
    /*
     * Inter and JetBrains Mono, declared under the plain names the mockups ask
     * for. The app bundles them as variable faces (#418); the mockups never
     * fetched them at all and fell back to whatever the host had, which on a
     * bare Linux box is not a face anyone chose. Serving both sides the same
     * files is what keeps this a comparison of design.
     */
    `@font-face{font-family:'Inter';font-style:normal;font-weight:100 900;` +
      `font-display:block;src:url(${MOCKUPS}/inter/inter-latin-wght-normal.woff2) format('woff2')}`,
    `@font-face{font-family:'JetBrains Mono';font-style:normal;font-weight:100 800;` +
      `font-display:block;src:url(${MOCKUPS}/mono/jetbrains-mono-latin-wght-normal.woff2) format('woff2')}`,
  ])
  .join("\n");

/**
 * Blanks the given rectangles in an image, in place.
 * @param {PngImage} png
 * @param {{ x: number, y: number, width: number, height: number }[]} rects
 */
function maskRegions(png, rects) {
  for (const r of rects) {
    const x0 = Math.max(0, Math.floor(r.x));
    const y0 = Math.max(0, Math.floor(r.y));
    const x1 = Math.min(png.width, Math.ceil(r.x + r.width));
    const y1 = Math.min(png.height, Math.ceil(r.y + r.height));
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const i = (png.width * y + x) << 2;
        png.data[i] = png.data[i + 1] = png.data[i + 2] = 0;
        png.data[i + 3] = 255;
      }
    }
  }
}

/**
 * @param {import("@playwright/test").Page} page
 * @param {string} url
 * @param {(() => boolean) | undefined} settle
 * @param {string[]} [mockupOnly]
 * @param {{ width: number, height: number } | null} [viewport]
 * @param {boolean} [signedOut]
 * @param {{
 *   reducedMotion?: "reduce" | null,
 *   trim?: ((html: string) => string) | null,
 *   pack?: string,
 *   tourDue?: boolean,
 *   availability?: Record<string, unknown> | null,
 *   claimAccepted?: boolean,
 *   whatsNew?: Record<string, unknown> | null,
 *   region?: string | null,
 *   relay?: Record<string, unknown> | null,
 *   waiting?: number | null,
 * }} [options]
 */
async function capture(
  page, url, settle, mockupOnly = [], viewport = null, signedOut = false,
  { reducedMotion = null, trim = null, pack = "starchart", tourDue = false,
    availability = null, claimAccepted = false, whatsNew = null, region = null, relay = null, waiting = null } = {},
) {
  /*
   * WHICH SKY. Star chart unless a screen names another, because that is the
   * pack THE MOCKUPS ARE DRAWN IN — the porting comparison is app against
   * mockup, so both sides have to be the same sky or the diff is just the
   * theme. This used to ride on whatever pack the app shipped on, which tied
   * the gate to a product default: when the default moved to After Dark
   * (2026-09-03) six screens failed without a pixel of the front end having
   * changed. The packs genuinely do not share a sky, so that comparison was
   * never meaningful.
   *
   * Said through the app's own pre-paint mechanism — the `orbit-theme`
   * key app.html reads before the first frame — so the pack is in force in
   * the first painted pixel rather than swapped in after the screen has laid
   * itself out in a different one.
   */
  if (pack) {
    await page.addInitScript((/** @type {string} */ chosen) => {
      try { localStorage.setItem("orbit-theme", chosen); } catch { /* storage refused: the default pack stands */ }
    }, pack);
  }

  /*
   * WHETHER THE WALK IS DUE. The fixture route answers "already taken", so
   * the tour never opens over the other screens; the two that ARE the tour
   * say otherwise here, the way the goodbye says it is signed out.
   */
  if (tourDue) {
    await turnTourOn(page);
    await page.route("**/api/settings/tour", (/** @type {import("@playwright/test").Route} */ route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: '{"tour":{"tourSeenAt":null}}',
      }),
    );
  }

  /*
   * WHETHER THERE IS NEWS (#1618). The fixture route answers no releases, so
   * the card never opens over the other screens; the four that ARE the card
   * state the notice they photograph, as the tour's frames say it is due.
   */
  if (whatsNew) {
    await page.route("**/api/whats-new", (/** @type {import("@playwright/test").Route} */ route) =>
      route.request().method() === "GET"
        ? route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(whatsNew) })
        : route.fallback(),
    );
  }

  /*
   * WHAT THE RELAY SAYS (#1509). The fixture answers one relay (a checked
   * sender, "2d ago"); the ratified sheet's scenes each draw their own. A
   * screen that photographs a scene states the answer the sheet's scene
   * stands for, on the app's side only: the sheet draws its own data.
   */
  if (relay) {
    await page.route("**/api/settings/mail-relay", (/** @type {import("@playwright/test").Route} */ route) =>
      route.request().method() === "GET"
        ? route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ relay }) })
        : route.fallback(),
    );
  }

  /*
   * WHAT IS WAITING (#1509). The relay scenes draw "2 waiting for review"
   * and no "arrived, but could not be read" list. The fixture inbox holds a
   * different count and its own failed mail, so a screen that photographs
   * the scene states how many receipts wait, and the rest are dropped: the
   * ones that can be approved, padded with copies or cut to `waiting`.
   */
  if (waiting !== null) {
    await page.route("**/api/imap-inbox", async (/** @type {import("@playwright/test").Route} */ route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const response = await route.fetch();
      const body = await response.json();
      const ready = (body.receipts ?? []).filter((/** @type {{ canApprove?: boolean }} */ one) => one.canApprove);
      const receipts = Array.from({ length: waiting }, (_, i) => ({ ...ready[i % ready.length], id: `${ready[0].id}-${i}` }));
      return route.fulfill({ response, json: { ...body, receipts } });
    });
  }

  await page.route("https://fonts.googleapis.com/**", (/** @type {import("@playwright/test").Route} */ route) =>
    route.fulfill({ contentType: "text/css", body: LOCAL_FONT_CSS }),
  );

  /*
   * A screen may ask to be judged at rest (first the retired belt, #458): a
   * sky painted on requestAnimationFrame drifts for ever, and
   * `animations: "disabled"` governs CSS and Web Animations, not a canvas
   * painted by hand, so there is no moment to compare (the belt's bed
   * measured 0.57% apart three seconds on, six times the budget) unless the
   * design's own reduced-motion state — in which the drift holds still — is
   * the one asked for. Applied to BOTH captures of that screen and to no
   * other screen, so the rest of the family is still judged in the motion
   * the design has.
   */
  if (reducedMotion) await page.emulateMedia({ reducedMotion });

  /*
   * A mockup may carry data it names as furniture — rows drawn so a sheet
   * reads as a real screen, which the build is told not to reproduce. Cutting
   * them out of the source is the same act as masking a demos rail by name,
   * and stricter, because everything left has to match rather than being
   * blanked. Only ever applied to the mockup's own document.
   */
  if (trim) {
    await page.route(url, async (/** @type {import("@playwright/test").Route} */ route) => {
      const response = await route.fetch();
      await route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: trim(await response.text()),
      });
    });
  }

  /*
   * WHO IS KNOCKING. The fixture harness answers every session question with
   * "signed in", because every other screen in this list is a screen only a
   * signed-in reader ever sees. The goodbye is the one that is the other way
   * round: it is what /logout serves a reader whose session is gone, and it
   * hands a live session on to /home rather than telling it that it is signed
   * out. Saying so here is not a mock of the design — it is the design's only
   * reader, stated, so the gate photographs the screen instead of the redirect.
   */
  if (signedOut) {
    await page.route("**/api/auth/session", (/** @type {import("@playwright/test").Route} */ route) =>
      route.fulfill({ status: 401, contentType: "application/json", body: '{"error":"unauthenticated"}' }),
    );
  }

  /*
   * AND THE DOOR IS OPEN. The sign-in door asks two more questions on mount
   * (#788, #869): has boot finished, and is sign-in configured at all. The
   * fixture harness runs no identity provider and no boot sequence, so left
   * to itself it answers neither and every screen carrying the door
   * photographs its held-dawn state instead of the ratified button — 12%
   * adrift from mockup and baseline alike. The sheets these screens are
   * measured against draw a healthy, configured, fully-booted instance, so
   * the harness states that too, for every screen rather than only the
   * signed-out one: the door rides on `/login`, on first-run and on its
   * error state, none of which are `signedOut`.
   *
   * `phase: "running"` matters as much as `configured: true` here (#869): an
   * absent `phase` reads as unreadable, same as an absent `configured`
   * would, and `nextDoorState` fails that closed to FAILED rather than
   * guessing — which is also why leaving it out dimmed the dawn itself
   * (flight.css's `body[data-state="failed"] #dawn .dawnlayer` rule) on
   * every screen the door rides, not only the ones showing its text.
   * The three cannot-open states have their own coverage in
   * tests/unit/door-state.test.mjs and the e2e suite, not here.
   */
  await page.route("**/api/health", (/** @type {import("@playwright/test").Route} */ route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: '{"status":"ready"}' }),
  );
  /*
   * WHICH FACE THE OPEN DOOR WEARS (#914). The default body deliberately
   * carries no `claimed` and no `methods`, exactly as it did before M7 — and
   * `doorModeOf` reads that as the ratified door, which is what keeps the
   * login, first-run and logout baselines standing across this change rather
   * than needing a re-cut for a screen that did not move.
   *
   * A screen that IS one of the new cards says so instead, as a whole
   * availability body: the three fields above plus whatever claim and method
   * facts put the card it is photographing on the screen. Stated per screen
   * rather than reached by clicking, for the reason the login's own entry
   * gives — the selection stays in the gate, next to the budget.
   */
  await page.route("**/api/auth/availability", (/** @type {import("@playwright/test").Route} */ route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(
        availability ?? { configured: true, phase: "running", contactAddress: null },
      ),
    }),
  );

  /*
   * THE CLAIM THE CREATE CARD STANDS BEHIND. The create card is only ever
   * reached by presenting a valid code, and the gate's harness has no
   * unclaimed instance and no code to present. So the one screen that
   * photographs it says the claim was accepted; every other screen leaves
   * this route alone and the real one answers. Nothing is claimed and no
   * cookie is minted — the fulfilment is the whole of it.
   */
  if (claimAccepted) {
    await page.route("**/api/auth/bootstrap/claim", (/** @type {import("@playwright/test").Route} */ route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: '{"claimed":false,"methods":{"local":true,"oidc":true}}',
      }),
    );
  }

  /* Most of the family is drawn for a desk. The mobile dialect is drawn for a
     phone, and comparing it at 1600 wide would measure the wrong thing. */
  if (viewport) await page.setViewportSize(viewport);

  await page.goto(url, { waitUntil: "load" });
  await page.waitForFunction(settle ?? (() => document.body.classList.contains("lit")));
  await page.evaluate(() => document.fonts.ready);

  /*
   * #499: the grain overlay is now rasterised once, off the main thread's
   * paint path, instead of living as a permanent SVG filter — but the
   * rasterisation is necessarily async (an <img> decode), so a capture taken
   * before it lands would photograph a blank overlay and never read the 0 px
   * this gate demands. Grain.svelte marks itself `data-rasterised="pending"`
   * at build and flips to `"ready"` in the same tick it paints the
   * background, so waiting for that is waiting for the exact frame the app
   * would show a real visitor. The mockups' own inline grain SVG carries no
   * such attribute — it never left the live-filter path this fixes — so the
   * selector matches nothing there and the wait resolves immediately.
   *
   * #501: Dawn.svelte and Dusk.svelte's ".world" now rasterise their seven
   * feGaussianBlur glows the same way, and mark the SAME `data-rasterised`
   * attribute on their own host (the ".world" div) rather than invent a
   * second protocol — so the wait below only had to grow a second selector,
   * not a second wait. It is settled() (settled.js) with `optional`, because this
   * one function captures the mockups too, which have no layer to wait for.
   */
  await settled(page, { optional: true });

  /* Where the mockup carries scaffolding the product does not, find it by
     selector so the excluded area tracks the design rather than a magic box. */
  const rects = await page.evaluate((/** @type {string[]} */ selectors) =>
    selectors.flatMap((/** @type {string} */ sel) =>
      [...document.querySelectorAll(sel)].map((el) => {
        const r = el.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      }),
    ), mockupOnly);

  /*
   * Playwright's animation freezing covers CSS only. The atmosphere screens
   * also use SVG SMIL — the 404's infalling debris, the eclipse's corona — and
   * those keep running, so each capture would catch them at a different moment
   * and the gate would flake. Rewind every SVG timeline to zero and hold it.
   */
  await page.evaluate(() => {
    for (const svg of document.querySelectorAll("svg")) {
      if (typeof svg.pauseAnimations === "function") {
        svg.setCurrentTime(0);
        svg.pauseAnimations();
      }
    }
  });

  /*
   * animations: "disabled" fast-forwards transitions to their end state and
   * rewinds infinite CSS animations to their first frame. The sky never stops
   * moving, so without this the gate would compare two different moments.
   */
  /* A screen that is one card of a page (the relay's tab, #1509) is judged
     as that card alone, on both sides: the rest of the page is another
     screen's, and drawn differently by the sheet. */
  /* Cropped the standard way: the element's box snapped to whole device
     pixels (rounded origin and size), so both sides start at the top of
     their element and come out the same height. An element's own screenshot
     keeps the fractional row above and below it, so a card at y .92 and one
     at y .05 differ by a row. */
  let clip = null;
  if (region) {
    await page.locator(region).scrollIntoViewIfNeeded();
    const box = await page.evaluate((/** @type {string} */ sel) => {
      const r = /** @type {Element} */ (document.querySelector(sel)).getBoundingClientRect();
      return { x: r.x + window.scrollX, y: r.y + window.scrollY, width: r.width, height: r.height };
    }, region);
    clip = { x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height) };
  }
  const png = PNG.sync.read(await page.screenshot({ animations: "disabled", ...(clip ? { clip, fullPage: true } : {}) }));
  /* Masked on both sides — the app has no such element, so the same
     coordinates are blanked there too and the region cannot hide drift. */
  if (!region) maskRegions(png, rects);
  return { png, rects: region ? [] : rects };
}

/**
 * @param {PngImage} expected
 * @param {PngImage} actual
 * @param {string} name
 * @param {string} label
 * @param {string | null} [expectedFile] the on-disk PNG `expected` was read from, when it has one
 */
function compare(expected, actual, name, label, expectedFile = null) {
  expect(
    { width: actual.width, height: actual.height },
    `${label}: sizes must match`,
  ).toEqual({ width: expected.width, height: expected.height });

  const diff = new PNG({ width: expected.width, height: expected.height });
  const differing = pixelmatch(
    expected.data,
    actual.data,
    diff.data,
    expected.width,
    expected.height,
    { threshold: PIXEL_THRESHOLD },
  );
  const total = expected.width * expected.height;
  const ratio = differing / total;

  /*
   * The verdict is printed pass or fail — a gate whose output you only see
   * when it breaks is a gate nobody checks is working. The image artifacts,
   * though, exist to diagnose a failure, and each is a full-frame PNG encode
   * written synchronously, so on green they were sixteen screens of pure tax
   * (#448): written on failure only, and the baseline copied rather than
   * re-encoded, since the file already is the PNG being compared.
   */
  if (ratio > MAX_DIFF_RATIO) {
    mkdirSync(artifacts, { recursive: true });
    writeFileSync(`${artifacts}/${name}-${label}-actual.png`, PNG.sync.write(actual));
    if (expectedFile) {
      copyFileSync(expectedFile, `${artifacts}/${name}-${label}-expected.png`);
    } else {
      writeFileSync(`${artifacts}/${name}-${label}-expected.png`, PNG.sync.write(expected));
    }
    writeFileSync(`${artifacts}/${name}-${label}-diff.png`, PNG.sync.write(diff));
  }

  console.log(
    `${name} [${label}]: ${differing} of ${total} pixels differ ` +
      `(${(ratio * 100).toFixed(4)}%), budget ${(MAX_DIFF_RATIO * 100).toFixed(4)}%`,
  );
  return { ratio, differing };
}

/*
 * The app side of a porting screen is photographed by BOTH of its tests — the
 * porting comparison and the baseline one — and standing the page up again
 * (navigate, settle, rasterise, screenshot) is the expensive half of the gate
 * (#448). The worker is single and sequential (playwright.config.js), so the
 * first capture's raw pixels are kept and every later reader gets a fresh
 * copy — a copy, because callers mask their PNG in place and a mask must
 * never leak from one comparison into the next.
 */
const appShots = new Map();

/**
 * @param {import("@playwright/test").Page} page
 * @param {Screen} screen
 */
async function captureAppOnce(page, screen) {
  if (!appShots.has(screen.name)) {
    const { png } = await capture(
      page, APP + screen.path, screen.settle, [], screen.viewport ?? null, screen.signedOut,
      { reducedMotion: screen.reducedMotion, pack: screen.pack, tourDue: screen.tourDue,
        availability: screen.availability, claimAccepted: screen.claimAccepted, whatsNew: screen.whatsNew,
        region: screen.region, relay: screen.relay, waiting: screen.waiting });
    appShots.set(screen.name, { width: png.width, height: png.height, data: png.data });
  }
  const shot = appShots.get(screen.name);
  const png = new PNG({ width: shot.width, height: shot.height });
  shot.data.copy(png.data);
  return png;
}

// No fidelity check is quarantined now: administration was re-baselined with its
// rework (#2131). A check goes here, named "<screen> mockup" or "<screen> baseline",
// only with a line in tests/quarantine.txt (owner 95a, #2125).
const QUARANTINED = /** @type {Set<string>} */ (new Set());
/** @param {string} name @param {"mockup" | "baseline"} kind */
const quarantine = (name, kind) => (QUARANTINED.has(`${name} ${kind}`) ? { tag: "@quarantine" } : {});

for (const screen of SCREENS) {
  if (screen.stage === "porting") {
    test(`${screen.name} matches its mockup (porting)`, quarantine(screen.name, "mockup"), async ({ page }) => {
      const mockup = await capture(
        page, MOCKUPS + screen.mockup, screen.settle, screen.mockupOnly, screen.viewport,
        false, { reducedMotion: screen.reducedMotion, trim: screen.mockupTrim, region: screen.region });
      const actual = await captureAppOnce(page, screen);
      maskRegions(actual, mockup.rects);
      const { ratio, differing } = compare(mockup.png, actual, screen.name, "mockup");
      expect(
        ratio,
        `${differing} pixels differ from the mockup (${(ratio * 100).toFixed(4)}%). ` +
          `A screen being ported must match its design before it earns a baseline. ` +
          `Artifacts in test-results/fidelity/.`,
      ).toBeLessThanOrEqual(MAX_DIFF_RATIO);
    });
  }

  if (screen.baseline !== false) test(`${screen.name} matches its approved appearance`, quarantine(screen.name, "baseline"), async ({ page }) => {
    const actual = await captureAppOnce(page, screen);
    const baselinePath = `${baselines}/${screen.name}.png`;

    if (process.env.UPDATE_BASELINE === "1" || !existsSync(baselinePath)) {
      mkdirSync(baselines, { recursive: true });
      writeFileSync(baselinePath, PNG.sync.write(actual));
      console.log(`${screen.name}: baseline written to ${baselinePath}`);
      return;
    }

    const { ratio, differing } = compare(
      PNG.sync.read(readFileSync(baselinePath)), actual, screen.name, "baseline",
      baselinePath,
    );
    expect(
      ratio,
      `${differing} pixels differ (${(ratio * 100).toFixed(4)}%). ` +
        `If this change is intended and approved, re-run with UPDATE_BASELINE=1.`,
    ).toBeLessThanOrEqual(MAX_DIFF_RATIO);
  });
}
