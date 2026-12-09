/*
 * EVERY STATE A PHONE CAN REACH (#1120, review round step a).
 *
 * Shared by the phone measurement check (pocket-measure.spec.js) and the
 * review round's screenshot set (pocket-review-shots.spec.js), so the two
 * always walk the same states. Not a spec: nothing here runs on its own.
 *
 * Each state says how a reader gets there from a fresh page load: the route,
 * then the taps and typing. `settle()` is called after `reach`, so
 * `reach` only has to wait for its own state to exist.
 */

import { finiteMotionSettled } from "./finite-motion.js";
import { MAIL_SETUP_MAILBOX, MAIL_SETUP_NO_MAILBOX, MAIL_SETUP_SCENES } from "./mail-setup-scenes.js";

/* Same app the fidelity gate photographs (playwright.config.js webServer). */
export const APP = process.env.FIDELITY_APP ?? "http://127.0.0.1:4173";

export const PHONES = [
  { name: "390", viewport: { width: 390, height: 844 } },
  { name: "360", viewport: { width: 360, height: 780 } },
];

/** @typedef {import("@playwright/test").Page} Page */
/** @typedef {import("@playwright/test").Locator} Locator */

/**
 * Waits for the page to stop moving: the network quiet, the fonts in, and
 * every finite animation and transition finished -- the cards' rise, a
 * sheet's climb, an arm's crossfade. Infinite ones (a breathing dot, the
 * sky's drift) never finish and are not waited for. Measuring mid-fade once
 * failed text that was only ever transparent for a frame, so this waits; it
 * never excludes.
 * @param {Page} page
 */
export async function settle(page) {
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.evaluate(() => document.fonts.ready);
  for (let round = 0; round < 6; round++) {
    await framesPainted(page, 2);
    if (!(await finiteMotionSettled(page))) break;
  }
}

/**
 * Resolves once `n` frames have painted: the page's own beat, never a span of
 * time (#1964), so a slow host only makes the wait longer.
 * @param {Page} page
 * @param {number} n
 */
function framesPainted(page, n) {
  return page.evaluate((left) => new Promise((done) => {
    const next = () => (left-- > 0 ? requestAnimationFrame(next) : done(undefined));
    next();
  }), n);
}

/**
 * Opens a row in place (review round §1.1): a tap on its face, then the
 * panel's unfold. The household and administration specs open rows the
 * same way.
 * @param {Page} page
 * @param {Locator} row
 */
export async function openRow(page, row) {
  /* #1376: home sets `html{scroll-behavior:smooth}`, so a plain scrollIntoView
     glides. Playwright's tap works out its point once the row has held still
     for two frames, and a starved frame loop can show the glide standing still
     for that long and then jump: the touch lands below the face, on the row's
     own box, where nothing opens it. Jump instead, so the row is where it will
     stay before the tap looks. */
  await row.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
  const face = row.locator("[data-row-face]").first();
  await face.tap();
  /* #1376: a panel that never showed used to run to the 60 s test timeout
     saying nothing. It fails at 10 s now with what the page held, never
     retrying the tap: a lost tap may be the app's fault, and a retry would
     hide it. */
  try {
    await row.locator("[data-row-panel]:not([hidden])").first().waitFor({ timeout: 10_000 });
  } catch (error) {
    const state = await face.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      const owner = el.closest("[data-row-key]");
      return {
        row: owner?.getAttribute("data-row-key") ?? null,
        expanded: el.getAttribute("aria-expanded"),
        open: owner?.hasAttribute("data-open") ?? null,
        box: [r.x, r.y, r.width, r.height].map(Math.round),
        hit: hit ? `${hit.tagName.toLowerCase()}.${[...hit.classList].join(".")} in ${hit.closest("[data-row-key]")?.getAttribute("data-row-key") ?? "no row"}` : null,
        scrollY,
      };
    }).catch(() => "the row left the page");
    throw new Error(`openRow (#1376): the tap opened no panel within 10 s; ${JSON.stringify(state)}`, { cause: error });
  }
  await settle(page);
}

/**
 * A touch drag straight up or down from the middle of `el` (a sheet's grab
 * handle, to grow a list sheet).
 * @param {Page} page
 * @param {Locator} el
 * @param {number} dy
 */
async function drag(page, el, dy) {
  const box = /** @type {{ x: number, y: number, width: number, height: number }} */ (await el.boundingBox());
  const from = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [from] });
  for (let i = 1; i <= 8; i++) {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: from.x, y: from.y + (dy * i) / 8 }] });
    await framesPainted(page, 1); // a move a frame
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await cdp.detach();
}

/**
 * The relay's read, as the fixture answers it, with `changes` laid over it
 * (#1509: the fixture's `?relay=paused|never` scenes were the old page's own).
 * Call it before the page loads.
 * @param {Page} page
 * @param {Record<string, unknown>} changes
 */
async function relayAnswers(page, changes) {
  await page.route("**/api/settings/mail-relay", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const answered = await route.fetch();
    const body = await answered.json();
    await route.fulfill({ response: answered, json: { relay: { ...body.relay, ...changes } } });
  });
}

/** @param {Page} page @param {string} path */
async function go(page, path) {
  await page.goto(`${APP}${path}`, { waitUntil: "load" });
  /* Home's markup arrives before its listeners: a tap in that gap is lost
     (CI pipeline 2298, "/home · row-open" at 360x640). Wait for the moment
     home says it can answer (#1064), as the e2e specs do. */
  if (path.startsWith("/home")) await page.locator("body[data-home-ready]").waitFor({ state: "attached" });
  await settle(page);
}

/** The sheet that is up. @param {Page} page */
const sheet = (page) => page.locator(".p-sheet-layer.open .p-sheet-panel");

/** @param {Page} page */
async function sheetUp(page) {
  await sheet(page).waitFor();
}

/** @param {Page} page @param {string} scope @param {string} text */
const row = (page, scope, text) => page.locator(`${scope} [data-row]`, { hasText: text }).first();

/** Opens the hatch (the account menu) from the orb. @param {Page} page */
async function hatch(page) {
  await page.locator(".porb:visible").first().click();
  await sheetUp(page);
}

/**
 * @typedef {{
 *   route: string,
 *   state: string,
 *   reach: (page: Page) => Promise<void>,
 *   defect?: Record<string, string>,
 * }} PhoneState
 * `route` is the address the state lives on and the folder its screenshots
 * go in; `state` names it. `defect`, keyed by phone width ("390", "360") or
 * "*" for both, marks a known defect the review round's step c fixes: the
 * measurement check expects that state to fail at that width.
 */

/* ── the signed-in screens ──────────────────────────────────────────────── */

const HH = "/household/hh-harlow-1";
const SEASIDE = "/household/hh-seaside-4551";

/** @param {Page} page */
async function household(page, path = HH) {
  await go(page, path);
  await page.waitForSelector(".hh-pocket [data-row]");
}

/* A configured mailbox, so the mail card draws everything it can: the
   fixture server answers "no mailbox". */
const MAILBOX = {
  configured: true, enabled: true, host: "imap.harlow-home.example", port: 993, accountUser: "orbit@harlow-home.example",
  mailbox: "INBOX", tlsServerName: "", providerProfile: "mailcow", authMethod: "password",
  trustedRecipientHeader: "Delivered-To",
  pollSeconds: 60, verificationState: "verified", verifiedAt: "2026-08-12T09:00:00.000Z",
  aliasPattern: "<name>-<code>@in.harlow-home.orbit", credentialSetAt: "2026-08-01T09:00:00.000Z", credentialSetBy: "Ned Harlow",
  hasPassword: true, hasAliasKey: true, version: 3,
  health: { status: "ok", smtp: "ok", imap: "ok", checkedAt: "2026-08-13T11:59:00.000Z", credentialLocked: false },
};

