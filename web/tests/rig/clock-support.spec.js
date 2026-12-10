import { expect, test } from "@playwright/test";

import { installClock, isClocked, playFor, playWhile, waitFor } from "./clock-support.js";

/*
 * The shared rig clock helper (#1964 step 3): installClock, isClocked, waitFor
 * and playFor, lifted from the film's own waitFor / playFor. A tiny page of
 * its own; no fixture server. Real-time bounds are generous, so a slow host
 * passes: they tell 60 faked seconds from 60 real ones, nothing finer.
 */

const STEP = 120;

/** A clocked page, blank, with a flag its timer sets.
 *  @param {import("@playwright/test").Page} page */
async function clockedPage(page) {
  await installClock(page);
  await page.setContent("<!doctype html><title>clock</title><body>clock</body>");
}

test("isClocked is false before installClock and true after, per page", async ({ page, context }) => {
  const other = await context.newPage();
  expect(isClocked(page)).toBe(false);
  await installClock(page);
  expect(isClocked(page)).toBe(true);
  expect(isClocked(other)).toBe(false);
});

test("a 60 s page timer fires during waitFor in far less real time", async ({ page }) => {
  await clockedPage(page);
  // eslint-disable-next-line no-restricted-syntax -- a page-side timer, run on the faked clock: the timer is the thing this spec tests
  await page.evaluate(() => { /** @type {any} */ (window).__done = false; setTimeout(() => { /** @type {any} */ (window).__done = true; }, 60_000); });
  const started = Date.now();
  // eslint-disable-next-line no-restricted-syntax -- the limit under test (page time the waiter may spend), value unchanged
  await waitFor(page, () => /** @type {any} */ (window).__done === true, undefined, { timeout: 120_000 });
  // eslint-disable-next-line no-restricted-syntax -- the real-time upper bound that tells faked seconds from real ones, value unchanged
  expect(Date.now() - started).toBeLessThan(15_000);
  expect(await page.evaluate(() => /** @type {any} */ (window).__done)).toBe(true);
});

test("waitFor steps in 120 ms of page time", async ({ page }) => {
  await clockedPage(page);
  const before = await page.evaluate(() => {
    /** @type {any} */ (window).__done = false;
    // eslint-disable-next-line no-restricted-syntax -- a page-side timer, run on the faked clock: the timer is the thing this spec tests
    setTimeout(() => { /** @type {any} */ (window).__done = true; }, 1_000);
    return Date.now();
  });
  await waitFor(page, () => /** @type {any} */ (window).__done === true);
  const advanced = (await page.evaluate(() => Date.now())) - before;
  expect(advanced).toBeGreaterThanOrEqual(1_000);
  expect(advanced).toBeLessThan(1_000 + 2 * STEP);
});

test("a clocked waitFor that never succeeds throws in page time, far sooner in real time", async ({ page }) => {
  await clockedPage(page);
  const started = Date.now();
  let error;
  // eslint-disable-next-line no-restricted-syntax -- the limit under test (page time the waiter may spend), value unchanged
  try { await waitFor(page, () => false, undefined, { timeout: 120_000 }); } catch (e) { error = e; }
  // eslint-disable-next-line no-restricted-syntax -- the real-time upper bound that tells faked seconds from real ones, value unchanged
  const real = Date.now() - started;
  expect(error, "waitFor should have thrown").toBeTruthy();
  expect(String(/** @type {any} */ (error).message)).toMatch(/120[,_ ]?000/);
  expect(String(/** @type {any} */ (error).message)).toMatch(/own time/i);
  expect(real).toBeLessThan(45_000);
});

