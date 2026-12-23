/*
 * People and what can be done for one of them, in a real browser (#2131,
 * owner decision 52). Every word and request is
 * tests/unit/administration-people-2131.test.mjs; here, the paths a person
 * takes, by hand and by keyboard.
 */
import { expect, test } from "@playwright/test";

import { administration, focusIsIn, onPhone, open, openPerson, PASSWORD, SCENES } from "./administration-support.js";

test("admin access is given from the person's card, once", async ({ page }) => {
  const orbit = await administration(page);
  const card = await openPerson(page, "Emma Harlow");
  await card.getByRole("button", { name: /^Give admin access/ }).click();
  await expect(card).toContainText("Emma will be able to see every system and change everything here.");
  await card.getByLabel("Your password").fill(PASSWORD);
  await card.getByRole("button", { name: "give admin access", exact: true }).dblclick();
  await expect(card.getByRole("button", { name: /^Remove admin access/ })).toBeVisible();
  expect(orbit.wrote("PUT /api/admin/users")).toEqual([{ userId: "u-emma", administrator: true, currentPassword: PASSWORD }]);
});

test("opening a form puts the keyboard in it, and cancel puts it back", async ({ page }) => {
  await administration(page);
  const card = await openPerson(page, "Emma Harlow");
  const action = card.getByRole("button", { name: /^Change address/ });
  await action.focus();
  await page.keyboard.press("Enter");
  await expect(card.getByLabel("New address")).toBeVisible();
  await focusIsIn(card.locator("form"));
  await card.getByRole("button", { name: "cancel" }).press("Enter");
  await expect(action).toBeFocused();
});

test("disabling asks first, by keyboard, and keeping things as they are gives the keyboard back", async ({ page }) => {
  const orbit = await administration(page);
  const card = await openPerson(page, "Emma Harlow");
  const action = card.getByRole("button", { name: /^Disable/ });
  await action.focus();
  await page.keyboard.press("Enter");
  const ask = page.getByRole("alertdialog", { name: "Disable Emma Harlow?" });
  await expect(ask).toBeVisible();
  await focusIsIn(ask);
  await ask.getByRole("button", { name: "keep as it is" }).press("Enter");
  await expect(ask).toBeHidden();
  await expect(action).toBeFocused();
  expect(orbit.sent).toEqual([]);

  await action.click();
  await ask.getByRole("button", { name: "disable Emma" }).click();
  await expect(card.getByRole("button", { name: /^Let them sign in again/ })).toBeVisible();
  expect(orbit.wrote("PATCH /api/admin/users")).toEqual([{ userId: "u-emma", disabled: true }]);
});

test("Escape closes a form and an unanswered question, back on the action", async ({ page }) => {
  await administration(page);
  const card = await openPerson(page, "Emma Harlow");
  for (const [title, opened] of /** @type {const} */ ([[/^Give admin access/, "form"], [/^Disable/, "[role=alertdialog]"]])) {
    const action = card.getByRole("button", { name: title });
    await action.press("Enter");
    await focusIsIn(page.locator(opened));
    await page.keyboard.press("Escape");
    await expect(page.locator(opened)).toHaveCount(0);
    await expect(action).toBeFocused();
  }
});

test("what an action did is said in a live region that was there before it (#1633)", async ({ page }) => {
  await administration(page);
  const card = await openPerson(page, "Emma Harlow");
  await card.getByRole("button", { name: /^Give admin access/ }).click();
  await card.getByLabel("Your password").fill(PASSWORD);
  await page.evaluate(() => { for (const el of document.querySelectorAll("[role=status], [role=alert], [aria-live]")) el.setAttribute("data-rig-was-there", ""); });
  await card.getByRole("button", { name: "give admin access", exact: true }).click();
  await expect(page.locator("[data-rig-was-there]").filter({ hasText: "Emma Harlow is now an administrator" }).first()).toBeAttached();
});