/**
 * Administration with a system on the clock, two jobs and every alert, as
 * the mounted page's tests stand it up (tests/unit/pocket-administration.test.mjs,
 * its mountAdmin); with `mailbox`, a configured mailbox as well; with
 * `mail`, one of the Mail card's scenes (#1629, MAIL_SETUP_SCENES).
 * @param {Page} page
 * @param {{ mailbox?: boolean, mail?: keyof typeof MAIL_SETUP_SCENES }} [options]
 */
async function administration(page, options) {
  await stageAdministration(page, options);
  await go(page, "/administration");
  await page.waitForSelector(".ad-pocket [data-ad=people] .p-row");
}

/**
 * The answers administration's states stand it up with, before the address is
 * loaded: dialect-neutral, so the desk's state (RIG_STATES) and the phone's
 * draw the same system.
 * @param {Page} page
 * @param {{ mailbox?: boolean, recoverable?: 1 | 2, mail?: keyof typeof MAIL_SETUP_SCENES }} [options] `recoverable`: how many households
 *   are on the recovery clock (Aunt May's Cottage; with 2, Uncle Bob's Allotment as well);
 *   `mail`: the Mail card's scene, its mailbox, sending and the snapshot's `mailSending` (#1629)
 */
export async function stageAdministration(page, { mailbox = false, recoverable = 1, mail } = {}) {
  const scene = mail ? MAIL_SETUP_SCENES[mail] : null;
  if (mailbox && !scene) await page.route(`${APP}/api/admin/mailbox`, (route) => route.fulfill({ json: { mailbox: MAILBOX } }));
  if (scene) {
    const answer = scene.mailbox ? MAIL_SETUP_MAILBOX : MAIL_SETUP_NO_MAILBOX;
    await page.route(`${APP}/api/admin/mailbox`, (route) => route.fulfill({ json: { mailbox: answer } }));
    await page.route(`${APP}/api/admin/sending`, (route) =>
      route.request().method() === "GET" ? route.fulfill({ json: { sending: scene.sending } }) : route.continue());
  }
  const NOW = Date.parse("2026-08-13T12:00:00.000Z");
  const at = (/** @type {number} */ minutes) => new Date(NOW - minutes * 60000).toISOString();
  const ahead = (/** @type {number} */ days) => new Date(NOW + days * 86400000).toISOString();
  const jobs = [
    { id: "f1", kind: "scan", status: "failed", attempts: 5, lastErrorCode: "scanner_unavailable", nextAttemptAt: null, createdAt: at(40), updatedAt: at(6) },
    { id: "d1", kind: "encrypt", status: "completed", attempts: 1, lastErrorCode: null, nextAttemptAt: null, createdAt: at(90), updatedAt: at(88) },
  ];
  await page.route(`${APP}/api/admin/operations`, (route) =>
    route.fulfill({ json: { operations: { documentJobs: jobs, documentJobCounts: {}, ...(scene ? { mailSending: scene.mailSending } : {}) } } }));
  await page.route(`${APP}/api/workspace`, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.workspace.recoverableHouseholds = [
      { id: "hh-gone-1", name: "Aunt May’s Cottage", deleteAfter: ahead(13) },
      ...(recoverable > 1 ? [{ id: "hh-gone-2", name: "Uncle Bob’s Allotment", deleteAfter: ahead(6) }] : []),
    ];
    await route.fulfill({ response, json: body });
  });
  await page.route(`${APP}/api/admin/recovery-bundle`, (route) =>
    route.fulfill({ json: { recoveryBundle: { exported: false, exportedAt: null, rotationCompletedAt: null } } }));
}

/** @param {Page} page @param {string} text */
const adButton = (page, text) => page.locator(".ad-pocket button:visible", { hasText: text }).first();

