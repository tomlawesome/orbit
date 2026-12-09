import { expect, test } from "@playwright/test";

import { bodyClassSeen, witnessBodyClasses } from "../../../tests/e2e/support/arrival";
import { cardLayerSamples, watchCardLayer } from "../../../tests/e2e/support/card-layer";
import { APP, door } from "./a11y-support.js";
import { installClock, waitFor } from "./clock-support.js";

/** The arrival's real frames (a slow frame counts 64 ms, which no faked clock shortens) outrun the rig's RIG_TEST_MS (#1962). */
const LOCAL_SIGN_IN_TEST_MS = 120_000;

/** How long a click at the control's centre may take to land on the control. */
const CENTRE_CLICK_MS = 10_000;
/** How long the arrival after local sign-in may take on a busy runner (#1962); value unchanged by #2039, its own reason not recorded. */
const SIGN_IN_ARRIVAL_MS = 30_000;

/** @typedef {import("@playwright/test").Page} Page */
/** @typedef {import("@playwright/test").Locator} Locator */

/* #1964 step 3: the flight holds for up to 8 s while the 3-D world builds
   (journey.js WORLD_WAIT) before `showwarp`, and the climb and the arrival run
   on the page's timers. The climbing tests install Playwright's clock before
   load and let that time pass in 120 ms steps (clock-support.js), so a busy
   runner costs nothing but its own slowness. Bounds below are the page's own
   (faked) milliseconds. */
const FLIGHT_MS = 45_000;

/** Lets the page's time pass until <body> has worn `name` (witnessBodyClasses).
 *  @param {Page} page @param {string} name */
async function untilBodyClassSeen(page, name) {
  await waitFor(page, (wanted) => Boolean(/** @type {any} */ (window).__orbitBodyClasses?.has(wanted)), name, { timeout: FLIGHT_MS });
  expect(await bodyClassSeen(page, name)).toBe(true);
}

/*
 * NO SIGN-IN CARD OVER ANY ARRIVAL STAGE (#1271), moved to the rig
 * (ADR-0039, #1610) from tests/e2e/local-sign-in.spec.ts.
 *
 * On a local-only instance the door draws its sign-in card from the PUBLIC
 * availability answer, whoever is signed in -- so a reader who has gone
 * through the door carries a `.ringcard` layer into the arrival, over the
 * newcomer's sky, where it can sit on top of the drawer and take its clicks.
 * #1263 stopped drawing it once the arrival leaves the door (Arrival.svelte's
 * `past-door`, arrival.css). At every stage: no `.ringcard` is drawn while the
 * newcomer's frame is, and the stage's own main control is what a click at its
 * centre reaches.
 *
 * What stays on the stack, in tests/e2e/local-sign-in.spec.ts: the claim from
 * the container's log, the first administrator, signing out for real and the
 * password sign-in. They need the unclaimed instance, the log and a real
 * session cookie.
 *
 * Every test starts on the local-only door (`login` / `local-card`: a claimed
 * instance with no provider, the card up) so the availability answer that
 * draws the card is in place for the arrival that follows it, and then walks
 * the fixture app's own arrival addresses (`/?arrival=newcomer`, with
 * `&drawer=1` for the drawer open). Those answer the data; the launch marker
 * the card's own departure writes still decides whether the climb flies
 * (Arrival.svelte: "the fixture replaces the DATA, never the trigger").
 *
 * The stack version walked an empty instance for the climb, the landing and
 * the no-climb arrival; the fixture newcomer has five systems out there, so
 * the drawer is opened by `drawer=1` where an empty instance opens it itself.
 * The assertions are the stack version's own.
 */
/* About the climb mid-motion (`showwarp`), which reduced motion, the rig's
   default (#1964), does not fly: the motion is on. */
test.use({ baseURL: APP, reducedMotion: "no-preference" });

/**
 * No sign-in card layer is drawn, now, and none was drawn at any change while
 * the newcomer's frame was up.
 * @param {Page} page
 * @param {string} where
 */
async function expectNoCardLayer(page, where) {
  await expect(page.locator(".nf"), `${where}: the newcomer's frame is not up`).toBeAttached();
  const drawn = await page.evaluate(
    () => [...document.querySelectorAll(".ringcard")].filter((layer) => layer.getClientRects().length > 0).length,
  );
  expect(drawn, `${where}: a sign-in card layer is drawn over the arrival`).toBe(0);
  const samples = await cardLayerSamples(page);
  /* A watcher that never ran cannot pass: the page changed at least once
     while it was looking (T-Q34, L-Q3). */
  expect(samples.changes, `${where}: the card-layer watcher saw no change to the page, so its silence says nothing`).toBeGreaterThan(0);
  expect(samples.drawn, `${where}: a sign-in card layer was drawn at ${samples.drawn} samples of the page`).toBe(0);
}

