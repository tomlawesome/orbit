import { expect, test } from "@playwright/test";

import { APP } from "./a11y-support.js";
import { SIGNED_OUT_FIXTURE } from "../../src/lib/data/fixtures/sign-in.js";

/*
 * #1978: THE DOOR SAYS "ORBIT COULDN'T BE REACHED" WHEN NOTHING ANSWERED.
 *
 * Written from the ruling alone (#1384 row 10). The wording is pinned without
 * a browser in tests/unit/door-unreached-1978.test.mjs; what only a browser
 * shows is that the words reach the screen: a rejected fetch at the network
 * gives "Orbit couldn't be reached." and never "It's not you, it's us.", and a
 * server that did answer (a 500 that is not JSON) still gets the FAILED words.
 */
test.use({ baseURL: APP });

const UNREACHED_PRIMARY = "Orbit couldn’t be reached.";
const UNREACHED_SUB = "Nothing answered. Try again in a moment.";
const NOT_YOU = /not you, it.s us/i;

test("with the API blocked at the network, the door says nobody answered", async ({ page }) => {
  await page.route("**/api/health", (route) => route.abort());
  await page.route("**/api/auth/availability", (route) => route.abort());
  await page.route("**/api/auth/session", (route) => route.abort());
  await page.goto(`${APP}/login`, { waitUntil: "load" });

  await expect(page.locator("body")).toHaveAttribute("data-state", "unreached");
  await expect(page.getByText(UNREACHED_PRIMARY)).toBeVisible();
  await expect(page.getByText(UNREACHED_SUB)).toBeVisible();
  await expect(page.locator("body")).not.toContainText(NOT_YOU);
});

test("a server that answers 500 with a page that is not JSON still gets the FAILED words", async ({ page }) => {
  await page.route("**/api/health", (route) =>
    route.fulfill({ status: 500, contentType: "text/html", body: "<html><body>Bad gateway</body></html>" }));
  await page.route("**/api/auth/availability", (route) =>
    route.fulfill({ status: 500, contentType: "text/html", body: "<html><body>Bad gateway</body></html>" }));
  await page.route("**/api/auth/session", (route) =>
    route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify(SIGNED_OUT_FIXTURE) }));
  await page.goto(`${APP}/login`, { waitUntil: "load" });

  await expect(page.locator("body")).toHaveAttribute("data-state", "failed");
  await expect(page.getByText(NOT_YOU)).toBeVisible();
  await expect(page.locator("body")).not.toContainText("couldn’t be reached");
});
