import { expect, test } from "@playwright/test";

import { APP, RIG_EXPECT_MS, RIG_TEST_MS, onPhone, signedIn } from "./a11y-support.js";
import { useFixtureScenes } from "../fidelity/pocket-states.js";

/*
 * #1508 (ruling note 72833, section 6 item 9): the "No recovery bundle
 * exported" line, on the desk and on the phone.
 *
 * No bundle recorded: the state `/administration any-dialect` already answers
 * GET /api/admin/recovery-bundle with exported:false (stageAdministration), so
 * the fixture household keeps its bundle on record by default and the pixel
 * baseline is untouched. The `keep-saves` scene makes the fixture app hold the
 * dismissal (PUT /api/preferences, then GET /api/auth/session) so a reload can
 * show it is still gone.
 *
 * Both layouts are in the document and CSS chooses, so "the other layout also
 * shows no line" is checked by counting the line in the whole document, hidden
 * or not.
 */
test.use({ baseURL: APP });
test.describe.configure({ timeout: RIG_TEST_MS });
test.use({ actionTimeout: RIG_EXPECT_MS });

const HEADING = "No recovery bundle exported";
const ONE_LINE = "Without one, a lost encryption key takes every document and every encrypted detail with it, for good.";

test("the line shows on load, two taps dismiss it, and a reload keeps it gone", async ({ page }, testInfo) => {
  const phone = onPhone(testInfo);
  expect.configure({ timeout: RIG_EXPECT_MS });
  await page.clock.install();
  await useFixtureScenes(page, "keep-saves");
  await signedIn("/administration", "any-dialect")(page);

  const deskLine = page.locator(".warncard");
  const phoneAlert = page.locator("[data-ad=alerts] > .ad-alert", { hasText: HEADING });
  const shown = phone ? phoneAlert : deskLine;
  const other = phone ? deskLine : phoneAlert;

  /* On load: visible, at the top, with the one sentence. */
  await expect(shown).toBeVisible();
  await expect(shown).toContainText(ONE_LINE);
  if (phone) {
    await expect(page.locator("[data-ad=alerts] > .ad-alert").first()).toContainText(HEADING);
  } else {
    await expect(page.locator(".page .grid").locator("> *").first()).toHaveClass(/warncard/u);
  }
  /* The other layout's copy is not on show. */
  await expect(other.first()).toBeHidden();

  /* The preference call carries the dismissal; the fixture app answers it. */
  const put = page.waitForRequest((request) => request.url().endsWith("/api/preferences") && request.method() === "PUT");

  if (phone) {
    await phoneAlert.getByRole("button", { name: "what to do", exact: true }).click();
    const sheet = page.getByRole("dialog").filter({ hasText: HEADING });
    await expect(sheet).toBeVisible();
    const arm = sheet.locator("button.arm").filter({ hasText: "dismiss" });
    const now = await page.evaluate(() => Date.now());
    await page.clock.pauseAt(now + 1_000);
    await arm.click();
    await expect(sheet.locator("button.arm")).toContainText("dismiss until the next key rotation");
    await sheet.locator("button.arm").click();
    await page.clock.resume();
  } else {
    const now = await page.evaluate(() => Date.now());
    await page.clock.pauseAt(now + 1_000);
    const dismiss = deskLine.getByRole("button", { name: /^dismiss/u });
    await dismiss.click();
    await expect(dismiss).toHaveText(/^dismiss until the next key rotation\b/u);
    await dismiss.click();
    await page.clock.resume();
  }

  const sent = (await put).postDataJSON();
  expect(Date.parse(sent.recoveryBundleWarningDismissedAt)).not.toBeNaN();

  /* Gone from both layouts, with no reload. */
  await expect(deskLine).toHaveCount(0);
  await expect(phoneAlert).toHaveCount(0);

  /* Reload: still gone from both. */
  await page.reload({ waitUntil: "load" });
  await expect(page.getByRole("heading", { name: "Administration" })).toBeVisible();
  await expect(deskLine).toHaveCount(0);
  await expect(phoneAlert).toHaveCount(0);
  await expect(page.getByText(HEADING)).toHaveCount(0);
});