/** @type {PhoneState[]} */
export const SIGNED_IN = [
  /* /kit: the kit's own demonstration page */
  { route: "/kit", state: "rest", reach: (page) => go(page, "/kit") },
  { route: "/kit", state: "hatch", reach: async (page) => { await go(page, "/kit"); await hatch(page); } },
  { route: "/kit", state: "pill-armed", reach: async (page) => {
    await go(page, "/kit");
    await page.getByRole("button", { name: "Remove the boiler service" }).click();
  } },
  { route: "/kit", state: "row-open", reach: async (page) => {
    await go(page, "/kit");
    await openRow(page, row(page, "[data-kit=members]", "Rob Harlow"));
  } },
  { route: "/kit", state: "sheet-callout", reach: async (page) => {
    await go(page, "/kit");
    await page.getByRole("button", { name: "callout", exact: true }).click();
    await sheetUp(page);
  } },
  { route: "/kit", state: "sheet-list", reach: async (page) => {
    await go(page, "/kit");
    await page.getByRole("button", { name: "list", exact: true }).click();
    await sheetUp(page);
  } },
  { route: "/kit", state: "sheet-list-grown", reach: async (page) => {
    await go(page, "/kit");
    await page.getByRole("button", { name: "list", exact: true }).click();
    await sheetUp(page);
    await settle(page);
    await drag(page, sheet(page).locator(".grab"), -120);
    await page.locator(".p-sheet-layer.open.grown").waitFor();
  } },
  { route: "/kit", state: "sheet-full", reach: async (page) => {
    await go(page, "/kit");
    await page.getByRole("button", { name: "full", exact: true }).click();
    await sheetUp(page);
  } },
  { route: "/kit", state: "wake", reach: async (page) => {
    await go(page, "/kit");
    await page.getByRole("button", { name: "wake", exact: true }).click();
    await page.locator(".p-wake").first().waitFor();
  } },

  /* /home: the dial, the manifest's drawers, and every sheet home raises:
     the search and the hatch. A planet opens its row (owner's answer 6a). */
  { route: "/home", state: "rest", reach: (page) => go(page, "/home") },
  { route: "/home", state: "hatch", reach: async (page) => { await go(page, "/home"); await hatch(page); } },
  { route: "/home", state: "search", reach: async (page) => {
    await go(page, "/home");
    await page.locator(".msearch").click();
    await sheetUp(page);
  } },
  { route: "/home", state: "search-results", reach: async (page) => {
    await go(page, "/home");
    await page.locator(".msearch").click();
    await sheetUp(page);
    await sheet(page).locator(".pk-field").fill("service");
  } },
  { route: "/home", state: "search-nothing", reach: async (page) => {
    await go(page, "/home");
    await page.locator(".msearch").click();
    await sheetUp(page);
    await sheet(page).locator(".pk-field").fill("xyzxyz");
  } },
  { route: "/home", state: "dial-lit", reach: async (page) => {
    await go(page, "/home");
    await page.locator(".mdial .pk-body[aria-label='Gutter clearing']").click();
    await row(page, ".pk-below", "Gutter clearing").locator("[data-row-panel]:not([hidden])").waitFor();
    await settle(page);
  } },
  { route: "/home", state: "row-open", reach: async (page) => {
    await go(page, "/home");
    const mot = row(page, ".pk-below", "Car MOT");
    await openRow(page, mot);
    await mot.locator(".paper").first().waitFor();
  } },
  { route: "/home", state: "suggestion-row-open", reach: async (page) => {
    await go(page, "/home");
    await openRow(page, row(page, ".pk-signals", "Home insurance"));
  } },
  { route: "/home", state: "suggestion-row-armed", reach: async (page) => {
    await go(page, "/home");
    const catch_ = row(page, ".pk-signals", "Home insurance");
    await openRow(page, catch_);
    await catch_.getByRole("button", { name: /^Add .* to your orbit$/ }).click();
  } },
  /* #1319 stage 3b: `review & amend →` puts the suggestion row's own lines
     into editing (the review sheet that rose here is gone from home), and
     a chooser stands as the bottom sheet, as a filed item's does. */
  { route: "/home", state: "suggestion-amending", reach: async (page) => {
    await go(page, "/home");
    const catch_ = row(page, ".pk-signals", "Home insurance");
    await openRow(page, catch_);
    await catch_.getByRole("button", { name: "review & amend →" }).click();
    await catch_.locator('[data-ed="title"]').waitFor();
  } },
  { route: "/home", state: "suggestion-amending-section", reach: async (page) => {
    await go(page, "/home");
    const catch_ = row(page, ".pk-signals", "Home insurance");
    await openRow(page, catch_);
    await catch_.getByRole("button", { name: "review & amend →" }).click();
    await catch_.getByRole("button", { name: /^section: / }).click();
    await page.locator("[data-chooser-card]").waitFor();
  } },
  { route: "/home", state: "manifest-bottom", reach: async (page) => {
    await go(page, "/home");
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  } },

  /* #1083: the pocket cut of the one-take film, three states — a household
     whose tour is still due (the fixture's own tour endpoint says
     `tourSeenAt: null`), driven headless through the design's own review
     hooks (film.js's `window.__chapters`/`__jump`/`__hold`/`__pause`). */
  { route: "/home", state: "film-rest", reach: async (page) => {
    await page.route("**/api/settings/tour", (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: '{"tour":{"tourSeenAt":null}}' }));
    await go(page, "/home");
    await page.waitForFunction(() => Array.isArray(/** @type {any} */ (window).__chapters));
    await page.evaluate(() => /** @type {any} */ (window).__pause());
    await settle(page);
  } },
  { route: "/home", state: "film-hatch", reach: async (page) => {
    await page.route("**/api/settings/tour", (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: '{"tour":{"tourSeenAt":null}}' }));
    await go(page, "/home");
    await page.waitForFunction(() => Array.isArray(/** @type {any} */ (window).__chapters));
    await page.evaluate(() => {
      /** @type {any} */ (window).__hold = "sky-settings";
      /** @type {any} */ (window).__jump(10); /* chapter 11, "Your sky" */
    });
    await page.waitForFunction(() => /** @type {any} */ (window).__held === "sky-settings");
    await settle(page);
  } },
  { route: "/home", state: "film-create", reach: async (page) => {
    await page.route("**/api/settings/tour", (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: '{"tour":{"tourSeenAt":null}}' }));
    await go(page, "/home");
    await page.waitForFunction(() => Array.isArray(/** @type {any} */ (window).__chapters));
    await page.evaluate(() => {
      /** @type {any} */ (window).__hold = "add-drawer";
      /** @type {any} */ (window).__jump(1); /* chapter 2, "Add" */
    });
    await page.waitForFunction(() => /** @type {any} */ (window).__held === "add-drawer");
    await settle(page);
  } },

  /* #1319 stage 3b (owner-decisions §34): the belt and its sheets retired,
     with `/item/<id>`; the drawer opens from `/home?item=<id>`. What a phone did on the
     belt it does in the MOT's row on home: the foot row's snooze (the
     calendar as the bottom sheet), complete and the pencil (the rows in
     their completing and editing modes, a chooser as the bottom sheet), an
     armed retire, and a paper's preview sheet. The belt's hatch and find
     are home's own (`hatch`, `search`, `search-results` above). An item the
     manifest does not list opens as one more row on its address. */
  { route: "/home", state: "row-snooze", reach: async (page) => {
    await go(page, "/home");
    const mot = row(page, ".pk-below", "Car MOT");
    await openRow(page, mot);
    await mot.getByRole("button", { name: "Snooze Car MOT" }).click();
    await page.locator("[data-chooser-card]").waitFor();
  } },
  { route: "/home", state: "row-complete", reach: async (page) => {
    await go(page, "/home");
    const mot = row(page, ".pk-below", "Car MOT");
    await openRow(page, mot);
    await mot.getByRole("button", { name: "Complete Car MOT" }).click();
    await mot.getByRole("group", { name: "Completing Car MOT" }).waitFor();
  } },
  { route: "/home", state: "row-edit", reach: async (page) => {
    await go(page, "/home");
    const mot = row(page, ".pk-below", "Car MOT");
    await openRow(page, mot);
    await mot.getByRole("button", { name: "Edit this item" }).click();
    await mot.getByRole("group", { name: "Editing Car MOT" }).waitFor();
  } },
  { route: "/home", state: "row-edit-section", reach: async (page) => {
    await go(page, "/home");
    const mot = row(page, ".pk-below", "Car MOT");
    await openRow(page, mot);
    await mot.getByRole("button", { name: "Edit this item" }).click();
    await mot.getByRole("button", { name: /^section: / }).click();
    await page.locator("[data-chooser-card]").waitFor();
  } },
  { route: "/home", state: "row-retire-armed", reach: async (page) => {
    await go(page, "/home");
    const mot = row(page, ".pk-below", "Car MOT");
    await openRow(page, mot);
    await mot.getByRole("button", { name: "Retire Car MOT" }).click();
    await mot.getByRole("button", { name: /tap again to confirm$/ }).waitFor();
  } },
  { route: "/home", state: "document-preview", reach: async (page) => {
    await go(page, "/home");
    const mot = row(page, ".pk-below", "Car MOT");
    await openRow(page, mot);
    await mot.locator("[data-doc-row]").first().click();
    await page.locator("[data-preview-card]").waitFor();
  } },
  { route: "/home", state: "row-unlisted", reach: async (page) => {
    await go(page, "/home?item=i-chimney");
    await row(page, ".pk-below", "Chimney sweep").locator("[data-row-panel]:not([hidden])").waitFor();
  } },

  /* /create: the form, its expanded reminders, a refusal, and leaving it */
  { route: "/create", state: "rest", reach: async (page) => {
    await go(page, "/create");
    await page.locator("#pocket-entry").waitFor();
  } },
  { route: "/create", state: "reminders-sheet", reach: async (page) => {
    await go(page, "/create");
    await page.locator(".pc-remind").click();
    // #1892 made the reminders picker a ChooserCard, not a sheet (#1894).
    await page.locator("[data-chooser-card]").waitFor();
  } },
  { route: "/create", state: "filled", reach: async (page) => {
    await go(page, "/create");
    await page.getByRole("textbox", { name: "name", exact: true }).fill("Home insurance renewal with a long provider name");
    await page.locator(".pc-sec", { hasText: "Home" }).first().click();
  } },
  { route: "/create", state: "cost-refused", reach: async (page) => {
    await go(page, "/create");
    await page.getByRole("textbox", { name: "name", exact: true }).fill("Boiler service");
    await page.locator(".pc-sec", { hasText: "Home" }).first().click();
    await page.getByRole("textbox", { name: "cost", exact: true }).fill("lots");
    await page.locator(".pk-refusal", { hasText: "dot for pence" }).waitFor();
  } },
  { route: "/create", state: "leave-sheet", reach: async (page) => {
    await go(page, "/create");
    await page.getByRole("textbox", { name: "name", exact: true }).fill("Boiler service");
    await page.locator(".pk-never").click();
    await sheetUp(page);
  } },

  /* /inbox: the review lane, its arms and the review sheet, the failed lane */
  { route: "/inbox", state: "rest", reach: (page) => go(page, "/inbox") },
  { route: "/inbox", state: "add-armed", reach: async (page) => {
    await go(page, "/inbox");
    await page.locator(".rv-yes").first().click();
  } },
  { route: "/inbox", state: "dismiss-armed", reach: async (page) => {
    await go(page, "/inbox");
    await page.locator(".rv-no").first().click();
  } },
  { route: "/inbox", state: "review-sheet", reach: async (page) => {
    await go(page, "/inbox");
    await page.locator(".rv-amend").first().click();
    await sheetUp(page);
  } },
  { route: "/inbox", state: "failed-open", reach: async (page) => {
    await go(page, "/inbox");
    await openRow(page, row(page, "[aria-labelledby=pki-failed-h]", "A message"));
  } },

  /* /household: the owner's system and a member's */
  { route: HH, state: "rest", reach: (page) => household(page) },
  { route: HH, state: "member-open", reach: async (page) => {
    await household(page);
    await openRow(page, row(page, ".hh-members", "Emma Harlow"));
  } },
  { route: HH, state: "member-remove-armed", reach: async (page) => {
    await household(page);
    const emma = row(page, ".hh-members", "Emma Harlow");
    await openRow(page, emma);
    await emma.getByRole("button", { name: "Remove Emma Harlow" }).click();
  } },
  { route: HH, state: "leave-armed", reach: async (page) => {
    await household(page);
    const gran = row(page, ".hh-members", "Gran");
    await openRow(page, gran);
    await gran.locator("[data-row-acts] button").last().click();
  } },
  { route: HH, state: "invitation-open", reach: async (page) => {
    await household(page);
    await openRow(page, row(page, ".hh-members", "daniel.harlow@example.com"));
  } },
  { route: HH, state: "knocking", reach: async (page) => {
    await page.route("**/api/join-requests*", (route) => route.fulfill({ json: { requests: [
      { id: "jr-1", householdId: "hh-harlow-1", userId: "u-ben", displayName: "Ben Harlow", createdAt: "2026-08-11T09:00:00Z" },
    ] } }));
    await page.route("**/api/households/hh-harlow-1/join-requests*", (route) => route.fulfill({ json: { requests: [
      { id: "jr-1", householdId: "hh-harlow-1", userId: "u-ben", displayName: "Ben Harlow", createdAt: "2026-08-11T09:00:00Z" },
    ] } }));
    await household(page);
    await page.locator(".hh-members", { hasText: "Ben Harlow" }).waitFor({ timeout: 5000 });
  } },
  { route: HH, state: "invite-sheet", reach: async (page) => {
    await household(page);
    await page.locator(".hh-pocket button", { hasText: "invite someone" }).click();
    await sheetUp(page);
  } },
  { route: HH, state: "add-account-sheet", reach: async (page) => {
    await household(page);
    await page.locator(".hh-pocket button", { hasText: "add an existing account" }).click();
    await sheetUp(page);
  } },
  { route: HH, state: "add-account-nobody", reach: async (page) => {
    await household(page);
    await page.locator(".hh-pocket button", { hasText: "add an existing account" }).click();
    await sheetUp(page);
    await sheet(page).locator(".hh-filter").fill("xyz");
  } },
  { route: HH, state: "handover-sheet", reach: async (page) => {
    await household(page);
    const emma = row(page, ".hh-members", "Emma Harlow");
    await openRow(page, emma);
    await emma.getByRole("button", { name: /Hand .* over to Emma/ }).click();
    await sheetUp(page);
  } },
  { route: HH, state: "handover-armed", reach: async (page) => {
    await household(page);
    const emma = row(page, ".hh-members", "Emma Harlow");
    await openRow(page, emma);
    await emma.getByRole("button", { name: /Hand .* over to Emma/ }).click();
    await sheetUp(page);
    await settle(page);
    await sheet(page).locator(".arm").click();
  } },
  { route: HH, state: "time-zone-sheet", reach: async (page) => {
    await household(page);
    await row(page, "[data-hh=system]", "time zone").locator("[data-row-face]").click();
    await sheetUp(page);
  } },
  { route: HH, state: "currency-sheet", reach: async (page) => {
    await household(page);
    await row(page, "[data-hh=system]", "currency").locator("[data-row-face]").click();
    await sheetUp(page);
  } },
  { route: HH, state: "save-bar", reach: async (page) => {
    await household(page);
    await page.locator(".hh-switch").first().click();
    await page.locator("[data-hh=savebar].up").waitFor();
  } },
  { route: HH, state: "save-bar-refusal", reach: async (page) => {
    await household(page);
    await page.locator("#hh-name").fill("");
    await page.locator("[data-hh=savebar].up").waitFor();
  } },
  { route: HH, state: "section-open", reach: async (page) => {
    await household(page);
    await openRow(page, row(page, ".hh-sections", "Vehicles"));
  } },
  { route: HH, state: "add-section-sheet", reach: async (page) => {
    await household(page);
    await page.locator(".hh-pocket button", { hasText: "add a section" }).click();
    await sheetUp(page);
  } },
  { route: HH, state: "edit-section-sheet", reach: async (page) => {
    await household(page);
    const vehicles = row(page, ".hh-sections", "Vehicles");
    await openRow(page, vehicles);
    await vehicles.locator("[data-row-acts] button").first().click();
    await sheetUp(page);
  } },
  { route: HH, state: "archive-export", reach: async (page) => {
    await household(page);
    await page.locator(".hh-pocket button", { hasText: "export this system" }).click();
    await page.locator("#hh-pass-out").waitFor();
    await page.locator("#hh-pass-out").fill("a fixture passphrase");
    await page.locator("#hh-pass-again").fill("a different one");
  } },
  { route: HH, state: "archive-bring-in", reach: async (page) => {
    await household(page);
    await page.locator("#hh-tab-in").click();
    await page.locator("#hh-panel-in").waitFor();
  } },
  { route: HH, state: "delete-sheet", reach: async (page) => {
    await household(page);
    await page.locator(".hh-pocket button", { hasText: "delete this system" }).click();
    await sheetUp(page);
  } },
  { route: HH, state: "delete-armed", reach: async (page) => {
    await household(page);
    await page.locator(".hh-pocket button", { hasText: "delete this system" }).click();
    await sheetUp(page);
    await settle(page);
    await page.locator("#hh-delname").fill("Harlow Home");
    await sheet(page).locator(".arm").click();
  } },
  { route: SEASIDE, state: "rest", reach: (page) => household(page, SEASIDE) },
  { route: SEASIDE, state: "leave-armed", reach: async (page) => {
    await household(page, SEASIDE);
    const me = row(page, ".hh-members", "Ned Harlow");
    await openRow(page, me);
    await me.locator("[data-row-acts] button").last().click();
  } },

  /* /settings: every card, its sheets and its swipes */
  { route: "/settings", state: "rest", reach: (page) => go(page, "/settings") },
  { route: "/settings", state: "hatch", reach: async (page) => { await go(page, "/settings"); await hatch(page); } },
  { route: "/settings", state: "password-open", reach: async (page) => {
    await go(page, "/settings");
    await openRow(page, row(page, ".st-pocket", "password"));
  } },
  { route: "/settings", state: "change-password-sheet", reach: async (page) => {
    await go(page, "/settings");
    const password = row(page, ".st-pocket", "password");
    await openRow(page, password);
    await password.locator("[data-row-acts] button", { hasText: "change" }).click();
    await sheetUp(page);
  } },
  { route: "/settings", state: "remove-password-sheet", reach: async (page) => {
    await go(page, "/settings");
    const password = row(page, ".st-pocket", "password");
    await openRow(page, password);
    await password.getByRole("button", { name: "Remove your password" }).click();
    await password.getByRole("button", { name: "Remove your password" }).click();
    await sheetUp(page);
  } },
  { route: "/settings", state: "provider-open", reach: async (page) => {
    await go(page, "/settings");
    await openRow(page, row(page, ".st-pocket", "id.harlow-home.example"));
  } },
  { route: "/settings", state: "unlink-sheet", reach: async (page) => {
    await go(page, "/settings");
    const provider = row(page, ".st-pocket", "id.harlow-home.example");
    await openRow(page, provider);
    await provider.locator("[data-row-acts] .arm").click();
    await provider.locator("[data-row-acts] .arm").click();
    await sheetUp(page);
  } },
  { route: "/settings", state: "sent-tab", reach: async (page) => {
    await go(page, "/settings");
    await page.locator("#st-tab-sent").click();
    await page.locator("#st-panel-sent:not([hidden])").waitFor();
  } },
  { route: "/settings", state: "session-open", reach: async (page) => {
    await go(page, "/settings");
    await openRow(page, row(page, ".st-pocket", "Safari"));
  } },
  { route: "/settings", state: "sign-out-everywhere-armed", reach: async (page) => {
    await go(page, "/settings");
    const everywhere = page.locator(".st-pocket button", { hasText: "sign out of every device" });
    await everywhere.scrollIntoViewIfNeeded();
    await everywhere.click();
  } },
  { route: "/settings", state: "packs-scrolled", reach: async (page) => {
    await go(page, "/settings");
    await page.locator(".st-pack").last().scrollIntoViewIfNeeded();
  } },
  /* #1509: the relay is the Mail card's `your relay` tab, reached by #mail. */
  { route: "/settings", state: "mail", reach: (page) => go(page, "/settings#mail") },
  { route: "/settings", state: "mail-rotate-armed", reach: async (page) => {
    await go(page, "/settings#mail");
    await page.getByRole("button", { name: "Rotate your relay address" }).click();
  } },
  { route: "/settings", state: "mail-paused", reach: async (page) => {
    await relayAnswers(page, { ingest: "paused" });
    await go(page, "/settings#mail");
  } },
  { route: "/settings", state: "mail-never-received", reach: async (page) => {
    await relayAnswers(page, { lastReceived: null, lastReceivedLabel: undefined });
    await go(page, "/settings#mail");
  } },

  /* /administration: every card, its sheets and its swipes */
  { route: "/administration", state: "rest", reach: administration },
  { route: "/administration", state: "hatch", reach: async (page) => { await administration(page); await hatch(page); } },
  { route: "/administration", state: "person-open", reach: async (page) => {
    await administration(page);
    await openRow(page, row(page, "[data-ad=people]", "Emma Harlow"));
  } },
  { route: "/administration", state: "invite-sheet", reach: async (page) => {
    await administration(page);
    await adButton(page, "invite someone").click();
    await sheetUp(page);
  } },
  { route: "/administration", state: "setup-link-sheet", reach: async (page) => {
    await administration(page);
    const emma = row(page, "[data-ad=people]", "Emma Harlow");
    await openRow(page, emma);
    await emma.getByRole("button", { name: /setup link/ }).click();
    await sheetUp(page);
  } },
  { route: "/administration", state: "place-sheet", reach: async (page) => {
    await administration(page);
    const emma = row(page, "[data-ad=people]", "Emma Harlow");
    await openRow(page, emma);
    await emma.getByRole("button", { name: /^Place/ }).click();
    await sheetUp(page);
  } },
  { route: "/administration", state: "new-system-sheet", reach: async (page) => {
    await administration(page);
    await adButton(page, "new system").click();
    await sheetUp(page);
  } },
  { route: "/administration", state: "clock-open", reach: async (page) => {
    await administration(page);
    await openRow(page, row(page, "[data-ad=systems]", "Aunt May"));
  } },
  { route: "/administration", state: "delete-system-sheet", reach: async (page) => {
    await administration(page);
    const gone = row(page, "[data-ad=systems]", "Aunt May");
    await openRow(page, gone);
    await gone.locator("[data-row-acts] .arm").click();
    await gone.locator("[data-row-acts] .arm").click();
    await sheetUp(page);
  } },
  { route: "/administration", state: "contact-sheet", reach: async (page) => {
    await administration(page);
    await row(page, "[data-ad=contact]", "").locator("[data-row-face]").click();
    await sheetUp(page);
  } },
  { route: "/administration", state: "mailbox-configured", reach: async (page) => {
    await administration(page, { mailbox: true });
    await page.locator("[data-ad=mail]").scrollIntoViewIfNeeded();
  } },
  { route: "/administration", state: "remove-credential-armed", reach: async (page) => {
    await administration(page, { mailbox: true });
    await adButton(page, "remove credential").click();
  } },
  { route: "/administration", state: "rotate-addresses-sheet", reach: async (page) => {
    await administration(page, { mailbox: true });
    await row(page, "[data-ad=mail]", "every address").locator("[data-row-face]").click();
    await sheetUp(page);
  } },
  { route: "/administration", state: "rotate-password-sheet", reach: async (page) => {
    await administration(page, { mailbox: true });
    await adButton(page, "rotate password").click();
    await sheetUp(page);
  } },
  { route: "/administration", state: "mailbox-sheet", reach: async (page) => {
    await administration(page, { mailbox: true });
    await adButton(page, "change mailbox").click();
    await sheetUp(page);
  } },
  /* The Mail card's phone scenes (#1629, design/v19/mail-setup/round-1 J):
     sending through the mailbox account, nothing set up, and the sending
     sheet with each choice. */
  { route: "/administration", state: "mail-set-up", reach: async (page) => {
    await administration(page, { mail: "set-up" });
    await page.locator("[data-ad=mail]").scrollIntoViewIfNeeded();
  } },
  { route: "/administration", state: "mail-fresh", reach: async (page) => {
    await administration(page, { mail: "fresh" });
    await page.locator("[data-ad=mail]").scrollIntoViewIfNeeded();
  } },
  { route: "/administration", state: "sending-sheet", reach: async (page) => {
    await administration(page, { mail: "set-up" });
    await adButton(page, "change sending").click();
    await sheetUp(page);
  } },
  { route: "/administration", state: "sending-sheet-another", reach: async (page) => {
    await administration(page, { mail: "mailbox-only" });
    await adButton(page, "set up sending").click();
    await sheetUp(page);
    await page.getByRole("tab", { name: "another account" }).click();
  } },
  { route: "/administration", state: "service-sheet", reach: async (page) => {
    await administration(page);
    await row(page, "[data-ad=operations]", "orbit-app").locator("[data-row-face]").click();
    await sheetUp(page);
  } },
  { route: "/administration", state: "alert-sheet", reach: async (page) => {
    await administration(page);
    await page.locator(".ad-alert .p-pill").first().click();
    await sheetUp(page);
  } },
];

