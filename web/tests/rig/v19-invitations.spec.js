import { expect, test } from "@playwright/test";

import { bodyClassAdds, bodyClassSeen, witnessBodyClasses } from "../../../tests/e2e/support/arrival";
import { door } from "./a11y-support.js";
import { installClock, playFor, waitFor } from "./clock-support.js";

/** The arrival film is FILM_MS of page time, played in real navigations beyond the rig's RIG_TEST_MS. */
const INVITED_ARRIVAL_TEST_MS = 120_000;

/*
 * #871, moved to the rig (ADR-0039, #1611) from tests/e2e/v19-invitations.spec.ts:
 * an invited reader's arrival never draws the chooser. The sky moves to the
 * household instead.
 *
 * The reader starts at the state `arrival` / `invited-landing-local-only`: `/`
 * for a reader who is signed in with a household set and `justJoined`, two
 * visible systems, and `/home` answered with a blank page so the landing's
 * hand-on leaves nothing to judge. Full motion: the one climb is the point
 * (#1263), and the witness records every class <body> wears in the document,
 * so the climb is a fact rather than a poll.
 *
 * What stays on the stack, in tests/e2e/v19-invitations.spec.ts: the mailed
 * invitation that makes a stranger a member (the real mail pipe), which also
 * holds the invited household being in the new member's own workspace.
 *
 * The state blanks `/home` so its own checks have nothing to judge; this test
 * lets the move land on the fixture's real home (a later route that continues
 * to the server), answers the tour record "never taken" as `/home` / `tour-due`
 * does, and so reads the rest of the stack test's journey: the arrival ending
 * on /home, no second climb there, and, since the tour ships off (#1254), no
 * film for the invited reader either (#871 criterion 3, turned round).
 */
test.use({ reducedMotion: "no-preference" });

/* The WebGL world hold before `showwarp` (#1962), the climb to the belong beat
   run on the page's own clock: the test installs
   Playwright's clock before load and lets that time pass in 120 ms steps
   (#1964 step 3, clock-support.js). Bounds are the page's own (faked) ms. */
const WARP_WAIT_MS = 20_000;
const MOVE_MS = 40_000;
const FILM_MS = 30_000;

test("an invited reader's arrival never draws the chooser: the sky moves to the household instead (#871)", async ({ page }) => {
  // eslint-disable-next-line no-restricted-properties -- a limit the rig default cannot give: the arrival film is FILM_MS of page time, played in real navigations beyond the rig's RIG_TEST_MS
  test.setTimeout(INVITED_ARRIVAL_TEST_MS);
  await installClock(page);
  await witnessBodyClasses(page);
  await door("arrival", "invited-landing-local-only")(page);
  /* After the state: routes added later run first. `continue` goes to the
     fixture server, past the state's blank page, and the reader has never taken
     the tour. The climb on `/` lasts longer than this takes to set up. */
  await page.route((url) => url.pathname === "/home", (route) =>
    route.request().resourceType() === "document" ? route.continue() : route.fallback());
  /** @type {string[]} */
  const tourRecordAsked = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/settings/tour") tourRecordAsked.push(request.method());
  });
  await page.route("**/api/settings/tour", (route) => route.request().method() === "GET"
    ? route.fulfill({ status: 200, contentType: "application/json", body: '{"tour":{"tourSeenAt":null}}' })
    : route.fallback());

  /* THE ONE CLIMB, on `/` (#1263). */
  await waitFor(page, () => Boolean(/** @type {any} */ (window).__orbitBodyClasses?.has("showwarp")), undefined, { timeout: WARP_WAIT_MS });
  expect(await bodyClassSeen(page, "showwarp")).toBe(true);
  await expect(page).toHaveURL(/\/$/);

  /* NO CHOOSER, AT ANY FRAME: not merely hidden -- absent from the DOM for the
     entire time this reader is on this surface ("not rendered then hidden",
     #871's own rule). */
  await expect(page.locator(".nf .belong")).toHaveCount(0);

  /* NOTHING NAMES THE HOUSEHOLD BEFORE THE MOVE (#871 criterion 4). The point
     of the invited landing is that the reader is carried somewhere rather than
     asked to pick it, so the destination must not be spoken aloud on the way.
     `textContent` rather than `innerText` deliberately: it reads hidden and
     off-screen nodes too, so a name parked in a not-yet-revealed element still
     fails this. The state's active household is Harlow Home. */
  const beforeMove = await page.evaluate(() => document.body.textContent ?? "");
  expect(beforeMove, "the arrival named the household before moving to it").not.toContain("Harlow Home");

  /* THE COUNT STILL SHOWS: the boxless count is a real, positive number. */
  const countText = await page.locator(".nf .disc .big").textContent();
  expect(Number(countText)).toBeGreaterThan(0);

  /* One climb, and the chooser stays gone. */
  expect(await bodyClassAdds(page, "showwarp"), "one climb on /").toBe(1);
  await expect(page.locator(".nf .belong")).toHaveCount(0);

  /* THE MOVE: the sky lands the reader on their own household, by the same road
     any arriving member already takes -- no second landing invented. The belong
     beat is 13.8s into the climb, and the climb may hold up to 8s for its world
     (Flight.svelte, #1253). */
  await waitFor(page, () => location.pathname === "/home", undefined, { timeout: MOVE_MS });
  await expect(page).toHaveURL(/\/home$/);
  await expect(page.locator(".nf .belong")).toHaveCount(0);

  /* AND NO TOUR (#871 criterion 3, turned round by #1254). The tour ships off,
     so the invited reader, who has never seen /home and whose record still
     answers "never taken" (the route above), is not given the film. Home is
     settled first (its own ready marker, on the page's clock), then the page's
     time is run on, so the absence is read after a film would have begun and
     not before it could. */
  await waitFor(page, () => document.body.hasAttribute("data-home-ready"), undefined, { timeout: FILM_MS });
  await playFor(page, 3_000);
  await expect(page.locator("#orbit-tour-transport")).toHaveCount(0);
  await expect(page.locator("#orbit-tour-veil")).toHaveCount(0);
  expect(tourRecordAsked, "home never asks for the tour record").toEqual([]);

  /* ...and no second climb on /home (#1263): toHousehold() writes no launch
     marker. Asked once home has settled and three seconds of page time have
     passed, well past the 200ms a climb's warp would have started at. The
     witness is per document, so this reads /home's own. */
  expect(await bodyClassSeen(page, "showwarp"), "showwarp seen on /home").toBe(false);
  expect(await bodyClassSeen(page, "showdawn"), "showdawn seen on /home").toBe(false);
});
