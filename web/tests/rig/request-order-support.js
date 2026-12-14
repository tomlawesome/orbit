/*
 * "Nothing more was sent" without a sleep (#2039). A spec that must show a
 * request was NOT made waits for a later request instead: the page sends a
 * canary fetch, which Playwright's route sees after every request the page
 * made before it, so by the time the canary is answered any earlier request
 * has already reached the spec's own handlers.
 */

let canaries = 0;

/**
 * Resolves once every request the page made before this call has reached the
 * routes. Call it, then assert on what the routes saw.
 * @param {import("@playwright/test").Page} page
 */
export async function afterSentRequests(page) {
  canaries += 1;
  const path = `/__rig-canary-${canaries}`;
  const pattern = `**${path}`;
  await page.route(pattern, (route) => route.fulfill({ status: 204 }));
  try {
    await page.evaluate((url) => fetch(url).then((response) => response.status), path);
  } finally {
    await page.unroute(pattern);
  }
}
