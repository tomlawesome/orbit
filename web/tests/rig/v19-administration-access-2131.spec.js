/*
 * Whether everybody can use the administration screen (#2131): axe in every
 * theme over every section with its forms open, the size of what a thumb has
 * to hit, a visible focus mark, and nothing moving for whoever asked for
 * stillness. The older whole-app sweeps only see the page as it opens.
 */
import { readFileSync } from "node:fs";

import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

import { withDecorationHidden } from "./a11y-support.js";
import { administration, back, heading, onPhone, open, openPerson, SCENES } from "./administration-support.js";

/** @typedef {import("@playwright/test").Page} Page */

/** @param {Page} page @param {string} where */
async function axe(page, where) {
  const results = await withDecorationHidden(page, () => new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze());
  expect(results.violations.map((one) => `${one.id}: ${one.nodes.map((node) => node.html).join(" ")}`), where).toEqual([]);
}

/** Where the walk stops: a scene, and how to reach the state. @type {[string, any, (page: Page) => Promise<void>][]} */
const STOPS = [
  ["the front, with three things wrong", SCENES.trouble, (page) => expect(page.getByText("Three things need you").first()).toBeVisible()],
  ["the front, with repairs open", SCENES.damaged, (page) => page.getByRole("button", { name: "how to repair them" }).click()],
  ["a person, with a form open", {}, async (page) => (await openPerson(page, "Emma Harlow")).getByRole("button", { name: /^Change address/ }).click()],
  ["a person, being asked to disable", {}, async (page) => (await openPerson(page, "Emma Harlow")).getByRole("button", { name: /^Disable/ }).click()],
  ["the old provider's question", SCENES.provider, async (page) => {
    if (!(await heading(page, "People").isVisible())) await open(page, "People");
    await page.getByRole("button", { name: "remove links…" }).click();
  }],
  ["the invitation, with sending not set up", SCENES.mailnew, async (page) => {
    if (!(await heading(page, "People").isVisible())) await open(page, "People");
    await page.getByRole("button", { name: "invite someone" }).click();
  }],
  ["a system being deleted for good", SCENES.systems, async (page) => { await open(page, "Systems"); await page.getByRole("button", { name: /^delete now…/ }).click(); }],
  ["Mail, with everything unfolded", {}, async (page) => {
    await open(page, "Mail");
    await page.getByRole("button", { name: "More for the mailbox" }).click();
    await page.getByRole("button", { name: "Connection details" }).first().click();
    await page.getByRole("button", { name: "Connection details" }).last().click();
  }],
  ["the mailbox form", SCENES.mailnew, async (page) => {
    await open(page, "Mail");
    await page.getByRole("button", { name: "set up the mailbox" }).click();
    await page.getByRole("button", { name: "More settings, already filled in" }).click();
  }],
  ["Documents, with a limit open", SCENES.trouble, async (page) => { await open(page, "Documents"); await page.getByRole("button", { name: "change exports kept" }).click(); }],
  ["This Orbit, setting the contact", {}, async (page) => { await open(page, "This Orbit"); await page.getByRole("button", { name: "set public contact" }).click(); }],
];

/* Every theme on the roster, each read before first paint from localStorage (app.html). */
const ROSTER = readFileSync(new URL("../../src/lib/theme.js", import.meta.url), "utf8");
const THEMES = [...ROSTER.matchAll(/\bid: "([\w-]+)"/g)].map((match) => match[1]);
const DEFAULT_THEME = /export const DEFAULT_THEME = "([\w-]+)";/.exec(ROSTER)?.[1];
if (THEMES.length < 2 || !DEFAULT_THEME) throw new Error("could not read the theme roster from web/src/lib/theme.js");

for (const theme of THEMES) {
  for (const [name, scene, reach] of STOPS) {
    test(`${theme}: ${name} has no automated WCAG A/AA violations`, async ({ page }, testInfo) => {
      test.skip(onPhone(testInfo) && theme !== DEFAULT_THEME, "other themes are checked at one size; the desk project runs them (owner, 2026-10-14)");
      await page.addInitScript((id) => localStorage.setItem("orbit-theme", id), theme);
      await administration(page, scene);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await reach(page);
      await axe(page, name);
    });
  }
}

for (const [name, scene, reach] of STOPS) {
  test(`on a phone everything to press is big enough: ${name}`, async ({ page }, testInfo) => {
    test.skip(!onPhone(testInfo), "the 44px floor is the phone's");
    await administration(page, scene);
    await reach(page);
    const small = await page.getByRole("main").locator("button, a[href], input, select").evaluateAll((all) => all
      /* A link inside a sentence is as tall as its line (WCAG 2.5.8's own exception). */
      .filter((el) => el.getClientRects().length > 0 && !(el.closest("p") && getComputedStyle(el).display.startsWith("inline")))
      .map((el) => ({ name: (el.getAttribute("aria-label") ?? el.textContent ?? "").trim().slice(0, 40) || el.tagName, height: el.getBoundingClientRect().height, width: el.getBoundingClientRect().width }))
      .filter((box) => box.height < 44 || box.width < 44));
    expect(small).toEqual([]);
  });
}

test("the keyboard's place can be seen on every control it reaches", async ({ page }, testInfo) => {
  await administration(page, SCENES.trouble);
  if (onPhone(testInfo)) { await open(page, "People"); await back(page).click(); }
  await page.getByRole("button", { name: "see mail" }).focus();
  for (let step = 0; step < 8; step += 1) {
    await page.keyboard.press("Tab");
    const mark = await page.evaluate(() => {
      const at = document.activeElement;
      if (!at || at === document.body) return null;
      const style = getComputedStyle(at);
      return { name: at.textContent?.trim().slice(0, 40), shown: at.matches(":focus-visible") && ((style.outlineStyle !== "none" && parseFloat(style.outlineWidth) > 0) || style.boxShadow !== "none") };
    });
    if (mark) expect(mark.shown, mark.name).toBe(true);
  }
});

test("nothing moves when a section or a fold opens, for whoever asked for stillness", async ({ page }) => {
  await administration(page);
  await open(page, "Mail");
  await page.getByRole("button", { name: "More for the mailbox" }).click();
  await expect(page.getByRole("button", { name: /^Fetch now/ })).toBeVisible();
  const moving = await page.getByRole("main").evaluate((main) => main.getAnimations({ subtree: true })
    .filter((one) => one.playState === "running").map((one) => /** @type {any} */ (one.effect)?.target?.className ?? "?"));
  expect(moving).toEqual([]);
});
