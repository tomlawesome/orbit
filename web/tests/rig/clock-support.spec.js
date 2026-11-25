import { expect, test } from "@playwright/test";

import { installClock, isClocked, playFor, waitFor } from "./clock-support.js";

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
  await page.evaluate(() => { window.__done = false; setTimeout(() => { window.__done = true; }, 60_000); });
  const started = Date.now();
  await waitFor(page, () => window.__done === true, undefined, { timeout: 120_000 });
  expect(Date.now() - started).toBeLessThan(15_000);
  expect(await page.evaluate(() => window.__done)).toBe(true);
});

test("waitFor steps in 120 ms of page time", async ({ page }) => {
  await clockedPage(page);
  const before = await page.evaluate(() => {
    window.__done = false;
    setTimeout(() => { window.__done = true; }, 1_000);
    return Date.now();
  });
  await waitFor(page, () => window.__done === true);
  const advanced = (await page.evaluate(() => Date.now())) - before;
  expect(advanced).toBeGreaterThanOrEqual(1_000);
  expect(advanced).toBeLessThan(1_000 + 2 * STEP);
});

test("a clocked waitFor that never succeeds throws in page time, far sooner in real time", async ({ page }) => {
  await clockedPage(page);
  const started = Date.now();
  let error;
  try { await waitFor(page, () => false, undefined, { timeout: 120_000 }); } catch (e) { error = e; }
  const real = Date.now() - started;
  expect(error, "waitFor should have thrown").toBeTruthy();
  expect(String(error.message)).toMatch(/120[,_ ]?000/);
  expect(String(error.message)).toMatch(/own time/i);
  expect(real).toBeLessThan(45_000);
});

test("on an unclocked page waitFor is waitForFunction: passes when true", async ({ page }) => {
  await page.setContent("<!doctype html><body>plain</body>");
  expect(isClocked(page)).toBe(false);
  await page.evaluate(() => { window.__ready = false; setTimeout(() => { window.__ready = true; }, 200); });
  await waitFor(page, () => window.__ready === true, undefined, { timeout: 10_000 });
  expect(await page.evaluate(() => window.__ready)).toBe(true);
});

test("on an unclocked page waitFor throws when the timeout passes", async ({ page }) => {
  await page.setContent("<!doctype html><body>plain</body>");
  await expect(waitFor(page, () => false, undefined, { timeout: 500 })).rejects.toThrow();
});

test("waitFor passes its arg to the condition", async ({ page }) => {
  await clockedPage(page);
  await page.evaluate(() => { window.__n = 0; setTimeout(() => { window.__n = 7; }, 300); });
  await waitFor(page, (want) => window.__n === want, 7);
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
  await page.evaluate(() => { window.__done = false; setTimeout(() => { window.__done = true; }, 600); });
  const started = Date.now();
  await waitFor(page, () => window.__done === true, undefined, { pace: 50 });
  expect(Date.now() - started).toBeGreaterThanOrEqual(200);
});
