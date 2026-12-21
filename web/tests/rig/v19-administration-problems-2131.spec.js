/*
 * What needs the administrator, in a real browser (#2131, owner decision 52).
 * Every row's words are tests/unit/administration-problems-2131.test.mjs;
 * here, that the block is what a person sees and can work with the keyboard.
 */
import { expect, test } from "@playwright/test";

import { administration, back, heading, onPhone, open, opener, SCENES } from "./administration-support.js";

/** @param {import("@playwright/test").Page} page */
const needs = (page) => page.getByRole("region", { name: "Needs you" });

test("three things wrong: counted, listed in order, and marked on their sections", async ({ page }, testInfo) => {
  await administration(page, SCENES.trouble);
  await expect(page.getByText("Three things need you")).toBeVisible();
  const rows = needs(page).locator("[data-severity]");
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText("Orbit can’t send mail");
  await expect(rows.nth(1)).toContainText("A document couldn’t be read");
  await expect(rows.nth(2)).toContainText("No recovery bundle saved");
  expect(await rows.evaluateAll((all) => all.map((row) => row.getAttribute("data-severity")))).toEqual(["bad", "bad", "warn"]);
  if (onPhone(testInfo)) await expect(opener(page, "Mail")).toContainText("Not sending since 09:40");
  else await expect(opener(page, "Mail").getByRole("img", { name: "needs you" })).toBeVisible();
});

test("red and amber are not the same colour", async ({ page }) => {
  await administration(page, SCENES.trouble);
  await expect(needs(page).locator("[data-severity]")).toHaveCount(3);
  const inks = await needs(page).locator("[data-severity]").evaluateAll((rows) => rows.map((row) => {
    const seen = [row, ...row.querySelectorAll("*")].flatMap((el) => [getComputedStyle(el), getComputedStyle(el, "::before")])
      .map((style) => `${style.backgroundColor} ${style.borderLeftColor} ${style.color} ${style.fill}`);
    return [...new Set(seen)].sort().join("|");
  }));
  expect(inks[0]).not.toBe(inks[2]);
});

test("hiding the recovery bundle's row asks once more, and leaves the keyboard somewhere", async ({ page }) => {
  const orbit = await administration(page, SCENES.bundle);
  await needs(page).getByRole("button", { name: "hide", exact: true }).press("Enter");
  await expect(needs(page)).toContainText("Hide this until the next key change?");
  expect(orbit.sent).toEqual([]);
  await needs(page).getByRole("button", { name: "hide it" }).press("Enter");
  await expect(needs(page)).toBeHidden();
  await expect(page.getByText("Everything is working")).toBeVisible();
  expect(orbit.wrote("PUT /api/preferences")).toHaveLength(1);
  await expect.poll(() => page.evaluate(() => document.activeElement !== document.body)).toBe(true);
  await page.reload();
  await expect(page.getByText("Everything is working")).toBeVisible();
  await expect(needs(page)).toBeHidden();
});

test("the repairs open and close in place", async ({ page }) => {
  await administration(page, SCENES.damaged);
  await needs(page).getByRole("button", { name: "how to repair them" }).click();
  await expect(needs(page).getByText("type it again and save")).toBeVisible();
  await needs(page).getByRole("button", { name: "close" }).click();
  await expect(needs(page).getByText("type it again and save")).toBeHidden();
});

test("a failed read says so in its own place, and again after a second failure", async ({ page }, testInfo) => {
  const orbit = await administration(page, {}, { before: (one) => one.fails("users", "sending") });
  if (onPhone(testInfo)) await expect(needs(page)).toContainText("Two parts of this page couldn’t be read");
  if (onPhone(testInfo)) await open(page, "People");
  await expect(page.getByText("People can’t be shown")).toBeVisible();
  await page.getByRole("button", { name: "try again" }).click();
  await expect(page.getByText("Tried again, still no answer")).toBeVisible();
  orbit.recovers();
  await page.getByRole("button", { name: "try again" }).click();
  await expect(page.getByRole("button", { name: /^Emma Harlow/ })).toBeVisible();
  if (onPhone(testInfo)) await back(page).click();
  await expect(page.getByText("Everything is working")).toBeVisible();
});

test("a problem isn't repeated on the page that shows it", async ({ page }, testInfo) => {
  await administration(page, SCENES.sending);
  await expect(needs(page)).toContainText("Sending isn’t set up");
  await needs(page).getByRole("button", { name: "set up mail" }).click();
  await expect(heading(page, "Mail")).toBeVisible();
  await expect(needs(page)).toBeHidden();
  if (onPhone(testInfo)) await back(page).click();
  else await open(page, "Systems");
  await expect(needs(page)).toContainText("Sending isn’t set up");
});
