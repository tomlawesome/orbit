import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { settled } from "./settled.js";
import { APP } from "./pocket-states.js";

/*
 * #2048, the parts only a browser can show: the switch leaves the well alone
 * and does not reload (2.3), the words block's lang and dir (2.4), the phone's
 * 44px hit (2.7), no collision at 1280x800, 1600x1000 and 390x844 in any
 * language (2.8), and the keyboard (2.10). Written from the specification
 * before the feature exists; the unit test tests/unit/notfound-languages-2048.test.mjs
 * holds the rest.
 *
 * What it assumes of the page and nothing more: the row is a list named
 * "Languages" of buttons, the link is the one anchor to "/", the heading is
 * the page's h1, the well is `.world`, the black hole's horizon is the
 * r=112 circle inside it.
 */

const here = dirname(fileURLToPath(import.meta.url));
/** @type {Record<string, {line: string, link: string}>} */
const WORDS = JSON.parse(readFileSync(join(here, "../../src/lib/notfound/words.json"), "utf8"));
const KEYS = Object.keys(WORDS);

const DESK = [
  { name: "1280x800", viewport: { width: 1280, height: 800 } },
  { name: "1600x1000", viewport: { width: 1600, height: 1000 } },
];
const PHONE = { name: "390x844", viewport: { width: 390, height: 844 } };

/**
 * @param {import("@playwright/test").Page} page
 * @param {{width: number, height: number}} viewport
 */
async function open(page, viewport) {
  await page.setViewportSize(viewport);
  await page.goto(`${APP}/some-missing-path`, { waitUntil: "load" });
  await page.waitForFunction(() => document.querySelectorAll("#lensarcs path").length > 0);
  await settled(page);
}

/** @param {import("@playwright/test").Page} page */
const row = (page) => page.getByRole("list", { name: "Languages" });
/**
 * @param {import("@playwright/test").Page} page
 * @param {string} key
 */
const buttonFor = (page, key) => row(page).locator(`[lang="${key}"]`).first().locator("xpath=self::button | .//button").first();
/** @param {import("@playwright/test").Page} page */
const home = (page) => page.locator('a[href="/"]');

/** Viewport-relative boxes of the three things that stand together, and the block they make. */
/**
 * @param {import("@playwright/test").Page} page
 * @param {string} key
 */
async function boxes(page, key) {
  const line = page.getByText(WORDS[key].line, { exact: true });
  const a = /** @type {any[]} */ ([await line.boundingBox(), await home(page).boundingBox(), await row(page).boundingBox()]);
  expect(a.every(Boolean), `line, link and row are visible for ${key}`).toBe(true);
  return { line: a[0], link: a[1], row: a[2] };
}

/**
 * @param {{x: number, y: number, width: number, height: number}} p
 * @param {{x: number, y: number, width: number, height: number}} q
 */
const intersects = (p, q) => p.x < q.x + q.width && q.x < p.x + p.width && p.y < q.y + q.height && q.y < p.y + p.height;
/**
 * @param {{x: number, y: number, width: number, height: number}} p
 * @param {{width: number, height: number}} v
 */
const inside = (p, v) => p.x >= -0.5 && p.y >= -0.5 && p.x + p.width <= v.width + 0.5 && p.y + p.height <= v.height + 0.5;

test("switching a language reloads nothing and leaves the well's nodes the same nodes (2.3)", async ({ page }) => {
  await open(page, DESK[0].viewport);
  const before = page.url();
  /* The arrival removes its own still-sky and spare nodes a second or two after the art lands, so
     only the nodes that persist are pinned, by identity: the well, its main svg, the lensed arcs,
     the sky host and its six canvases. */
  await page.evaluate(() => {
    const w = /** @type {any} */ (window);
    w.__marker = "kept";
    w.__pinned = [
      document.querySelector(".world"),
      document.querySelector(".world > svg"),
      document.querySelector("#lensarcs"),
      document.querySelector(".infall"),
      ...document.querySelectorAll(".infall canvas.fall"),
    ];
  });
  expect(await page.evaluate(() => /** @type {any} */ (window).__pinned.length), "the well, svg, arcs, sky host and six canvases").toBe(10);
  expect(await page.evaluate(() => /** @type {any} */ (window).__pinned.every(Boolean))).toBe(true);
  /** @type {string[]} */
  const navigations = [];
  page.on("framenavigated", (f) => navigations.push(f.url()));

  await buttonFor(page, "de").click();
  await expect(home(page)).toHaveText(`${WORDS.de.link} →`);
  await buttonFor(page, "ar").click();
  await expect(home(page)).toHaveText(`${WORDS.ar.link} ←`);

  expect(await page.evaluate(() => /** @type {any} */ (window).__marker), "no reload").toBe("kept");
  expect(page.url(), "no navigation, no hash").toBe(before);
  expect(navigations).toEqual([]);
  const same = await page.evaluate(() => {
    const pinned = /** @type {any} */ (window).__pinned;
    const now = [
      document.querySelector(".world"),
      document.querySelector(".world > svg"),
      document.querySelector("#lensarcs"),
      document.querySelector(".infall"),
      ...document.querySelectorAll(".infall canvas.fall"),
    ];
    return now.length === pinned.length && now.every((n, i) => n === pinned[i] && n && n.isConnected);
  });
  expect(same, "the same well and sky nodes, still in the page").toBe(true);
});

