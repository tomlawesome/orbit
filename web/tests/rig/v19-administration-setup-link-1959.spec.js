import { expect as baseExpect, test } from "@playwright/test";

import { APP, openRow, stageAdministration } from "../fidelity/pocket-states.js";
import { onPhone, RIG_EXPECT_MS } from "./a11y-support.js";
import { guardedRoute } from "./workspace-writes.js";

const expect = baseExpect.configure({ timeout: RIG_EXPECT_MS });
/* The page's own document is rewritten below, so a service worker must not answer it from its cache. */
test.use({ serviceWorkers: "block" });

/** @typedef {import("@playwright/test").Page} Page */

/*
 * #1959: an administrator with NO Orbit password steps up, opens "send a new
 * setup link…", and the server refuses the setup link once. The proof was
 * spent by the refusal, so the band must close, or the next press must start
 * a fresh step-up: never a second setup-link request that carries no proof
 * and can only fail, and never "that isn't your current password" to someone
 * who has no password. Written from the spec on the issue before the fix, on
 * the desk and on the phone. The shape is #1633's (v19-administration-
 * people-admin-1633.spec.js), whose band already behaves so.
 *
 * The fixture app always has a password and never takes the `?stepup=` return
 * (the page sets both only when it is not on fixtures). So this test serves the
 * page's own document with the layout's `fixtures` flag turned off, and
 * answers the reads the real page makes itself: the sign-in methods (no
 * password), the roster, the step-up start (a hand-over that comes straight
 * back to the page, as the provider's return does) and the setup-link POST.
 *
 * The desk's real clicks after a step-up are #1981's test: the phone's sheet
 * resumes the same errand and its scrim covers the desk's band.
 */