/**
 * Asks the fixture app, for this browser only, for what the sample lacks
 * (web/src/lib/server/fixture-scenes.js): `keep-saves` holds a saved item
 * across home's server load; `archived-item` adds Harlow Home's archived
 * `i-archived` and its paper; `noted-item` gives the Car MOT (`i-mot`) the
 * note "Book the early slot."; `empty-sky`, `full-sky` and `overfull-sky` (#1611)
 * leave the reader in no household with 5, 12 or 20 others in the sky;
 * `import-closed` closes Harlow Home while its owner brings an archive in.
 * `keep-saves` also holds the last sections save. Call it before the page
 * loads. A test that loads its own address uses this; a state below does it
 * for its own.
 * @param {Page} page
 * @param {...("keep-saves" | "archived-item" | "noted-item" | "empty-sky" | "full-sky" | "overfull-sky" | "import-closed")} scenes
 */
export async function useFixtureScenes(page, ...scenes) {
  await page.context().addCookies([{ name: "orbit-fixture-scenes", value: scenes.join(","), url: APP }]);
}

/**
 * Makes the page's document say the reader is an instance administrator
 * (#1440, #1611). The fixture app has no session, so nobody is one: the root
 * layout's data is inlined in the served HTML (`isAdmin:!1`), so the document
 * is fetched and that one fact flipped, in this page only. Throws when the
 * fact is not found, so a change to how the layout data is sent fails the
 * state instead of silently testing a member. Nothing on the server changes.
 * @param {Page} page
 * @param {string} route
 */
