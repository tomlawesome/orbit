import { expect as baseExpect, test } from "@playwright/test";

import { APP } from "../fidelity/pocket-states.js";
import { onPhone, RIG_EXPECT_MS, RIG_TEST_MS, signedIn } from "./a11y-support.js";
import { guardedRoute } from "./workspace-writes.js";

const expect = baseExpect.configure({ timeout: RIG_EXPECT_MS });
test.describe.configure({ timeout: RIG_TEST_MS });

/** @typedef {import("@playwright/test").Page} Page */

/*
 * #1957: the desk People card disables and enables a person, on the same rows
 * and with the same guards and words as the phone (pocket.svelte `personActs`,
 * acts.svelte.js `setDisabled`). Written from the issue and the phone's rule
 * before the desk has the control. Desk only: the phone's own control is
 * covered by tests/unit/pocket-administration.test.mjs.
 *
 * The phone's rule: every row but your own offers it (also the primary
 * administrator's and other administrators'; the server refuses those and the
 * refusal is said); a disabled row offers "enable"; "disable" arms ("tap again
 * to disable {name}") and "enable" is one press; the words after are
 * "{name} is disabled · they can’t sign in" and "{name} can sign in again".
 *
 * The roster is this test's own answer to GET /api/admin/users, and its PATCH
 * changes what the next read answers, as the engine would.
 */

const PRIMARY_WORDS = "The primary administrator's account cannot be demoted or disabled.";

const roster = () => [
  { id: "u-fixture", displayName: "Ned Harlow", email: "ned@harlow.example", isInstanceAdmin: true, isPrimaryAdministrator: false, disabledAt: null },
  { id: "u-rob", displayName: "Rob Harlow", email: "rob@harlow.example", isInstanceAdmin: true, isPrimaryAdministrator: true, disabledAt: null },
  { id: "u-emma", displayName: "Emma Harlow", email: "emma@harlow.example", isInstanceAdmin: false, isPrimaryAdministrator: false, disabledAt: null },
  { id: "u-rose", displayName: "Rose Harlow", email: "rose@harlow.example", isInstanceAdmin: false, isPrimaryAdministrator: false, disabledAt: "2026-08-01T09:00:00.000Z" },
];

/**
 * Answers the roster read and the disable PATCH. A PATCH for the primary
 * administrator is refused with the server's words; any other lands.
 * @param {Page} page
 */
async function ownRoster(page) {
  const users = roster();
  /** @type {{ userId: string, disabled: boolean }[]} */
  const sent = [];
  const answer = () => ({ users, totalUsers: users.length, truncated: false });
  await page.route(`${APP}/api/admin/users`, guardedRoute(async (route) => {
    const method = route.request().method();
    if (method === "GET") return route.fulfill({ json: answer(), headers: { "cache-control": "no-store" } });
    if (method !== "PATCH") return route.fallback();
    const body = route.request().postDataJSON();
    sent.push(body);
    const person = users.find((one) => one.id === body.userId);
    if (person?.isPrimaryAdministrator) {
      return route.fulfill({ status: 403, json: { error: { code: "primary_administrator_protected", message: PRIMARY_WORDS } } });
    }
    if (person) person.disabledAt = body.disabled ? new Date().toISOString() : null;
    return route.fulfill({ json: answer() });
  }));
  return { sent };
}

/** @param {Page} page @param {string} name */
const deskRow = (page, name) => page.locator(".person").filter({ hasText: name });
/** @param {Page} page @param {string} name */
const disableButton = (page, name) => page.getByRole("button", { name: `Disable ${name}`, exact: true });
/** @param {Page} page @param {string} name */
const armedButton = (page, name) => page.getByRole("button", { name: `tap again to disable ${name}`, exact: true });
/** @param {Page} page @param {string} name */
const enableButton = (page, name) => page.getByRole("button", { name: `Enable ${name}`, exact: true });

test.beforeEach(({}, testInfo) => {
  test.skip(onPhone(testInfo), "the desk's control; the phone's is pocket-administration.test.mjs");
});

test("the desk disables a person with an armed second press, then enables them again, in the phone's words", async ({ page }) => {
  const { sent } = await ownRoster(page);
  await signedIn("/administration", "any-dialect")(page);

  const emma = deskRow(page, "Emma Harlow");
  await expect(emma).toBeVisible();
  await expect(disableButton(page, "Emma Harlow")).toHaveText("disable");

  /* The first press only arms: the word changes and nothing is sent. */
  await disableButton(page, "Emma Harlow").click();
  await expect(armedButton(page, "Emma Harlow")).toBeVisible();
  expect(sent, "arming sends nothing").toEqual([]);

  await armedButton(page, "Emma Harlow").click();
  await expect.poll(() => sent).toEqual([{ userId: "u-emma", disabled: true }]);
  await expect(page.getByText("Emma Harlow is disabled · they can’t sign in")).toBeVisible();
  await expect(emma, "the row says it is disabled").toContainText(/disabled/);
  await expect(enableButton(page, "Emma Harlow")).toHaveText("enable");
  await expect(disableButton(page, "Emma Harlow")).toHaveCount(0);

  /* Enable is one press. */
  await enableButton(page, "Emma Harlow").click();
  await expect.poll(() => sent).toEqual([{ userId: "u-emma", disabled: true }, { userId: "u-emma", disabled: false }]);
  await expect(page.getByText("Emma Harlow can sign in again")).toBeVisible();
  await expect(disableButton(page, "Emma Harlow")).toHaveText("disable");
  await expect(enableButton(page, "Emma Harlow")).toHaveCount(0);
});

test("the rows: enable on a disabled row, disable on administrators and the primary, nothing on your own", async ({ page }) => {
  await ownRoster(page);
  await signedIn("/administration", "any-dialect")(page);
  await expect(deskRow(page, "Emma Harlow")).toBeVisible();

  await expect(enableButton(page, "Rose Harlow"), "a disabled row offers enable").toHaveText("enable");
  await expect(disableButton(page, "Rose Harlow")).toHaveCount(0);
  await expect(disableButton(page, "Rob Harlow"), "the phone offers it on the primary's row too").toBeVisible();
  await expect(deskRow(page, "Ned Harlow").getByRole("button", { name: /^(Disable|Enable|tap again to disable) / }), "never on your own row").toHaveCount(0);
});

test("a refused disable says the server's words on the People card and the person stays enabled", async ({ page }) => {
  const { sent } = await ownRoster(page);
  await signedIn("/administration", "any-dialect")(page);

  await disableButton(page, "Rob Harlow").click();
  await armedButton(page, "Rob Harlow").click();
  await expect.poll(() => sent).toEqual([{ userId: "u-rob", disabled: true }]);
  await expect(page.getByText(PRIMARY_WORDS).first()).toBeVisible();
  await expect(disableButton(page, "Rob Harlow")).toBeVisible();
  await expect(page.getByText("Rob Harlow is disabled")).toHaveCount(0);
});