test("the words block carries lang and, for Arabic, dir=rtl; the document's own never change (2.4)", async ({ page }) => {
  await open(page, DESK[0].viewport);
  const doc = await page.evaluate(() => [document.documentElement.lang, document.documentElement.dir]);
  await buttonFor(page, "ar").click();
  const line = page.getByText(WORDS.ar.line, { exact: true });
  await expect(line).toBeVisible();
  const block = await line.evaluate((el) => {
    const l = el.closest("[lang]");
    const d = el.closest("[dir]");
    return { lang: l?.getAttribute("lang"), dir: d?.getAttribute("dir") };
  });
  expect(block).toEqual({ lang: "ar", dir: "rtl" });
  await expect(home(page)).toHaveText("ارسم مسار العودة إلى الصفحة الرئيسية ←");
  expect(await page.evaluate(() => [document.documentElement.lang, document.documentElement.dir])).toEqual(doc);

  await buttonFor(page, "de").click();
  await expect(page.getByText(WORDS.de.line, { exact: true })).toBeVisible();
  expect(await page.locator("[dir=rtl]").count()).toBe(0);
});

test("the chosen name is lit and the rest faint, and a reload opens in English (2.3, 2.6)", async ({ page }) => {
  await open(page, DESK[0].viewport);
  /** @param {string} key */
  const colour = (key) => buttonFor(page, key).evaluate((/** @type {Element} */ el) => getComputedStyle(el).color);
  await buttonFor(page, "fr").click();
  await expect(buttonFor(page, "fr")).toHaveAttribute("aria-pressed", "true");
  expect(await colour("fr")).toBe("rgb(233, 237, 248)");
  expect(await colour("en")).toBe("rgb(115, 126, 158)");
  await page.reload({ waitUntil: "load" });
  await settled(page);
  await expect(buttonFor(page, "en")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByText(WORDS.en.line, { exact: true })).toBeVisible();
});

test("the row is reached by Tab after the link, and Enter and Space switch (2.10)", async ({ page }) => {
  await open(page, DESK[0].viewport);
  await home(page).focus();
  await page.keyboard.press("Tab");
  await expect(buttonFor(page, "en")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(buttonFor(page, "de")).toBeFocused();
  const ring = await buttonFor(page, "de").evaluate((/** @type {Element} */ el) => getComputedStyle(el).outlineStyle);
  expect(ring, "a visible focus ring from the keyboard").not.toBe("none");
  await page.keyboard.press("Enter");
  await expect(buttonFor(page, "de")).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Space");
  await expect(buttonFor(page, "fr")).toHaveAttribute("aria-pressed", "true");
});

test("on the phone every row button is at least 44px tall (2.7)", async ({ page }) => {
  await open(page, PHONE.viewport);
  for (const key of KEYS) {
    const box = await buttonFor(page, key).boundingBox();
    expect(box, key).not.toBeNull();
    expect(/** @type {{height: number}} */ (box).height, `${key} hit height`).toBeGreaterThanOrEqual(44);
  }
});

for (const size of [...DESK, PHONE]) {
  test(`nothing collides in any language at ${size.name} (2.8)`, async ({ page }) => {
    await open(page, size.viewport);
    const horizon = /** @type {any} */ (await page.locator('.world circle[r="112"]').first().boundingBox());
    for (const key of KEYS) {
      await buttonFor(page, key).click();
      await expect(page.getByText(WORDS[key].line, { exact: true })).toBeVisible();
      const { line, link, row: list } = await boxes(page, key);
      for (const [name, b] of [["line", line], ["link", link], ["row", list]]) {
        expect(inside(b, size.viewport), `${key}: the ${name} is inside the screen`).toBe(true);
      }
      expect(intersects(line, link), `${key}: line and link`).toBe(false);
      expect(intersects(link, list), `${key}: link and row`).toBe(false);
      expect(intersects(line, list), `${key}: line and row`).toBe(false);
      const block = {
        x: Math.min(line.x, link.x, list.x),
        y: Math.min(line.y, link.y, list.y),
        width: Math.max(line.x + line.width, link.x + link.width, list.x + list.width) - Math.min(line.x, link.x, list.x),
        height: Math.max(line.y + line.height, link.y + link.height, list.y + list.height) - Math.min(line.y, link.y, list.y),
      };
      expect(intersects(block, horizon), `${key}: the block clears the black hole`).toBe(false);
      /* the row buttons stay apart from each other */
      const buttons = await row(page).getByRole("button").evaluateAll((/** @type {Element[]} */ els) => els.map((e) => e.getBoundingClientRect().toJSON()));
      for (let i = 0; i < buttons.length; i += 1) {
        for (let j = i + 1; j < buttons.length; j += 1) expect(intersects(buttons[i], buttons[j]), `${key}: buttons ${i} and ${j}`).toBe(false);
      }
      if (size === PHONE) {
        const heading = /** @type {any} */ (await page.locator("h1").boundingBox());
        expect(heading, "the heading is on screen on the phone").not.toBeNull();
        expect(heading.y + heading.height, `${key}: the heading stays above the block`).toBeLessThanOrEqual(block.y + 0.5);
      }
    }
  });
}

test("on the phone the English-only heading is hidden once another language is chosen, and always lang=en (R4)", async ({ page }) => {
  await open(page, PHONE.viewport);
  const heading = page.locator("h1");
  await expect(heading).toHaveAttribute("lang", "en");
  const size = () => heading.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { w: r.width, h: r.height };
  });
  const shown = await size();
  expect(shown.w, "visible in English").toBeGreaterThan(20);
  await buttonFor(page, "ar").click();
  await expect(page.getByText(WORDS.ar.line, { exact: true })).toBeVisible();
  const hidden = await size();
  expect(hidden.w <= 1 && hidden.h <= 1, "visually hidden, as on the desk").toBe(true);
  await expect(heading).toHaveText("off the chart");
  await expect(heading).toHaveAttribute("lang", "en");
  await buttonFor(page, "en").click();
  expect((await size()).w, "back in English it returns").toBeGreaterThan(20);
});