export async function readAsAdministrator(page, route) {
  await page.route(`${APP}${route}`, async (request) => {
    if (request.request().resourceType() !== "document") return request.continue();
    const response = await request.fetch();
    const body = await response.text();
    const flipped = body.replace(/isAdmin:\s*(?:!1|false)/, "isAdmin:!0");
    if (flipped === body) throw new Error(`no isAdmin:false in the ${route} document's layout data`);
    await request.fulfill({ response, body: flipped });
  });
}

/**
 * The states the rig's journeys start from (#1609, ADR-0039): a screen a phone
 * and a desk both reach. Kept apart from SIGNED_IN, which is the phone's own
 * list, walked by the measurement check and the review round's screenshots;
 * these wait for what both dialects draw, never a pocket-only element, and a
 * state added here moves no screenshot.
 * @type {PhoneState[]}
 */
export const RIG_STATES = [
  /* /create as either dialect draws it: the desk's card or the pocket's form,
     once the page can answer (`#card[data-ready]`, set on mount for both). */
  { route: "/create", state: "any-dialect", reach: async (page) => {
    await page.goto(`${APP}/create`, { waitUntil: "load" });
    await page.locator("#card[data-ready]").waitFor({ state: "attached" });
    await settle(page);
  } },
  /* The same, for a journey that saves an item and lands on its address
     (/home?item=<id>): the fixture server holds this browser's saves
     (the `keep-saves` scene), so home's own load, read on the server, finds
     the new item and opens its row. No other state is affected. */
  { route: "/create", state: "saves-kept", reach: async (page) => {
    await useFixtureScenes(page, "keep-saves");
    await page.goto(`${APP}/create`, { waitUntil: "load" });
    await page.locator("#card[data-ready]").waitFor({ state: "attached" });
    await settle(page);
  } },
  /* Home on an archived item's own address: Harlow Home also holds
     `i-archived`, with one paper, archived-proving.pdf (the `archived-item`
     scene). Nothing lists an archived item, so its row is drawn for the
     address (pocket) and its drawer opens (desk). */
  { route: "/home", state: "archived-item", reach: async (page) => {
    await useFixtureScenes(page, "archived-item");
    await go(page, "/home?item=i-archived");
  } },
  /* Home on the Car MOT's own address, the item carrying the note
     "Book the early slot." (the `noted-item` scene). */
  { route: "/home", state: "noted-item", reach: async (page) => {
    await useFixtureScenes(page, "noted-item");
    await go(page, "/home?item=i-mot");
  } },
  /* /administration with the system `rest` stands up, as either dialect
     draws it: the screen's own heading, not the pocket's `.ad-pocket` rows. */
  { route: "/administration", state: "any-dialect", reach: async (page) => {
    await stageAdministration(page);
    await go(page, "/administration");
    await page.getByRole("heading", { name: "Administration" }).waitFor();
  } },
  /* /household/<id>: Harlow Home as either dialect draws it (the pocket's
     `.hh-pocket` rows are what `rest` waits for). */
  { route: HH, state: "any-dialect", reach: async (page) => {
    await go(page, HH);
    await page.getByRole("heading", { level: 1, name: "Harlow Home" }).waitFor();
    await settle(page);
  } },

  /* ── batch 3 (#1611, ADR-0039): the states the last rig-shaped e2e tests start from ── */

  /* /settings as either dialect draws it, a member (Administration is not in
     its menu). Its sign-in methods are the fixture's `both`: a password set,
     one linked provider. The sessions card lists the fixture's two rows. */
  { route: "/settings", state: "any-dialect", reach: async (page) => {
    await page.goto(`${APP}/settings`, { waitUntil: "load" });
    await page.getByRole("heading", { name: "Sign-in methods" }).waitFor();
    await settle(page);
  } },
  /* The reader whose password row reads "not set" (they arrived through the provider). */
  { route: "/settings", state: "signin-nopassword", reach: async (page) => {
    await page.goto(`${APP}/settings?signin=nopassword`, { waitUntil: "load" });
    await page.getByRole("heading", { name: "Sign-in methods" }).waitFor();
    await settle(page);
  } },
  /* /settings with the document saying the reader is an instance administrator
     (the root layout's `isAdmin`, flipped in the served document; see
     readAsAdministrator). */
  { route: "/settings", state: "administrator", reach: async (page) => {
    await readAsAdministrator(page, "/settings");
    await page.goto(`${APP}/settings`, { waitUntil: "load" });
    await page.getByRole("heading", { name: "Sign-in methods" }).waitFor();
    await settle(page);
  } },
  /* Home with the same flip: the account menu offers Administration. */
  { route: "/home", state: "administrator", reach: async (page) => {
    await readAsAdministrator(page, "/home");
    await go(page, "/home");
  } },
  /* /about: the three cards, answered by the fixture (7 rows on "This Orbit"). */
  { route: "/about", state: "any-dialect", reach: async (page) => {
    await page.goto(`${APP}/about`, { waitUntil: "load" });
    await page.getByRole("heading", { level: 2, name: "This Orbit" }).waitFor();
    await settle(page);
  } },
  /* Home for a reader in no household: the labelled sky of the five systems out there
     (the `empty-sky` scene), "you're adrift" on the desk, the pocket's "Systems around you". */
  { route: "/home", state: "empty-sky", reach: async (page) => {
    await useFixtureScenes(page, "empty-sky");
    await go(page, "/home");
  } },
  /* The same sky packed to the drawn cap (12 systems, ids `hit-routing-01`..`12`), and past it (20). */
  { route: "/home", state: "full-sky", reach: async (page) => {
    await useFixtureScenes(page, "full-sky");
    await go(page, "/home");
  } },
  { route: "/home", state: "overfull-sky", reach: async (page) => {
    await useFixtureScenes(page, "overfull-sky");
    await go(page, "/home");
  } },
  /* The arrival ("/") for a newcomer facing 20 systems: the ones the packed sky cannot draw
     are still askable by name in the "Where do you belong?" group. */
  { route: "/", state: "arrival-overfull", reach: async (page) => {
    await page.goto(`${APP}/?arrival=overfull`, { waitUntil: "load" });
    await page.getByRole("group", { name: "Where do you belong?" }).waitFor({ timeout: 30_000 });
  } },
  /* Harlow Home closed while its owner brings an archive in (the `import-closed` scene):
     the member's home, and the household's own screen, say "Harlow Home is closed for a moment". */
  { route: "/home", state: "import-closed", reach: async (page) => {
    await useFixtureScenes(page, "import-closed");
    await page.goto(`${APP}/home`, { waitUntil: "load" });
    await page.getByRole("heading", { name: "Harlow Home is closed for a moment" }).waitFor();
    await settle(page);
  } },
  { route: HH, state: "import-closed", reach: async (page) => {
    await useFixtureScenes(page, "import-closed");
    await page.goto(`${APP}${HH}`, { waitUntil: "load" });
    await page.getByRole("heading", { name: "Harlow Home is closed for a moment" }).waitFor();
    await settle(page);
  } },
  /* Harlow Home with this browser's sections save kept (the `keep-saves` scene), for a journey
     that saves the sections card and then lands on home, which reads on the server. */
  { route: HH, state: "saves-kept", reach: async (page) => {
    await useFixtureScenes(page, "keep-saves");
    await go(page, HH);
    await page.getByRole("heading", { level: 1, name: "Harlow Home" }).waitFor();
    await settle(page);
  } },
  /* Seaside Cottage: a household this reader is a member of but does not own (canManage false):
     no archive card, no owner acts. */
  { route: SEASIDE, state: "any-dialect", reach: async (page) => {
    await go(page, SEASIDE);
    await page.getByRole("heading", { level: 1, name: "Seaside Cottage" }).waitFor();
    await settle(page);
  } },
  /* Administration with two households on the recovery clock ("Aunt May's Cottage" and
     "Uncle Bob's Allotment"), as either dialect draws it: one to restore, one to delete now.
     Reads only; the restore and the hard delete are the test's own writes. */
  { route: "/administration", state: "two-on-the-clock", reach: async (page) => {
    await stageAdministration(page, { recoverable: 2 });
    await go(page, "/administration");
    await page.getByRole("heading", { name: "Administration" }).waitFor();
    await settle(page);
  } },
  /* Home with the first-run film due and left playing from its first chapter (the tour record
     answers "never taken"). Unlike film-rest it is not paused: the test jumps, pauses and
     skips with the film's own hooks (`window.__jump`, `__pause`, `__play`, `__reading`). The
     test brings its own PUT /api/settings/tour and re-answers the GET afterwards. */
  { route: "/home", state: "tour-due", reach: async (page) => {
    await page.route("**/api/settings/tour", (route) => route.request().method() === "GET"
      ? route.fulfill({ status: 200, contentType: "application/json", body: '{"tour":{"tourSeenAt":null}}' })
      : route.fallback());
    await go(page, "/home");
    await page.waitForFunction(() => typeof (/** @type {any} */ (window).__jump) === "function");
  } },
];