test.describe("with no password, coming back from the sign-in provider (#1959)", () => {
  test.use({ serviceWorkers: "block" });

  test("a refused setup link is not sent again without a fresh proof", async ({ page }) => {
    const LINK = "POST /api/admin/users/u-emma/setup-link";
    const orbit = await administration(page, { hasPassword: false }, {
      provider: "setup_link_issue",
      before: (one) => one.refuse(LINK, { status: 404, code: "user_not_found", message: "That person is no longer in Orbit" }),
    });
    const card = await openPerson(page, "Emma Harlow");
    await card.getByRole("button", { name: /^Send a new setup link/ }).click();
    const send = page.getByRole("button", { name: "send the link" });
    await expect(send, "back from the provider, on the same form").toBeVisible();
    await expect(page.getByLabel("Your password")).toHaveCount(0);
    await send.click();
    await expect.poll(() => orbit.wrote(LINK).length).toBe(1);
    await expect(page.getByText("That person is no longer in Orbit").first()).toBeVisible();
    await expect(page.getByText(/that isn[’']t your current password/)).toHaveCount(0);
    if (await send.isVisible()) await send.click();
    else await card.getByRole("button", { name: /^Send a new setup link/ }).click();
    await expect.poll(() => orbit.wrote("POST /api/auth/step-up/start").length, "a fresh proof first").toBe(2);
    expect(orbit.wrote(LINK)).toHaveLength(1);
  });
});

test("a double click on Disable does not go through the question unseen", async ({ page }) => {
  const orbit = await administration(page);
  const card = await openPerson(page, "Emma Harlow");
  await card.getByRole("button", { name: /^Disable/ }).dblclick();
  await expect(page.getByRole("alertdialog", { name: "Disable Emma Harlow?" })).toBeVisible();
  expect(orbit.sent).toEqual([]);
});

test("changing your own address warns, and is checked before it is saved", async ({ page }) => {
  const orbit = await administration(page);
  const card = await openPerson(page, "Ned Harlow");
  await card.getByRole("button", { name: /^Change my address/ }).click();
  await expect(card).toContainText("If it’s mistyped you’ll be locked out");
  await card.getByLabel("New address").fill("ned.new@harlow.example");
  await card.getByLabel("Your password").fill(PASSWORD);
  await card.getByRole("button", { name: "check the address" }).dblclick();
  await expect(card).toContainText("ned.new@harlow.example");
  expect(orbit.sent, "one double click does not both check and save it").toEqual([]);
});

test("inviting someone by keyboard: the form opens, is sent with Enter, and they join the list", async ({ page }, testInfo) => {
  const orbit = await administration(page);
  if (onPhone(testInfo)) await open(page, "People");
  await page.getByRole("button", { name: "invite someone" }).press("Enter");
  await focusIsIn(page.locator("form").filter({ has: page.getByLabel("Their email") }));
  await page.getByLabel("Their email").fill("newcomer@harlow.example");
  await page.getByLabel("Their name").fill("Newcomer Harlow");
  await page.getByLabel("Your password").fill(PASSWORD);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: /^Newcomer Harlow/ })).toContainText("hasn’t joined yet");
  expect(orbit.wrote("POST /api/admin/users")).toHaveLength(1);
});

test("finding someone by the system they're in", async ({ page }, testInfo) => {
  await administration(page, SCENES.many);
  if (onPhone(testInfo)) await open(page, "People");
  const search = page.getByRole("searchbox", { name: "Find a person" });
  await search.pressSequentially("narrow");
  await expect(page.getByRole("button", { name: /^Rob Harlow/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Emma Harlow/ })).toBeHidden();
  await expect(search).toBeFocused();
});

test("removing the old provider's links asks first and gives the results", async ({ page }, testInfo) => {
  const orbit = await administration(page, { ...SCENES.provider, unmailed: ["u-gran"] });
  if (onPhone(testInfo)) await open(page, "People");
  await page.getByRole("button", { name: "remove links…" }).click();
  const ask = page.getByRole("alertdialog", { name: "Remove the links to id.harlow.example?" });
  await focusIsIn(ask);
  await ask.getByLabel("Your password").fill(PASSWORD);
  await ask.getByRole("button", { name: "remove 3 links" }).dblclick();
  await expect(page.getByText("3 links to id.harlow.example removed at 10:42.")).toBeVisible();
  await expect(page.getByText("Gran wasn’t emailed")).toBeVisible();
  await expect(page.getByRole("button", { name: "send again" })).toHaveCount(1);
  expect(orbit.wrote("POST /api/admin/provider-links/remove")).toHaveLength(1);
});
