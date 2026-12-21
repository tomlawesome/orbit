/*
 * What the #2131 administration specs share. Not a spec. It puts the
 * in-memory Orbit the unit tests use
 * (tests/support/administration-answers.mjs) behind the page's own requests,
 * so a write changes the next read, and holds the clock at that Orbit's now.
 * Everything here finds things by role and by the words of the ratified
 * mock-up (design/v19/administration/round-2), never by class.
 */
import { expect } from "@playwright/test";

import { NOW, PASSWORD, SCENES, administrationOrbit } from "../../../tests/support/administration-answers.mjs";
import { APP, onPhone } from "./a11y-support.js";

export { PASSWORD, SCENES, onPhone };

/** @typedef {import("@playwright/test").Page} Page */
/** @typedef {import("@playwright/test").Locator} Locator */

/**
 * Signs in to that Orbit and opens the page.
 * @param {Page} page
 * @param {Parameters<typeof administrationOrbit>[0]} [scene]
 * @param {{ at?: string, before?: (orbit: ReturnType<typeof administrationOrbit>) => void, provider?: string }} [options]
 *   `provider`: the administrator has no password; proving who they are hands over
 *   to a provider that comes straight back with this step-up intent
 */
export async function administration(page, scene = {}, { at = "", before, provider } = {}) {
  const orbit = administrationOrbit(scene);
  before?.(orbit);
  await page.clock.setFixedTime(new Date(NOW));
  await page.route(`${APP}/api/**`, async (route) => {
    const request = route.request();
    if (provider && new URL(request.url()).pathname === "/api/auth/step-up/start") {
      orbit.sent.push({ method: "POST", path: "/api/auth/step-up/start", body: request.postDataJSON() });
      return route.fulfill({ json: { location: `${APP}/administration?stepup=${provider}` } });
    }
    const answer = await orbit.answer(request.method(), new URL(request.url()).pathname, request.postData() ? request.postDataJSON() : undefined);
    if (!answer) return route.fallback();
    return route.fulfill({ status: answer.status, json: answer.json });
  });
  /* The fixture app's own page never takes a step-up return; with its flag off it is the real one (#1959). */
  if (provider) await page.route(/\/administration(\?.*)?$/, async (route) => {
    if (route.request().resourceType() !== "document") return route.fallback();
    const response = await route.fetch();
    return route.fulfill({ response, body: (await response.text()).replace(/fixtures\s*:\s*(?:true|!0)/, "fixtures:false") });
  });
  await page.goto(`${APP}/administration${at}`);
  await expect(page.getByRole("heading", { name: "Administration", level: 1 }).or(back(page))).toBeVisible();
  return orbit;
}

/** The phone's way back to the list. @param {Page} page */
export const back = (page) => page.getByRole("button", { name: "‹ Administration" }).or(page.getByRole("link", { name: "‹ Administration" }));

/** The open section's heading. @param {Page} page @param {string} title */
export const heading = (page, title) => page.getByRole("heading", { name: title, exact: true, level: 2 }).or(page.getByRole("heading", { name: title, exact: true, level: 1 }));

/** The list of sections: the desk's nav, the phone's rows. @param {Page} page */
export const sections = (page) => page.getByRole("navigation", { name: "Administration" });

/** The button that opens a section. @param {Page} page @param {string} title */
export const opener = (page, title) => sections(page).getByRole("button", { name: new RegExp(`^${title}`) })
  .or(sections(page).getByRole("link", { name: new RegExp(`^${title}`) }));

/** @param {Page} page @param {string} title */
export async function open(page, title) {
  await opener(page, title).click();
  await expect(heading(page, title)).toBeVisible();
}

/** Opens one person. @param {Page} page @param {string} who @returns {Promise<Locator>} their card */
export async function openPerson(page, who) {
  if (!(await heading(page, "People").isVisible())) await open(page, "People");
  await page.getByRole("button", { name: new RegExp(`^${who}`) }).click();
  const card = page.getByRole("complementary", { name: who });
  await expect(card).toBeVisible();
  return card;
}

/** The keyboard's place is inside this, and not lost to the page. @param {Locator} place */
export async function focusIsIn(place) {
  await expect.poll(() => place.evaluate((el) => document.activeElement !== document.body && el.contains(document.activeElement)), "where the keyboard is").toBe(true);
}
/** The keyboard has a place on show at all. @param {Page} page */
export async function focusIsKept(page) {
  await expect.poll(() => page.evaluate(() => {
    const at = document.activeElement;
    return at !== null && at !== document.body && at.getClientRects().length > 0;
  }), "the keyboard's place is on show").toBe(true);
}