/* ══════════════════════════════════════════════════════════════════════════
   STEP 9 · THE DOOR FAMILY (#1120, #1127; proposal §2.13–§2.20)

   The door's screens are states rather than addresses, so each entry says
   how to reach its state, the way screens.spec.js does: the same faked
   health, availability and session answers the fidelity gate gives, and the
   auth endpoints answered where a card has to be refused or kept waiting.
   `/approve` and `/invite` read the database in their `load`, which this
   harness has none of, so they are reached by a client-side navigation whose
   `__data.json` is answered here -- the real built page, rendered from data
   stated in the test. Measured with reduced motion, so the door's delayed
   first-light entrances are measured where they settle rather than mid-fade.
   ══════════════════════════════════════════════════════════════════════════ */

/**
 * @param {import("@playwright/test").Route} route
 * @param {number} status
 * @param {unknown} body
 */
const answer = (route, status, body) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

/**
 * SvelteKit's `__data.json` payload is devalue: a flat array whose first
 * entry maps each key to the index of its value. Enough of it for plain
 * objects of strings, booleans and null.
 * @param {unknown} root
 */
function devalue(root) {
  /** @type {unknown[]} */
  const out = [];
  /** @param {unknown} value */
  const put = (value) => {
    const at = out.length;
    out.push(null);
    if (value && typeof value === "object") {
      /** @type {Record<string, number>} */
      const refs = {};
      for (const [key, inner] of Object.entries(value)) refs[key] = inner === null ? -1 : put(inner);
      out[at] = refs;
    } else out[at] = value;
    return at;
  };
  put(root);
  return out;
}