/**
 * A click at the control's centre lands on the control itself, not on a layer
 * above it.
 * @param {Page} page
 * @param {Locator} control
 * @param {string} where
 */
async function expectClickReaches(page, control, where) {
  await control.scrollIntoViewIfNeeded();
  await expect.poll(async () => control.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    if (!hit) return "nothing at the control's centre";
    if (hit.closest(".ringcard")) return "the sign-in card layer";
    return element === hit || element.contains(hit) ? "the control" : `something else: <${hit.tagName.toLowerCase()} class="${hit.className}">`;
  }), { message: `${where}: a click at the control's centre`, timeout: CENTRE_CLICK_MS }).toBe("the control");
}

test("no sign-in card sits over the climb, or the drawer it lands on", async ({ page }) => {
  /* Left on its own limit (#1964 step 3): real software drawing, not a
     product hold. Stepped on the faked clock, the
     climb still ran past 60 s to `belong` on rig-webkit-desktop in the CI
     image. Its frames cost real drawing, and while the world draws the journey
     counts a slow frame as 64 ms (journey.js `stalls`), which no faked clock
     shortens. */
  // eslint-disable-next-line no-restricted-properties -- a limit the rig default cannot give: the arrival's real frames (a slow frame counts 64 ms, which no faked clock shortens) outrun the rig's RIG_TEST_MS (#1962)
  test.setTimeout(LOCAL_SIGN_IN_TEST_MS);
  await installClock(page);
  await watchCardLayer(page);
  await witnessBodyClasses(page);

  await door("login", "local-card")(page);
  /* The card's own departure writes the launch marker, so the arrival flies:
     the only road that crosses from the card to the climb. It leaves for its
     returnTo, which names the fixture arrival with its drawer open; the write
     it makes is answered here, as the local sign-in would on the stack. */
  await page.goto(`/login?returnTo=${encodeURIComponent("/?arrival=newcomer&drawer=1")}`);
  await expect(page.locator("#idbtn")).toHaveText("Sign in");
  await page.route("**/api/auth/local/login", (route) => route.fulfill({ status: 200, contentType: "application/json", body: "{}" }));
  await page.fill("#idemail", "ned@harlow.example");
  await page.fill("#idpassword", "a fixture password");
  await page.locator("#idbtn").click();

  await expect(page).toHaveURL(/\/\?arrival=newcomer/, { timeout: SIGN_IN_ARRIVAL_MS });
  await untilBodyClassSeen(page, "showwarp");
  await expect(page.locator(".nf")).toBeAttached();
  /* mid-climb */
  await expectNoCardLayer(page, "the climb");

  /* landed: the card with the drawer open */
  await waitFor(page, () => document.body.classList.contains("belong"), undefined, { timeout: FLIGHT_MS });
  await expect(page.locator("body")).toHaveClass(/\bbelong\b/);
  await expectNoCardLayer(page, "the landing");
  await expectClickReaches(page, page.locator(".nf .belong #hhname"), "the drawer's name field");
  await expectClickReaches(page, page.locator("#gobtn"), "the drawer's Create");
  await expectClickReaches(page, page.getByRole("button", { name: "name your own system" }), "the drawer's handle");
});

/* #1962, #2047: quarantined at its third sighting (agent-infra#30): on a busy
   runner WebKit's "name your own system" click waits out its time for a steady
   element. Still run, after the gate, and reported; tests/quarantine.txt has
   its review date. */