test("on an unclocked page waitFor is waitForFunction: passes when true", async ({ page }) => {
  await page.setContent("<!doctype html><body>plain</body>");
  expect(isClocked(page)).toBe(false);
  // eslint-disable-next-line no-restricted-syntax -- a page-side timer, run on the faked clock: the timer is the thing this spec tests
  await page.evaluate(() => { /** @type {any} */ (window).__ready = false; setTimeout(() => { /** @type {any} */ (window).__ready = true; }, 200); });
  // eslint-disable-next-line no-restricted-syntax -- the limit under test (page time the waiter may spend), value unchanged
  await waitFor(page, () => /** @type {any} */ (window).__ready === true, undefined, { timeout: 10_000 });
  expect(await page.evaluate(() => /** @type {any} */ (window).__ready)).toBe(true);
});

test("on an unclocked page waitFor throws when the timeout passes", async ({ page }) => {
  await page.setContent("<!doctype html><body>plain</body>");
  // eslint-disable-next-line no-restricted-syntax -- the limit under test (page time the waiter may spend), value unchanged
  await expect(waitFor(page, () => false, undefined, { timeout: 500 })).rejects.toThrow();
});

test("waitFor passes its arg to the condition", async ({ page }) => {
  await clockedPage(page);
  // eslint-disable-next-line no-restricted-syntax -- a page-side timer, run on the faked clock: the timer is the thing this spec tests
  await page.evaluate(() => { /** @type {any} */ (window).__n = 0; setTimeout(() => { /** @type {any} */ (window).__n = 7; }, 300); });
  await waitFor(page, (want) => /** @type {any} */ (window).__n === want, 7);
});

test("playFor(500) advances page time by 600 ms: whole 120 ms steps, rounded up", async ({ page }) => {
  await clockedPage(page);
  const before = await page.evaluate(() => Date.now());
  await playFor(page, 500);
  const advanced = (await page.evaluate(() => Date.now())) - before;
  expect(advanced).toBeGreaterThanOrEqual(600);
  expect(advanced).toBeLessThan(600 + STEP);
});

test("pace waits real time between steps", async ({ page }) => {
  await clockedPage(page);
  /* the condition holds after 5 steps (a 600 ms timer: 5 x 120) */
  // eslint-disable-next-line no-restricted-syntax -- a page-side timer, run on the faked clock: the timer is the thing this spec tests
  await page.evaluate(() => { /** @type {any} */ (window).__done = false; setTimeout(() => { /** @type {any} */ (window).__done = true; }, 600); });
  const started = Date.now();
  await waitFor(page, () => /** @type {any} */ (window).__done === true, undefined, { pace: 50 });
  // eslint-disable-next-line no-restricted-syntax -- the real-time upper bound that tells faked seconds from real ones, value unchanged
  expect(Date.now() - started).toBeGreaterThanOrEqual(200);
});

/** Serves two tiny pages on a fake origin: /a and /b both set window.__state
 *  to their own name; /a is what a test starts from.
 *  @param {import("@playwright/test").Page} page */