const DOOR_LAYOUT = { type: "data", data: [{ fixtures: 1, isAdmin: 2 }, true, false], uses: {} };
const HEALTHY = { configured: true, phase: "running", contactAddress: null };
const MIXED_DOOR = { ...HEALTHY, claimed: true, methods: { local: true, oidc: true, localAccounts: true } };
const LOCAL_DOOR = { ...HEALTHY, claimed: true, methods: { local: true, oidc: false, localAccounts: true } };
const UNCLAIMED_DOOR = { ...HEALTHY, claimed: false, methods: { local: true, oidc: true } };
const APPROVAL = {
  instance: "Harlow Home", device: "Firefox on a Mac", where: "near Leeds, United Kingdom",
  requestedAt: "25 Sep 2026, 21:14 UTC", expiresAt: "25 Sep 2026, 21:29 UTC",
};

/**
 * @param {Page} page
 * @param {{ availability?: unknown, signedOut?: boolean }} [options]
 */
async function doorAnswers(page, { availability = HEALTHY, signedOut = true } = {}) {
  await page.route("**/api/health", (route) => answer(route, 200, { status: "ready" }));
  if (availability === null) await page.route("**/api/auth/availability", (route) => route.fulfill({ status: 500, body: "" }));
  else await page.route("**/api/auth/availability", (route) => answer(route, 200, availability));
  if (signedOut) await page.route("**/api/auth/session", (route) => answer(route, 401, { error: "unauthenticated" }));
}

/**
 * Land on a database-backed page through the client router, its data stated.
 * @param {Page} page
 * @param {string} path
 * @param {unknown} node the page's own `__data.json` node
 */
async function throughRouter(page, path, node) {
  await doorAnswers(page);
  await page.route(`**${path}/__data.json*`, (route) => answer(route, 200, { type: "data", nodes: [DOOR_LAYOUT, node] }));
  await page.goto(`${APP}/login`, { waitUntil: "load" });
  await page.waitForFunction(() => document.body.classList.contains("lit"));
  await page.evaluate((href) => {
    const link = Object.assign(document.createElement("a"), { href, id: "door-measure-go", textContent: "go" });
    document.body.append(link);
    link.click();
    link.remove();
  }, path);
  await page.waitForURL(`**${path}`);
}

/** @param {Page} page */
async function signInCard(page) {
  await doorAnswers(page, { availability: LOCAL_DOOR });
  await page.goto(`${APP}/login`, { waitUntil: "load" });
  await page.waitForSelector("#idemail");
}

/** @param {Page} page */
async function submitSignIn(page) {
  await page.fill("#idemail", "ned@harlow.example");
  await page.fill("#idpassword", "a fixture password");
  await page.click("#idbtn");
  await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); });
}

/**
 * `slug` is the screenshot folder and file stem; `name` is the test title
 * the measurement check has always used.
 * @type {{ name: string, slug: string, state: string, reach: (page: Page) => Promise<void>, defect?: Record<string, string> }[]}
 */
