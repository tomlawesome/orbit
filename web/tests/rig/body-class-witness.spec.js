import { expect, test } from "@playwright/test";

import { bodyClassAdds, bodyClassOrder, bodyClassSeen, bodyClassesTogether, witnessBodyClasses } from "../../../tests/e2e/support/arrival";

/*
 * #1962: `witnessBodyClasses` must see every state <body> wears. A class put
 * ON and taken OFF inside one task (one synchronous script run) reached the
 * observer as a single batch whose current class list no longer held it, so it
 * was never recorded. The helper has to read each mutation record's oldValue
 * in order. The control (two tasks) passes with either reading.
 */

/** @param {import("@playwright/test").Page} page */
async function openWitnessed(page) {
  await witnessBodyClasses(page);
  /* A real navigation, not setContent: that swaps <body> out from under the observer. */
  await page.goto("data:text/html,<body></body>");
  expect(await page.evaluate(() => Boolean(window.__orbitBodyClasses))).toBe(true);
}

test("a class put on and off in one task is still seen (#1962)", async ({ page }) => {
  await openWitnessed(page);
  await page.evaluate(() => {
    document.body.classList.add("blink");
    document.body.classList.remove("blink");
  });
  await page.evaluate(() => new Promise((done) => setTimeout(done, 50)));
  expect(await bodyClassSeen(page, "blink")).toBe(true);
  expect(await bodyClassAdds(page, "blink")).toBe(1);
});

test("a class put on and off in separate tasks is seen once (#1962 control)", async ({ page }) => {
  await openWitnessed(page);
  await page.evaluate(() => document.body.classList.add("blink"));
  await page.evaluate(() => new Promise((done) => setTimeout(done, 50)));
  await page.evaluate(() => document.body.classList.remove("blink"));
  await page.evaluate(() => new Promise((done) => setTimeout(done, 50)));
  expect(await bodyClassSeen(page, "blink")).toBe(true);
  expect(await bodyClassAdds(page, "blink")).toBe(1);
});

test("one task's overlapping classes are replayed in order (#1962)", async ({ page }) => {
  await openWitnessed(page);
  await page.evaluate(() => {
    document.body.classList.add("a");
    document.body.classList.add("b");
    document.body.classList.remove("a");
    document.body.classList.remove("b");
  });
  await page.evaluate(() => new Promise((done) => setTimeout(done, 50)));
  expect(await bodyClassesTogether(page, "a", "b")).toBe(true);
  const order = await bodyClassOrder(page);
  expect(order.indexOf("a")).toBeGreaterThanOrEqual(0);
  expect(order.indexOf("a")).toBeLessThan(order.indexOf("b"));
});

test("a class put on twice in one task counts twice (#1962)", async ({ page }) => {
  await openWitnessed(page);
  await page.evaluate(() => {
    document.body.classList.add("c");
    document.body.classList.remove("c");
    document.body.classList.add("c");
    document.body.classList.remove("c");
  });
  await page.evaluate(() => new Promise((done) => setTimeout(done, 50)));
  expect(await bodyClassAdds(page, "c")).toBe(2);
});