async function twoPages(page) {
  await page.route("http://clock.test/**", (route) => {
    const name = new URL(route.request().url()).pathname.slice(1) || "a";
    return route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><title>${name}</title><body>${name}<script>window.__state = ${JSON.stringify(name)};</script>`,
    });
  });
}

test("after installClock the page's time stands still while the test idles", async ({ page }) => {
  await clockedPage(page);
  const before = await page.evaluate(() => Date.now());
  // eslint-disable-next-line no-restricted-syntax -- a real idle in the test, not a wait: the claim under test is that real time passing leaves the page clock still
  await new Promise((r) => setTimeout(r, 500));
  // eslint-disable-next-line no-restricted-syntax -- reads the page's faked clock, which must not have moved
  expect(await page.evaluate(() => Date.now())).toBe(before);
});

test("playWhile steps the clock until the action settles, and returns its result", async ({ page }) => {
  await clockedPage(page);
  const started = Date.now();
  // eslint-disable-next-line no-restricted-syntax -- a page-side timer, run on the faked clock: the timer is the thing this spec tests
  const result = await playWhile(page, () => page.evaluate(() => new Promise((resolve) => setTimeout(() => resolve("five"), 5_000))));
  expect(result).toBe("five");
  // eslint-disable-next-line no-restricted-syntax -- the real-time upper bound that tells faked seconds from real ones, value unchanged
  expect(Date.now() - started).toBeLessThan(15_000);
});

test("playWhile has no page-time limit of its own: a 90 s page wait resolves", async ({ page }) => {
  await clockedPage(page);
  const started = Date.now();
  // eslint-disable-next-line no-restricted-syntax -- a page-side timer, run on the faked clock: the timer is the thing this spec tests
  const result = await playWhile(page, () => page.evaluate(() => new Promise((resolve) => setTimeout(() => resolve("ninety"), 90_000))));
  expect(result).toBe("ninety");
  // eslint-disable-next-line no-restricted-syntax -- the real-time upper bound that tells faked seconds from real ones, value unchanged
  expect(Date.now() - started).toBeLessThan(45_000);
});

test("playWhile passes on the action's rejection as it is", async ({ page }) => {
  await clockedPage(page);
  const boom = new Error("boom-1964");
  const outcome = await playWhile(page, async () => {
    // eslint-disable-next-line no-restricted-syntax -- a page-side timer, run on the faked clock: the timer is the thing this spec tests
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 1_000)));
    throw boom;
  }).then(() => null, (error) => error);
  expect(outcome).toBe(boom);
});

test("a waitFor condition that throws an error merely mentioning navigator fails with that error", async ({ page }) => {
  await clockedPage(page);
  const started = Date.now();
  // eslint-disable-next-line no-restricted-syntax -- the limit under test (page time the waiter may spend), value unchanged
  const error = await waitFor(page, () => { throw new Error("navigator is broken here"); }, undefined, { timeout: 60_000 })
    .then(() => null, (e) => e);
  expect(error, "waitFor should have thrown").toBeTruthy();
  expect(String(error.message)).toContain("navigator is broken here");
  expect(String(error.message)).not.toMatch(/own time/i);
  // eslint-disable-next-line no-restricted-syntax -- the real-time upper bound that tells faked seconds from real ones, value unchanged
  expect(Date.now() - started).toBeLessThan(15_000);
});

test("a waitFor condition that fails on a missing navigator member fails with that error", async ({ page }) => {
  await clockedPage(page);
  // eslint-disable-next-line no-restricted-syntax -- the limit under test (page time the waiter may spend), value unchanged
  const error = await waitFor(page, () => { throw new TypeError("navigator.nothing.x cannot be read here"); }, undefined, { timeout: 60_000 })
    .then(() => null, (e) => e);
  expect(error, "waitFor should have thrown").toBeTruthy();
  expect(String(error.message)).toContain("navigator.nothing.x cannot be read here");
  expect(String(error.message)).not.toMatch(/own time/i);
});

test("a navigation during waitFor is a miss, and the wait succeeds on the new page", async ({ page }) => {
  await twoPages(page);
  await installClock(page);
  await page.goto("http://clock.test/a");
  // eslint-disable-next-line no-restricted-syntax -- a page-side timer, run on the faked clock: the timer is the thing this spec tests
  await page.evaluate(() => { setTimeout(() => { location.href = "/b"; }, 300); });
  await waitFor(page, () => /** @type {any} */ (window).__state === "b");
  expect(await page.evaluate(() => /** @type {any} */ (window).__state)).toBe("b");
});

test("a waitFor that times out names the last error it looked through", async ({ page }) => {
  await twoPages(page);
  await installClock(page);
  await page.goto("http://clock.test/a");
  /* every look starts a navigation and never answers, so each is destroyed */
  // eslint-disable-next-line no-restricted-syntax -- the limit under test (page time the waiter may spend), value unchanged
  const error = await waitFor(page, async () => { location.href = "/b"; await new Promise(() => {}); }, undefined, { timeout: 600 })
    .then(() => null, (e) => e);
  expect(error, "waitFor should have thrown").toBeTruthy();
  expect(String(error.message)).toMatch(/own time/i);
  expect(String(error.message)).toMatch(/destroyed|navigat/i);
});
