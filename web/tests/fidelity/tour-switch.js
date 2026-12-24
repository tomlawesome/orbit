/*
 * The welcome tour ships off (#1254): web/src/lib/tour/switch.js's `tourOn()`
 * is true only when `window.__orbitTourOn === true`. A spec that plays the
 * film turns it on here, BEFORE the page loads, so the flag is already set when
 * the layout first asks. addInitScript holds for the whole page, later
 * navigations included, so a spec that needs the tour OFF on a later load
 * must not use it. The one helper every film-playing spec shares.
 */

/** @param {import("@playwright/test").Page} page */
export async function turnTourOn(page) {
  await page.addInitScript(() => {
    /** @type {any} */ (window).__orbitTourOn = true;
  });
}
