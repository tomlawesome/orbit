import { expect, test } from "@playwright/test";

import { APP } from "../fidelity/pocket-states.js";
import { door, onPhone, signedIn } from "./a11y-support.js";

/** @typedef {import("@playwright/test").Page} Page */

/*
 * #1964 step 4: the product says when a surface is ready, so a spec waits on
 * the marker rather than on time.
 *   - the sign-in card's wrapper (.ringcard) wears data-card-ready="<card>"
 *     once the card shown is mounted, naming it, and follows the card;
 *   - the pocket sheet's panel (.p-sheet-panel) and the item drawer wear
 *     data-settled once their opening motion has finished (at once under
 *     reduced motion), and lose it when they close.
 * The rig's default is reduced motion; the motion runs opt back in.
 */
test.use({ baseURL: APP });

const CARD = ".ringcard";
/* the due-date sheet's panel, by its name: other sheets stand in the page too */
const DUE_SHEET = ".p-sheet-panel[aria-labelledby]";
const OPEN_ROW = ".pocket .pk-below [data-row][data-open]";
/* the drawer lives inside its open row; whichever element of it wears the marker */
const DRAWER_MARK = ".pocket .pk-below [data-row] [data-settled]";

test.describe("the sign-in card says which card is ready", () => {
  test("a sign-in card names itself", async ({ page }) => {
    await door("login", "local-card")(page);
    await expect(page.locator(CARD)).toHaveAttribute("data-card-ready", "signin");
  });

  test("the claim card names itself, and the marker follows it to the create card", async ({ page }) => {
    await door("login", "claim-code")(page);
    await expect(page.locator(CARD)).toHaveAttribute("data-card-ready", "claim");
    await page.route("**/api/auth/bootstrap/claim", (route) => route.fulfill({
      status: 200, contentType: "application/json", body: JSON.stringify({ claimed: false, methods: { local: true, oidc: true } }),
    }));
    await page.fill("#claimcode", "ABCD-EFGH-2345");
    await page.locator("#claimbtn").click();
    await expect(page.locator("#idname")).toBeVisible();
    await expect(page.locator(CARD)).toHaveAttribute("data-card-ready", "create");
  });

  test("the create card reached directly names itself", async ({ page }) => {
    await door("login", "first-administrator")(page);
    await expect(page.locator(CARD)).toHaveAttribute("data-card-ready", "create");
  });
});

/** Opens the phone's due-date sheet on /create and answers its panel, unsettled or not. @param {Page} page */
async function openDueSheet(page) {
  await page.goto(`${APP}/create`, { waitUntil: "load" });
  await page.getByRole("textbox", { name: "name", exact: true }).fill("Readiness proving");
  await page.locator('[id$="-due"]').click();
  const sheet = page.getByRole("dialog", { name: /^Choose due date/i });
  await expect(sheet).toBeVisible();
  return sheet;
}

/** Opens the first manifest row of pocket home (its drawer) with a tap. @param {Page} page */
async function openDrawer(page) {
  await signedIn("/home", "rest")(page);
  const face = page.locator(".pocket .pk-below [data-row] [data-row-face]").first();
  await face.click();
  await expect(page.locator(OPEN_ROW)).toHaveCount(1);
  return face;
}

for (const motion of /** @type {const} */ (["reduce", "no-preference"])) {
  test.describe(`readiness markers under ${motion === "reduce" ? "reduced" : "full"} motion`, () => {
    test.use({ reducedMotion: motion });
    test.beforeEach(() => {
      test.skip(!onPhone(test.info()), "the pocket's sheet and drawer; the desk has neither");
    });

    test("the sheet is settled once opened, and not after it closes", async ({ page }) => {
      const sheet = await openDueSheet(page);
      /* the first look, right after opening: with motion on the panel is still rising */
      if (motion === "no-preference") await expect(sheet).not.toHaveAttribute("data-settled", /.*/);
      await expect(sheet).toHaveAttribute("data-settled", /.*/);
      await page.keyboard.press("Escape");
      await expect(sheet).toHaveCount(0);
      await expect(page.locator(`${DUE_SHEET}[data-settled]`)).toHaveCount(0);
    });

    test("the item drawer is settled once opened, and not after it closes", async ({ page }) => {
      const face = await openDrawer(page);
      const mark = page.locator(DRAWER_MARK);
      if (motion === "no-preference") await expect(mark).toHaveCount(0);
      await expect(mark).toHaveCount(1);
      await face.click();
      await expect(page.locator(OPEN_ROW)).toHaveCount(0);
      await expect(mark).toHaveCount(0);
    });
  });
}
