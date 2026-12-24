import { expect, test } from "@playwright/test";
import { APP, SIGNED_IN, settle } from "./pocket-states.js";

/* Same app the fidelity gate photographs (playwright.config.js webServer). */

/*
 * ADMINISTRATION ON A PHONE (#1123, redesigned by #2131), in a real browser
 * at 390x844 with touch on. What the page says and does is proved in
 * tests/unit/administration-*-2131.test.mjs and web/tests/rig/
 * v19-administration-*-2131.spec.js. What stays here needs computed style or
 * geometry:
 *   · every text field is 16px (20px at extra-large), so iOS Safari does not
 *     zoom on focus
 *   · an opened person's actions fit at 360
 */
test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

/** @param {import("@playwright/test").Page} page */
async function open(page) {
  await page.goto(`${APP}/administration`, { waitUntil: "load" });
  await page.getByRole("button", { name: /^People/ }).click();
  await expect(page.getByRole("button", { name: /^Emma Harlow/ })).toBeVisible();
  await settle(page);
}

/*
 * A text field is 16px or more at the standard text size, so iOS Safari does
 * not zoom on focus (#1180), and it still scales with the larger steps (the
 * floor is max(16px, 1rem), not a pin): 1.25 x 16 = 20px at extra-large.
 */
/** @param {import("@playwright/test").Page} page @param {string} selector @param {string} size */
async function fieldSizesAt(page, selector, size) {
  await page.evaluate((step) => { document.documentElement.dataset.textSize = step; }, size);
  return page.locator(selector).evaluateAll((fields) => fields.map((field) => parseFloat(getComputedStyle(field).fontSize)));
}

test("every shared text field is 16px at standard text size, 20px at extra-large", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: "invite someone" }).click();
  await expect(page.getByLabel("Their email")).toBeVisible();
  const FIELDS = "form input:visible, form select:visible";
  const standard = await fieldSizesAt(page, FIELDS, "standard");
  expect(standard.length, "the form shows its fields").toBeGreaterThan(0);
  expect(standard.filter((px) => !(px >= 16)), `sizes at standard: ${standard}`).toEqual([]);
  const extra = await fieldSizesAt(page, FIELDS, "extra-large");
  expect(extra.filter((px) => !(px >= 20)), `sizes at extra-large: ${extra}`).toEqual([]);
});

test("settings' password field is 16px at standard text size, 20px at extra-large", async ({ page }) => {
  const sheet = SIGNED_IN.find((state) => state.route === "/settings" && state.state === "change-password-sheet");
  if (!sheet) throw new Error("pocket-states.js has no settings change-password-sheet state");
  await sheet.reach(page);
  const field = "#st-current, #st-new";
  const standard = await fieldSizesAt(page, field, "standard");
  expect(standard.length, "the sheet shows a password field").toBeGreaterThan(0);
  expect(standard.filter((px) => !(px >= 16)), `sizes at standard: ${standard}`).toEqual([]);
  expect((await fieldSizesAt(page, ".p-input", "standard")).filter((px) => !(px >= 16))).toEqual([]);
  const extra = await fieldSizesAt(page, field, "extra-large");
  expect(extra.filter((px) => !(px >= 20)), `sizes at extra-large: ${extra}`).toEqual([]);
});

/* The card is tightest at 360: every action must still sit wholly inside it. */
test.describe("at 360", () => {
  test.use({ viewport: { width: 360, height: 780 } });
  test("an opened person's actions fit their page", async ({ page }) => {
    await open(page);
    await page.getByRole("button", { name: /^Emma Harlow/ }).click();
    const card = page.getByRole("complementary", { name: "Emma Harlow" });
    for (const name of [/^Place in a system/, /^Send a new setup link/, /^Disable/]) {
      const box = await card.getByRole("button", { name }).boundingBox();
      expect(box, String(name)).not.toBeNull();
      expect((box?.x ?? 0) + (box?.width ?? 999), String(name)).toBeLessThanOrEqual(360);
      expect(box?.x ?? -1, String(name)).toBeGreaterThanOrEqual(0);
    }
  });
});