export const DOOR_STATES = [
  { name: "/ (the door, signed out)", slug: "door", state: "rest", reach: async (page) => {
    await doorAnswers(page);
    await page.goto(`${APP}/`, { waitUntil: "load" });
    await page.waitForSelector("#gate");
  } },
  { name: "/login (the door with `local login`)", slug: "login", state: "mixed", reach: async (page) => {
    await doorAnswers(page, { availability: MIXED_DOOR });
    await page.goto(`${APP}/login`, { waitUntil: "load" });
    await page.waitForSelector("#localopen");
  } },
  { name: "/login (local sign-in card)", slug: "login", state: "local-card", reach: signInCard },
  { name: "/login (sign-in card, typing)", slug: "login", state: "local-card-typing", reach: async (page) => {
    await signInCard(page);
    await page.fill("#idemail", "ned@harlow.example");
    await page.focus("#idpassword");
  } },
  { name: "/login (sign-in refused)", slug: "login", state: "refused", reach: async (page) => {
    await signInCard(page);
    await page.route("**/api/auth/local/login", (route) => answer(route, 401, { error: { code: "credentials_invalid" } }));
    await submitSignIn(page);
    await page.waitForSelector(".err.shown");
  } },
  { name: "/login (too many attempts)", slug: "login", state: "too-many", reach: async (page) => {
    await signInCard(page);
    await page.route("**/api/auth/local/login", (route) => answer(route, 429, { error: { code: "too_many_attempts" } }));
    await submitSignIn(page);
    await page.waitForSelector(".err.shown");
  } },
  { name: "/login (waiting for the email, countdown)", slug: "login", state: "waiting-countdown", reach: async (page) => {
    await signInCard(page);
    const canResendAt = new Date(Date.now() + 60_000).toISOString();
    await page.route("**/api/auth/local/login", (route) => answer(route, 200, { pending: { canResendAt, limited: false } }));
    await page.route("**/api/auth/local/login/pending", (route) => answer(route, 200, { state: "pending" }));
    await submitSignIn(page);
    await page.waitForSelector(".card.waiting");
  } },
  { name: "/login (waiting, send it again)", slug: "login", state: "waiting-resend", reach: async (page) => {
    await signInCard(page);
    const canResendAt = new Date(Date.now() - 1000).toISOString();
    await page.route("**/api/auth/local/login", (route) => answer(route, 200, { pending: { canResendAt, limited: false } }));
    await page.route("**/api/auth/local/login/pending", (route) => answer(route, 200, { state: "pending" }));
    await submitSignIn(page);
    await page.waitForSelector("#resendapproval");
  } },
  { name: "/login (claim code)", slug: "login", state: "claim-code", reach: async (page) => {
    await doorAnswers(page, { availability: UNCLAIMED_DOOR });
    await page.goto(`${APP}/login`, { waitUntil: "load" });
    await page.waitForSelector("#claimcode");
  } },
  { name: "/login (first administrator)", slug: "login", state: "first-administrator", reach: async (page) => {
    await doorAnswers(page, { availability: UNCLAIMED_DOOR });
    await page.route("**/api/auth/bootstrap/claim", (route) =>
      answer(route, 200, { claimed: false, methods: { local: true, oidc: true } }));
    await page.goto(`${APP}/login#claim=ABCD-EFGH-2345`, { waitUntil: "load" });
    await page.waitForSelector("#idname");
  } },
  { name: "/login (sign-in not set up)", slug: "login", state: "unconfigured", reach: async (page) => {
    await doorAnswers(page, { availability: { configured: false, phase: "running", contactAddress: null } });
    await page.goto(`${APP}/login`, { waitUntil: "load" });
    await page.waitForFunction(() => document.body.dataset.state === "unconfigured");
  } },
  { name: "/login (waking up)", slug: "login", state: "starting", reach: async (page) => {
    await doorAnswers(page, { availability: { configured: true, phase: "starting", contactAddress: null } });
    await page.goto(`${APP}/login`, { waitUntil: "load" });
    await page.waitForFunction(() => document.body.dataset.state === "starting");
  } },
  { name: "/login (couldn't open)", slug: "login", state: "failed", reach: async (page) => {
    await doorAnswers(page, { availability: null });
    await page.goto(`${APP}/login`, { waitUntil: "load" });
    await page.waitForFunction(() => document.body.dataset.state === "failed");
  } },
  { name: "/setup/<token>", slug: "setup", state: "rest", reach: async (page) => {
    await doorAnswers(page);
    await page.goto(`${APP}/setup/pocket-measure-placeholder-token`, { waitUntil: "load" });
    await page.waitForSelector("#idagain");
  } },
  { name: "/setup/<token> (link spent)", slug: "setup", state: "spent", reach: async (page) => {
    await doorAnswers(page);
    await page.route("**/api/auth/local/setup", (route) => answer(route, 400, { error: { code: "setup_token_invalid" } }));
    await page.goto(`${APP}/setup/pocket-measure-placeholder-token`, { waitUntil: "load" });
    await page.fill("#idpassword", "a fixture password");
    await page.fill("#idagain", "a fixture password");
    await page.click("#idbtn");
    await page.waitForSelector(".note.after .quietline");
  } },
  { name: "/approve/<token>", slug: "approve", state: "open", reach: async (page) => {
    await throughRouter(page, "/approve/pocket-measure-placeholder-token", {
      type: "data", uses: {},
      data: devalue({ token: "pocket-measure-placeholder-token", request: { ...APPROVAL, state: "open" } }),
    });
    await page.waitForSelector("#approveyes");
  } },
  { name: "/approve/<token> (spent)", slug: "approve", state: "spent", reach: async (page) => {
    await throughRouter(page, "/approve/pocket-measure-placeholder-token", {
      type: "data", uses: {}, data: devalue({ token: "pocket-measure-placeholder-token", request: null }),
    });
    await page.waitForSelector(".card.approve");
  } },
  { name: "/invite/<token> (used)", slug: "invite", state: "used", reach: async (page) => {
    await throughRouter(page, "/invite/pocket-measure-placeholder-token", {
      type: "data", uses: {}, data: devalue({ state: "used", inviterName: "Ned Harlow" }),
    });
    await page.waitForSelector(".invite-card .gate");
  } },
  { name: "/invite/<token> (someone else)", slug: "invite", state: "mismatch", reach: async (page) => {
    await throughRouter(page, "/invite/pocket-measure-placeholder-token", {
      type: "data", uses: {}, data: devalue({ state: "mismatch", inviterName: "Ned Harlow" }),
    });
    await page.waitForSelector(".invite-card .acts");
  } },
  { name: "/logout", slug: "logout", state: "rest", reach: async (page) => {
    await doorAnswers(page);
    await page.goto(`${APP}/logout`, { waitUntil: "load" });
    await page.waitForFunction(() => document.body.classList.contains("farewell"));
  } },
  { name: "404 (off the chart)", slug: "404", state: "rest", reach: async (page) => {
    await page.goto(`${APP}/pocket-measure-no-such-page`, { waitUntil: "load" });
    await page.waitForSelector(".line-b a");
  } },
  { name: "500 (Orbit stumbled)", slug: "500", state: "rest", reach: async (page) => {
    await throughRouter(page, "/approve/pocket-measure-placeholder-token",
      { type: "error", error: { message: "Internal Error", status: 500 } });
    await page.waitForSelector(".stumble .line-b .again");
  } },
  { name: "/maintenance", slug: "maintenance", state: "rest", reach: async (page) => {
    await page.goto(`${APP}/maintenance`, { waitUntil: "load" });
    await page.waitForSelector(".earlier summary");
  } },
  { name: "/maintenance (earlier updates open)", slug: "maintenance", state: "earlier-open", reach: async (page) => {
    await page.goto(`${APP}/maintenance`, { waitUntil: "load" });
    await page.click(".earlier summary");
  } },
  /* #1610: an invited reader's landing (stage.js `isInvitedLanding`) on a
     local-only instance, for the rig's "no sign-in card over the arrival"
     test. On `/`, the local-only door's availability answer (so the card that
     must not be carried over exists to be carried); the session answers
     authenticated with a household set and `justJoined`, and two visible
     systems; `/home` is a blank page, so the landing's hand-on leaves nothing
     to judge. Left running: the climb is the thing under test. */
  { name: "/ (an invited reader's landing, local-only)", slug: "arrival", state: "invited-landing-local-only",
    /* #1639 lifted the phone labels to --p-type-caps; no defect mark. */
    reach: async (page) => {
    await doorAnswers(page, { availability: LOCAL_DOOR, signedOut: false });
    await page.route("**/api/auth/session", (route) => answer(route, 200, {
      authenticated: true,
      csrfToken: "fixture-csrf-token",
      user: { id: "u-fixture", displayName: "Ned Harlow", email: "ned@harlow.example" },
      activeHouseholdId: "hh-harlow-1",
      expiresAt: "2099-01-01T00:00:00.000Z",
      justJoined: true,
      visibleHouseholds: [
        { id: "hh-harlow-1", name: "Harlow Home", requested: false },
        { id: "hh-grans-9", name: "Gran’s Flat", requested: false },
      ],
    }));
    await page.route((url) => url.pathname === "/home", (route) =>
      route.request().resourceType() === "document"
        ? route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>blank</title>" })
        : route.fallback());
    await page.goto(`${APP}/`, { waitUntil: "load" });
  } },
];
