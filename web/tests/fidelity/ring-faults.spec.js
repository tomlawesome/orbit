import { expect, test } from "@playwright/test";
import { installRingFaults } from "./ring-faults.js";

/*
 * THE FILM'S RING CHECK, ON ITS OWN (#1960). `ringFaults()` is the check the
 * pocket film runs on every sample: each ring the film says it drew must sit
 * on its element. A ring whose element is inside a bottom sheet that is still
 * sliding (a CSS transform transition running or pending on the
 * `.p-sheet-panel`) is in transit and is not a fault; nothing else is excused.
 * These tiny pages stand in for the film (`__lit`, the rings) and the sheet.
 */

const URL_ = "http://ring-faults.test/fixture.html";

/** A ring 150px to the right of where its target is. */
const entry = (/** @type {string} */ sel, /** @type {object} */ extra = {}) => ({
  ring: { x: 170, y: 100, w: 80, h: 40 },
  target: { x: 20, y: 100, w: 80, h: 40 },
  connected: true, shown: true, sel, ...extra,
});

/**
 * @param {import("@playwright/test").Page} page
 * @param {{ lit: object[], rings?: number }} fx
 */
async function load(page, { lit, rings = lit.length }) {
  await installRingFaults(page);
  const ringDivs = Array.from({ length: rings }, (_, i) =>
    `<div class="tourfilm-ring" style="position:fixed;left:${170 + i * 5}px;top:100px;width:80px;height:40px"></div>`).join("");
  await page.route(URL_, (route) => route.fulfill({ contentType: "text/html", body: `<!doctype html>
<html><head><style>
  body { margin: 0; }
  .p-sheet-layer { position: fixed; inset: 0; }
  .p-sheet-panel { position: absolute; left: 0; right: 0; bottom: 0; height: 300px; background: #eee;
    transform: translateY(0); transition: transform 3s linear; }
  .p-sheet-panel.done { transition: transform 60ms linear; }
  #in-sheet, #outside, #other { position: absolute; left: 20px; top: 100px; width: 80px; height: 40px; }
</style></head><body>
  <div id="outside"></div>
  <div class="p-sheet-layer open"><div class="p-sheet-panel" id="panel"><button id="in-sheet">go</button></div></div>
  <div class="p-sheet-layer open"><div class="p-sheet-panel" id="panel2"></div></div>
  <div id="orbit-tour-film">${ringDivs}</div>
  <script>window.__lit = () => ${JSON.stringify(lit)};</script>
</body></html>` }));
  await page.goto(URL_);
}

/** Start a slide on a panel and leave it mid-way. */
const slide = (/** @type {import("@playwright/test").Page} */ page, /** @type {string} */ id, finish = false) =>
  page.evaluate(async ({ id, finish }) => {
    const p = /** @type {HTMLElement} */ (document.getElementById(id));
    if (finish) p.classList.add("done");
    p.getBoundingClientRect();
    p.style.transform = "translateY(120px)";
    if (finish) await Promise.all(p.getAnimations().map((a) => a.finished));
    else await Promise.all(p.getAnimations().map((a) => a.ready));
  }, { id, finish });

/** @returns {Promise<string[]>} */
const faults = (/** @type {import("@playwright/test").Page} */ page) =>
  page.evaluate(() => /** @type {any} */ (window).__ringFaults());

test.describe("the film's ring check and a sliding sheet (#1960)", () => {
  test("a target inside a sheet panel still sliding is in transit: no drift fault", async ({ page }) => {
    await load(page, { lit: [entry("#in-sheet")] });
    await slide(page, "panel");
    expect(await page.evaluate(() => document.getElementById("panel")?.getAnimations().length)).toBeGreaterThan(0);
    expect(await faults(page)).toEqual([]);
  });

  test("a target inside a sheet panel that has finished moving is reported", async ({ page }) => {
    await load(page, { lit: [entry("#in-sheet")] });
    await slide(page, "panel", true);
    const f = await faults(page);
    expect(f).toHaveLength(1);
    expect(f[0]).toMatch(/^a ring \d+px off its element: #in-sheet at /);
  });

  test("a target in a sheet panel that never moved is reported", async ({ page }) => {
    await load(page, { lit: [entry("#in-sheet")] });
    const f = await faults(page);
    expect(f).toHaveLength(1);
    expect(f[0]).toMatch(/^a ring \d+px off its element: #in-sheet at /);
  });

  test("a target outside any sheet is reported while a different sheet panel slides", async ({ page }) => {
    await load(page, { lit: [entry("#outside")] });
    await slide(page, "panel2");
    expect(await page.evaluate(() => document.getElementById("panel2")?.getAnimations().length)).toBeGreaterThan(0);
    const f = await faults(page);
    expect(f).toHaveLength(1);
    expect(f[0]).toMatch(/^a ring \d+px off its element: #outside at /);
  });

  test("while a sheet slides, an unaccounted ring and a disconnected element are still reported", async ({ page }) => {
    await load(page, {
      lit: [entry("#in-sheet"), entry("#gone", { connected: false })],
      rings: 3,
    });
    await slide(page, "panel");
    const f = await faults(page);
    expect(f.some((t) => /^1 ring\(s\) the film does not account for/.test(t))).toBe(true);
    expect(f.some((t) => /^a ring round an element no longer in the document: #gone at /.test(t))).toBe(true);
    expect(f.some((t) => /off its element/.test(t))).toBe(false);
  });
});
