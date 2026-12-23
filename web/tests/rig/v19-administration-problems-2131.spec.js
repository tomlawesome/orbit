/*
 * What needs the administrator, in a real browser (#2131, owner decision 52).
 * Every row's words are tests/unit/administration-problems-2131.test.mjs;
 * here, that the block is what a person sees and can work with the keyboard.
 */
import { expect, test } from "@playwright/test";

import { administration, back, heading, onPhone, open, opener, openPerson, PASSWORD, SCENES } from "./administration-support.js";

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

/** How much of what is behind a box its own ground hides, 0 to 1. @param {import("@playwright/test").Locator} box */
const groundOf = (box) => box.evaluate((el) => {
  const { backgroundColor, opacity } = getComputedStyle(el);
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const ink = /** @type {CanvasRenderingContext2D} */ (canvas.getContext("2d"));
  ink.fillStyle = backgroundColor;
  ink.fillRect(0, 0, 1, 1);
  return { hides: ink.getImageData(0, 0, 1, 1).data[3] / 255 * Number(opacity), backgroundColor };
});

for (const theme of ["afterdark", "clouds"]) {
  for (const [severity, scene] of /** @type {const} */ ([["bad", SCENES.trouble], ["warn", SCENES.bundle]])) {
    test(`${theme}: the ${severity === "bad" ? "red" : "amber"} box is solid, so the drawing behind never shows through its words`, async ({ page }) => {
      await page.addInitScript((id) => localStorage.setItem("orbit-theme", id), theme);
      await administration(page, scene);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await expect(needs(page).locator("[data-severity]").first()).toHaveAttribute("data-severity", severity);
      const { hides, backgroundColor } = await groundOf(needs(page));
      expect(hides, backgroundColor).toBe(1);
    });
  }
}

/**
 * The colour of the small round mark nearest these words: the first one found
 * in the words' own element, or in the closest thing around them that has one.
 * @param {import("@playwright/test").Locator} words
 */
const markBy = (words) => words.first().evaluate((el) => {
  for (let at = /** @type {Element | null} */ (el); at && at.tagName !== "MAIN"; at = at.parentElement) {
    const dot = [...at.querySelectorAll("*")].find((one) => {
      const box = one.getBoundingClientRect();
      return box.width > 0 && box.width <= 14 && box.height <= 14 && !["transparent", "rgba(0, 0, 0, 0)"].includes(getComputedStyle(one).backgroundColor);
    });
    if (dot) return getComputedStyle(dot).backgroundColor;
  }
  return "no mark";
});
const DOWN = { state: "down" }, WARNING = { state: "warn", lastErrorAt: "2026-12-21T10:30:00.000Z" };

test("a service that is down is red, one with a warning amber, and a healthy one neither", async ({ page }) => {
  await administration(page, { unwell: { "virus-scanner": DOWN, "document-parser": WARNING } });
  await open(page, "This Orbit");
  const main = page.getByRole("main");
  const [down, warning, healthy] = [await markBy(main.getByText("unreachable")), await markBy(main.getByText(/^retrying/i)), await markBy(main.getByText("Database", { exact: true }))];
  expect(new Set([down, warning, healthy, "no mark"]).size, `${down} ${warning} ${healthy}`).toBe(4);
  await administration(page, SCENES.trouble);
  expect(await markBy(needs(page).getByText("Orbit can’t send mail"))).toBe(down);
  expect(await markBy(needs(page).getByText("No recovery bundle saved"))).toBe(warning);
});

test("a paused mailbox is amber, not red", async ({ page }) => {
  const orbit = await administration(page, SCENES.bundle);
  const amber = await markBy(needs(page).getByText("No recovery bundle saved"));
  orbit.state.mailbox.enabled = false;
  await page.reload();
  await open(page, "Mail");
  expect(await markBy(page.getByText("Paused. Mail is waiting in the mailbox."))).toBe(amber);
});

test("a setup link whose email was refused is a red line", async ({ page }) => {
  await administration(page, { ...SCENES.trouble, sendError: "smtp_rejected" });
  const red = await markBy(needs(page).getByText("Orbit can’t send mail"));
  const card = await openPerson(page, "Emma Harlow");
  await card.getByRole("button", { name: /^Send a new setup link/ }).click();
  await card.getByLabel("Your password").fill(PASSWORD);
  await card.getByRole("button", { name: "send the link" }).click();
  const line = card.getByText(/mail server refused the message/i);
  await expect(line).toBeVisible();
  await expect(card.getByRole("button", { name: "send again" })).toBeVisible();
  expect([await line.evaluate((el) => getComputedStyle(el).color), await markBy(line)]).toContain(red);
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
