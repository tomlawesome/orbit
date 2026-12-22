/*
 * Moving about the administration screen (#2131, owner decision 52): one
 * section at a time, each a page of its own on a phone, with the browser's
 * back button, a reload and the keyboard all keeping their place.
 */
import { expect, test } from "@playwright/test";

import { APP } from "./a11y-support.js";
import { administration, back, focusIsIn, focusIsKept, heading, onPhone, open, opener, openPerson, SCENES, sections } from "./administration-support.js";

const SECTIONS = ["People", "Systems", "Mail", "Documents", "This Orbit"];

test("shows one section at a time", async ({ page }, testInfo) => {
  await administration(page);
  if (onPhone(testInfo)) for (const title of SECTIONS) await expect(heading(page, title)).toHaveCount(0);
  else await expect(heading(page, "People")).toBeVisible();
  for (const title of ["Mail", "This Orbit", "People", "Documents", "Systems"]) {
    await open(page, title);
    for (const other of SECTIONS.filter((one) => one !== title)) await expect(heading(page, other)).toBeHidden();
    if (onPhone(testInfo)) {
      await expect(sections(page)).toBeHidden();
      await back(page).click();
      await expect(heading(page, title)).toBeHidden();
    } else await expect(opener(page, title)).toHaveAttribute("aria-current", /true|page/);
  }
});

test("a long version on a phone wraps inside the list instead of widening the page", async ({ page }, testInfo) => {
  test.skip(!onPhone(testInfo), "the list of sections is a phone's own page");
  /* The width the fault showed at. Measured against 390, not window.innerWidth: a phone's layout viewport widens to a page that overflows. */
  await page.setViewportSize({ width: 390, height: 844 });
  await administration(page);
  const version = "0.3.13-dev+ee8041ace";
  await page.route(`${APP}/api/admin/health`, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    return route.fulfill({ response, json: { ...body, health: { ...body.health, build: { ...body.health.build, version } } } });
  });
  await page.reload();
  const row = sections(page).getByRole("button", { name: /^This Orbit/ });
  const said = row.locator(".ad-t > span");
  await expect(said).toHaveText(`All services running. Version ${version}`);
  const fit = await page.evaluate(() => {
    const line = document.querySelector("#ad-nav-orbit .ad-t > span");
    const box = line?.getBoundingClientRect();
    const range = document.createRange();
    if (line) range.selectNodeContents(line);
    const text = range.getBoundingClientRect();
    return {
      wide: document.documentElement.scrollWidth,
      right: box?.right ?? Infinity, textRight: text.right, cut: line ? line.scrollWidth > line.clientWidth : true,
    };
  });
  expect(fit.wide, "the page is no wider than the screen").toBeLessThanOrEqual(390);
  expect(fit.right, "the line ends inside the screen").toBeLessThanOrEqual(390);
  expect(fit.textRight, "no word runs past the screen").toBeLessThanOrEqual(390);
  expect(fit.cut, "the line is wrapped, not cut off").toBe(false);
});

test("a reload keeps you in the section", async ({ page }) => {
  await administration(page);
  await open(page, "Documents");
  await page.reload();
  await expect(heading(page, "Documents")).toBeVisible();
  await expect(heading(page, "People")).toBeHidden();
});

test("leaving and coming back with the browser's back button keeps you in the section", async ({ page }) => {
  await administration(page);
  await open(page, "Mail");
  await page.goto(`${APP}/settings`);
  await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
  await page.goBack();
  await expect(heading(page, "Mail")).toBeVisible();
});

test("on a phone the browser's back button leaves the person, then the section, then nothing more", async ({ page }, testInfo) => {
  test.skip(!onPhone(testInfo), "each section is a page of its own on a phone only");
  await administration(page);
  await open(page, "People");
  const card = await openPerson(page, "Emma Harlow");
  await page.goBack();
  await expect(card).toBeHidden();
  await expect(heading(page, "People")).toBeVisible();
  await page.goBack();
  await expect(heading(page, "People")).toBeHidden();
  await expect(sections(page)).toBeVisible();
  expect(new URL(page.url()).pathname).toBe("/administration");
});

test("on a phone the page's own way back does not pile up in the browser's", async ({ page }, testInfo) => {
  test.skip(!onPhone(testInfo), "each section is a page of its own on a phone only");
  await page.goto(`${APP}/settings`);
  await administration(page);
  for (const title of ["Mail", "People", "Documents"]) {
    await open(page, title);
    await back(page).click();
    await expect(sections(page)).toBeVisible();
  }
  await page.goBack();
  await expect(heading(page, "Documents"), "back from the list does not reopen a section already left").toBeHidden();
});

test("an address that names Mail opens Mail", async ({ page }, testInfo) => {
  await administration(page, {}, { at: "#mail" });
  await expect(heading(page, "Mail")).toBeVisible();
  await expect(page.getByRole("button", { name: "test this mailbox" })).toBeVisible();
  /* The nine cards stood together, so Mail was on show whatever the address said. */
  for (const other of SECTIONS.filter((one) => one !== "Mail")) await expect(heading(page, other)).toBeHidden();
  await expect(onPhone(testInfo) ? back(page) : opener(page, "Mail")).toBeVisible();
});

test("the keyboard is not lost when a section opens or closes", async ({ page }, testInfo) => {
  await administration(page);
  await opener(page, "Mail").focus();
  await page.keyboard.press("Enter");
  await expect(heading(page, "Mail")).toBeVisible();
  await focusIsKept(page);
  if (!onPhone(testInfo)) return;
  await back(page).focus();
  await page.keyboard.press("Enter");
  await expect(opener(page, "Mail")).toBeFocused();
});

test("the keyboard follows a person opened and closed", async ({ page }, testInfo) => {
  await administration(page);
  if (onPhone(testInfo)) await open(page, "People");
  const row = page.getByRole("button", { name: /^Emma Harlow/ });
  await row.focus();
  await page.keyboard.press("Enter");
  const card = page.getByRole("complementary", { name: "Emma Harlow" });
  await expect(card).toBeVisible();
  await focusIsKept(page);
  const close = onPhone(testInfo) ? page.getByRole("button", { name: "‹ People" }) : card.getByRole("button", { name: "Close" });
  await close.focus();
  await page.keyboard.press("Enter");
  await expect(card).toBeHidden();
  await expect(row).toBeFocused();
});

test("a problem's button takes the keyboard to the section it opens", async ({ page }) => {
  await administration(page, SCENES.trouble);
  await page.getByRole("region", { name: "Needs you" }).getByRole("button", { name: "see mail" }).press("Enter");
  await expect(heading(page, "Mail")).toBeVisible();
  await focusIsIn(page.getByRole("region").or(page.getByRole("main")).filter({ has: heading(page, "Mail") }).last());
});

test("the page never scrolls sideways", async ({ page }, testInfo) => {
  await administration(page, SCENES.trouble);
  for (const title of SECTIONS) {
    await open(page, title);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), title).toBeLessThanOrEqual(0);
    if (onPhone(testInfo)) await back(page).click();
  }
});