const WRONG_PASSWORD = /that isn[’']t your current password/;
const GONE_WORDS = "That person is no longer in Orbit";
const ROSTER = {
  users: [
    { id: "u-fixture", displayName: "Ned Harlow", email: "ned@harlow.example", isInstanceAdmin: true, isPrimaryAdministrator: false, disabledAt: null },
    { id: "u-emma", displayName: "Emma Harlow", email: "emma@harlow.example", isInstanceAdmin: false, isPrimaryAdministrator: false, disabledAt: null },
  ],
  totalUsers: 2,
  truncated: false,
};

/**
 * Stands the administrator with no password up and records, in order, every
 * step-up start and every setup-link request. The first setup link is refused.
 * @param {Page} page
 */
async function ownAdministrator(page) {
  /** @type {string[]} */
  const events = [];
  await stageAdministration(page);
  /* The page is the real one, not the fixtures one: the same document with the flag off. */
  await page.route(/\/administration(\?.*)?$/, guardedRoute(async (route) => {
    if (route.request().resourceType() !== "document") return route.fallback();
    const response = await route.fetch();
    const html = (await response.text()).replace(/fixtures\s*:\s*(?:true|!0)/, "fixtures:false");
    return route.fulfill({ response, body: html });
  }));
  await page.route(`${APP}/api/auth/methods`, guardedRoute((route) => route.fulfill({ json: { local: { set: false, changedAt: null }, oidc: [] } })));
  await page.route(`${APP}/api/admin/users`, guardedRoute((route) => (route.request().method() === "GET"
    ? route.fulfill({ json: ROSTER, headers: { "cache-control": "no-store" } }) : route.fallback())));
  await page.route(`${APP}/api/auth/step-up/start`, guardedRoute((route) => {
    events.push("step-up");
    return route.fulfill({ json: { location: `${APP}/administration?stepup=setup_link_issue` } });
  }));
  await page.route(`${APP}/api/admin/users/u-emma/setup-link`, guardedRoute((route) => {
    events.push("setup-link");
    return events.filter((one) => one === "setup-link").length === 1
      ? route.fulfill({ status: 404, json: { error: { code: "user_not_found", message: GONE_WORDS } } })
      : route.fulfill({ status: 403, json: { error: { code: "recent_authentication_required", message: "Confirm it is you before making this change" } } });
  }));
  return { events };
}

/** @param {Page} page */
const deskOpener = (page) => page.getByRole("button", { name: "send a new setup link to Emma Harlow" });
/** @param {Page} page */
const deskBand = (page) => page.locator("form.localuser.resend").filter({ hasText: "link valid for" });
/** @param {Page} page */
const phoneSheet = (page) => page.getByRole("dialog").filter({ hasText: "A fresh link goes to" });

test("a refused setup link after a step-up closes the band, or the next press steps up again; no request goes out without a proof", async ({ page }, testInfo) => {
  const { events } = await ownAdministrator(page);
  await page.goto(`${APP}/administration`);
  const phone = onPhone(testInfo);

  /** Opens the control (the step-up round trip brings the band back). */
  const press = async () => {
    if (phone) {
      const row = page.locator(".ad-pocket [data-ad=people] .p-row").filter({ hasText: "Emma Harlow" }).first();
      await expect(row).toBeVisible();
      if (await row.locator("[data-row-panel]:not([hidden])").count() === 0) await openRow(page, row);
      await row.getByRole("button", { name: /setup link/ }).click();
    } else {
      await expect(deskOpener(page)).toBeVisible();
      await deskOpener(page).click();
    }
  };
  const band = () => (phone ? phoneSheet(page) : deskBand(page));
  const send = () => (phone ? phoneSheet(page).getByRole("button", { name: "send it" }) : deskBand(page).getByRole("button", { name: "send it" }));
  const sendIt = () => send().click();

  await press();
  await expect(band(), "the step-up came back and the band is open").toBeVisible();
  expect(events, "the control started one step-up and sent nothing").toEqual(["step-up"]);
  await expect(band().locator('input[type="password"]'), "no password is asked of an OIDC-only administrator").toHaveCount(0);

  await sendIt();
  await expect.poll(() => events).toEqual(["step-up", "setup-link"]);
  /* The refusal's own words stay on the desk's card; where the phone puts them is the build's call, so only the desk is held to it. */
  if (!phone) await expect(page.getByText(GONE_WORDS).first()).toBeVisible();

  /* The band closed, or (the other accepted answer) a press starts a fresh step-up. */
  /* A closing sheet stays in the page while its transition runs: it is still open only if it stays visible well past that. */
  const stillOpen = async () => {
    for (let i = 0; i < 12; i += 1) {
      if (!(await band().isVisible())) return false;
      // eslint-disable-next-line no-restricted-properties -- a quiet window: no event says a sheet will not close, so the band counts as open only if it stays visible past its close transition (#2039 escape)
      await page.waitForTimeout(250);
    }
    return true;
  };
  if (await stillOpen()) {
    await sendIt();
    await expect.poll(() => events.length).toBeGreaterThan(2);
  } else {
    await press();
    await expect.poll(() => events.length).toBeGreaterThan(2);
  }
  expect(events, "after the refusal nothing is sent until a fresh step-up has been started").toEqual(["step-up", "setup-link", "step-up"]);
  await expect(page.getByText(WRONG_PASSWORD), "nobody without a password is told it was the wrong password").toHaveCount(0);
});

test("after a refused setup link the band is closed, and on the desk the row's control is focused again", async ({ page }, testInfo) => {
  const { events } = await ownAdministrator(page);
  await page.goto(`${APP}/administration`);
  const phone = onPhone(testInfo);
  if (phone) {
    const row = page.locator(".ad-pocket [data-ad=people] .p-row").filter({ hasText: "Emma Harlow" }).first();
    await expect(row).toBeVisible();
    await openRow(page, row);
    await row.getByRole("button", { name: /setup link/ }).click();
    await expect(phoneSheet(page)).toBeVisible();
    await phoneSheet(page).getByRole("button", { name: "send it" }).click();
    await expect.poll(() => events).toEqual(["step-up", "setup-link"]);
    await expect(phoneSheet(page)).toHaveCount(0);
    return;
  }
  await deskOpener(page).click();
  await expect(deskBand(page)).toBeVisible();
  await deskBand(page).getByRole("button", { name: "send it" }).click();
  await expect.poll(() => events).toEqual(["step-up", "setup-link"]);
  await expect(deskBand(page), "the refusal closes the band").toHaveCount(0);
  await expect.poll(() => deskOpener(page).evaluate((el) => el === document.activeElement), { message: "focus goes back to the row's control" }).toBe(true);
});
