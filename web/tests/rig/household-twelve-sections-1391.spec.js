import { expect, test } from "@playwright/test";

import { APP, onPhone, settle, signedIn } from "./a11y-support.js";
import { useFixtureScenes } from "../fidelity/pocket-states.js";

/*
 * THE TWELVE-SECTION LIMIT, AS A PERSON SEES IT (#1391, ruling note 72835
 * section 5 item 4): with twelve sections the editor reads "12 of 12" and its
 * "add a section" button is disabled, on the desk and on the phone; at eleven
 * the button is still enabled. tests/unit/section-limit.test.mjs only reads the
 * svelte source; this looks at the rendered page.
 *
 * The fixture holds the four default sections. The test saves the rest the way
 * a member's save would (a `sections.replace` command) and the fixture app keeps
 * them for this browser (the `keep-saves` scene), before the page loads.
 * Nothing in the default fixture data changes.
 */
test.use({ baseURL: APP });

const HOUSEHOLD = "/household/hh-harlow-1";
const ICONS = ["hook", "kite", "ladle", "cross", "bow", "wedge", "belt", "calendar"]; // from sectionIcons in src/lib/domain.ts

/**
 * Harlow Home with exactly `total` sections.
 * @param {import("@playwright/test").Page} page @param {number} total
 */
async function withSections(page, total) {
  await useFixtureScenes(page, "keep-saves");
  const read = await page.request.get(`${APP}/api/workspace`);
  const { workspace } = await read.json();
  const sections = workspace.households.find((/** @type {{ id: string }} */ one) => one.id === "hh-harlow-1").sections;
  const extra = Array.from({ length: total - sections.length }, (_, index) => ({
    id: `s-extra-${index + 1}`, name: `Extra ${index + 1}`, icon: ICONS[index % ICONS.length], accent: "coral", visible: true,
  }));
  const saved = await page.request.post(`${APP}/api/workspace/commands`, {
    data: { type: "sections.replace", householdId: "hh-harlow-1", sections: [...sections, ...extra] },
  });
  expect(saved.ok()).toBe(true);
}

/** The household page, settled. @param {import("@playwright/test").Page} page @param {import("@playwright/test").TestInfo} testInfo */
async function open(page, testInfo) {
  if (onPhone(testInfo)) return signedIn(HOUSEHOLD, "rest")(page);
  await page.goto(HOUSEHOLD);
  await page.locator(".sec").first().waitFor();
  await settle(page);
}

/** The count and the add button, desk or phone. @param {import("@playwright/test").Page} page @param {import("@playwright/test").TestInfo} testInfo */
function editor(page, testInfo) {
  const phone = onPhone(testInfo);
  return {
    count: phone ? page.locator("#hh-sections-head") : page.locator(".c-sections .count"),
    add: phone
      ? page.locator("[data-hh=sections]").getByRole("button", { name: /add a section/ })
      : page.locator(".c-sections").getByRole("button", { name: /add a section/ }),
  };
}

test("at twelve sections the count reads 12 of 12 and add is disabled", async ({ page }, testInfo) => {
  await withSections(page, 12);
  await open(page, testInfo);
  const { count, add } = editor(page, testInfo);
  await expect(count).toContainText("12 of 12");
  await expect(add).toBeDisabled();
});

test("at eleven sections add is still enabled", async ({ page }, testInfo) => {
  await withSections(page, 11);
  await open(page, testInfo);
  const { count, add } = editor(page, testInfo);
  await expect(count).toContainText("11 of 12");
  await expect(add).toBeEnabled();
});