test("no sign-in card sits over the arrival with no climb owed", { tag: "@quarantine" }, async ({ page }) => {
  // eslint-disable-next-line no-restricted-properties -- a limit the rig default cannot give: the arrival's real frames (a slow frame counts 64 ms, which no faked clock shortens) outrun the rig's RIG_TEST_MS (#1962)
  test.setTimeout(LOCAL_SIGN_IN_TEST_MS); // as its siblings: the arrival runs past 30 s on a busy WebKit runner (#1962)
  await installClock(page);
  await watchCardLayer(page);
  await door("login", "local-card")(page);
  await page.goto("/?arrival=newcomer&drawer=1");

  await waitFor(page, () => document.body.classList.contains("belong"), undefined, { timeout: FLIGHT_MS });
  await expect(page.getByRole("heading", { name: "where do you belong?" })).toBeVisible();
  await expect(page.locator("body")).toHaveClass(/\bbelong\b/);
  await expectNoCardLayer(page, "the arrival, no climb");
  /* the north star's "create" opens the drawer too; the stars' layer is
     drawn after it and must not take its click (#1277) */
  await expectClickReaches(page, page.locator(".nf .nstar"), "the north star");
  await expectClickReaches(page, page.locator(".nf .belong #hhname"), "the drawer's name field");
  await expectClickReaches(page, page.locator("#gobtn"), "the drawer's Create");
  await expectClickReaches(page, page.getByRole("button", { name: "name your own system" }), "the drawer's handle");

  /* and the handle really works, which a layer over it would prevent */
  await page.getByRole("button", { name: "name your own system" }).click();
  await expect(page.getByRole("button", { name: "name your own system" })).toHaveAttribute("aria-expanded", "false");
  await page.getByRole("button", { name: "name your own system" }).click();
  await expect(page.locator(".nf .belong #hhname")).toBeVisible();
});

/* #2008: quarantined at its third sighting (agent-infra#30): on a busy runner
   WebKit in CI's image paints a frame only every 10-30 s, so the waits for a
   steady element before each scroll and click run out of time. Still run,
   after the gate, and reported; tests/quarantine.txt has its review date. */
test("no sign-in card sits over the chooser and the count", { tag: "@quarantine" }, async ({ page }) => {
  await watchCardLayer(page);
  await door("login", "local-card")(page);
  await page.goto("/?arrival=newcomer");

  await expect(page.getByRole("heading", { name: "where do you belong?" })).toBeVisible({ timeout: SIGN_IN_ARRIVAL_MS });
  await expect(page.locator("body")).toHaveClass(/\bbelong\b/);
  await expect(page.locator(".nf .disc")).toBeVisible();
  await expectNoCardLayer(page, "the chooser");
  await expectClickReaches(page, page.getByRole("button", { name: "Request to join Harlow Home" }), "a system's ask to join");
  await expectClickReaches(page, page.getByRole("button", { name: "name your own system" }), "the drawer's handle");
  /* the handle opens the drawer, and the drawer's field takes the click too */
  const handle = page.getByRole("button", { name: "name your own system" });
  if ((await handle.getAttribute("aria-expanded")) !== "true") await handle.click();
  await expectClickReaches(page, page.locator(".nf .belong #hhname"), "the drawer's name field");
});

/* #1962: quarantined at its third sighting (agent-infra#30): on a busy runner
   WebKit's poll for the showwarp class runs out its 45 s. Still run, after the
   gate, and reported; tests/quarantine.txt has its review date. */
test("no sign-in card sits over an invited reader's landing", { tag: "@quarantine" }, async ({ page }) => {
  // eslint-disable-next-line no-restricted-properties -- a limit the rig default cannot give: the arrival's real frames (a slow frame counts 64 ms, which no faked clock shortens) outrun the rig's RIG_TEST_MS (#1962)
  test.setTimeout(LOCAL_SIGN_IN_TEST_MS);
  await installClock(page);
  await watchCardLayer(page);
  await witnessBodyClasses(page);
  /* MISSING FIXTURE STATE, by this name (pocket-states.js has none, so this
     test fails here until it exists). It must give, on `/`:
       - the local-only door's availability answer (as `login` / `local-card`),
         so the card that must not be carried over exists to be carried;
       - `GET /api/auth/session` answering authenticated, with
         `activeHouseholdId` set, `justJoined: true` and `visibleHouseholds`
         holding two systems (`{ id, name, requested: false }`), which is what
         makes the arrival an invited reader's landing (stage.js
         `isInvitedLanding`) rather than a member's hand-on;
       - `/home` answered with a blank page, so the landing's hand-on at the
         beat the chooser would stand on leaves nothing to judge and the climb
         is judged before it.
     The arrival it reaches is `/`, landed on and left running (the climb). */
  await door("arrival", "invited-landing-local-only")(page);
  await untilBodyClassSeen(page, "showwarp");
  await expect(page.locator(".nf")).toBeAttached();
  await expectNoCardLayer(page, "the invited climb");
});
