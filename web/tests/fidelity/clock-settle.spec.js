import { expect, test } from "@playwright/test";
import { settledOnClock } from "./clock-settle.js";

/*
 * SETTLING ON THE FAKED CLOCK, ON ITS OWN (#1973). `settledOnClock(page,
 * { stopWhen })` steps a faked clock in 50 ms pieces until the page's finite
 * animations have finished ("settled"), or until the optional in-page
 * `stopWhen` predicate is true ("stopped"), checked before the first step and
 * after each one. The fixture stands in for the film: a chip a page timer
 * (the faked clock's) shows at film time 500 ms and removes at 900 ms, while a
 * long finite CSS animation (the real document timeline, 4 s) keeps the page
 * from resting. A call that only waits for rest steps over the window; one
 * with `stopWhen` stops inside it.
 */

const URL_ = "http://clock-settle.test/fixture.html";
const SEEN = () => !!document.querySelector("#chip");

/** @param {import("@playwright/test").Page} page */
async function load(page) {
  await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
  /* held still before the page exists: only the steps move it */
  await page.clock.pauseAt(new Date("2026-01-01T00:01:00Z"));
  await page.route(URL_, (route) => route.fulfill({
    status: 200,
    contentType: "text/html",
    body: `<!doctype html><meta charset="utf-8"><style>
      @keyframes slide { from { transform: translateX(0); } to { transform: translateX(40px); } }
      #mover { width: 20px; height: 20px; background: #888; animation: slide 4s linear forwards; }
    </style><div id="mover"></div><div id="host"></div><script>
      setTimeout(() => { const c = document.createElement("div"); c.id = "chip"; c.textContent = "low";
        document.getElementById("host").append(c); }, 500);
      setTimeout(() => document.getElementById("chip")?.remove(), 900);
    </script>`,
  }));
  await page.goto(URL_, { waitUntil: "load" });
}

test.describe("settledOnClock", () => {
  test("stops while the chip is drawn, before the page has come to rest", async ({ page }) => {
    await load(page);
    const result = await settledOnClock(page, { stopWhen: SEEN });
    expect(result).toBe("stopped");
    await expect(page.locator("#chip")).toHaveCount(1);
  });

  test("without stopWhen it settles after the chip has come and gone", async ({ page }) => {
    await load(page);
    const result = await settledOnClock(page);
    expect(result).toBe("settled");
    await expect(page.locator("#chip")).toHaveCount(0);
  });

  test("a stopWhen already true returns at once, without moving the clock", async ({ page }) => {
    await load(page);
    const before = await page.evaluate(() => Date.now());
    const result = await settledOnClock(page, { stopWhen: () => true });
    const after = await page.evaluate(() => Date.now());
    expect(result).toBe("stopped");
    expect(after).toBe(before);
  });
});
