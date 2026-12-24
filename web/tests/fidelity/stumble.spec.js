import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { APP } from "./pocket-states.js";

/* Same app the fidelity gate photographs (playwright.config.js webServer). */

const WCAG_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];

/*
 * The stumble (#1139): /kit/stumble genuinely fails in load
 * (+page.server.js), so this drives SvelteKit's real unexpected-error path
 * and checks the page a reader actually gets — never the wire's own
 * "Internal Error", never the bare fallback's "couldn't answer" sentence,
 * and no live <filter> in its SVG (the #764 rule: nothing here is filtered,
 * so there is no raster step to prove separately, unlike the 404's).
 */
const SIZES = [
  { name: "desk", viewport: { width: 1600, height: 1000 } },
  { name: "phone", viewport: { width: 390, height: 664 }, hasTouch: true, isMobile: true },
];

for (const size of SIZES) {
  test.describe(`the stumble at ${size.name}`, () => {
    test.use({ viewport: size.viewport, hasTouch: size.hasTouch, isMobile: size.isMobile });

    test("the copy, the two actions and the digits are Orbit's own", async ({ page }) => {
      await page.goto(`${APP}/kit/stumble`, { waitUntil: "load" });
      await page.waitForSelector(".stumble .digit");

      await expect(page.locator("h1")).toHaveText("Orbit stumbled");
      await expect(page.locator(".line-a")).toHaveText("Something went wrong on Orbit's side.");

      const again = page.locator("a.again");
      await expect(again).toHaveAttribute("data-sveltekit-reload", "");
      await expect(again).toHaveAttribute("href", /\/kit\/stumble$/);
      await expect(page.locator("a.home")).toHaveAttribute("href", "/");

      const bodyText = await page.locator("body").innerText();
      expect(bodyText).not.toContain("Internal Error");
      expect(bodyText).not.toContain("couldn’t answer");

      const digitGroups = page.locator(".stumble .digit");
      await expect(digitGroups).toHaveCount(3);
      const readings = await digitGroups.evaluateAll((groups) =>
        groups.map((g) => g.querySelector("text:last-of-type")?.textContent),
      );
      expect(readings).toEqual(["5", "0", "0"]);

      expect(await page.locator(".stumble svg filter").count()).toBe(0);
    });

    test("no automated WCAG A/AA violations", async ({ page }) => {
      await page.goto(`${APP}/kit/stumble`, { waitUntil: "load" });
      await page.waitForSelector(".stumble .digit");
      const results = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
      expect(results.violations).toEqual([]);
    });
  });
}

/*
 * "try again" (#2149): on a phone it is a filled pill, so its label must stay
 * readable on the fill, at rest, hovered and focused; on the desk it is a
 * plain link in the accent colour, like "home", with no fill.
 */
const PHONES = [
  { name: "phone", viewport: { width: 390, height: 664 } },
  { name: "short wide phone", viewport: { width: 844, height: 390 } },
];

/** @param {Element} link */
const readColours = (link) => {
  const s = getComputedStyle(link);
  return { color: s.color, background: s.backgroundColor };
};

/** @param {string} css */
const channels = (css) => (css.match(/[\d.]+/g) ?? []).map(Number);

/** @param {number[]} rgb */
const luminance = ([r, g, b]) => {
  /** @param {number} v */
  const lin = (v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
};

/** @param {{ color: string, background: string }} colours */
const contrast = ({ color, background }) => {
  const [a, b] = [luminance(channels(color)), luminance(channels(background))].sort((x, y) => y - x);
  return (a + 0.05) / (b + 0.05);
};

for (const phone of PHONES) {
  test.describe(`the stumble's try again at ${phone.name}`, () => {
    test.use({ viewport: phone.viewport, hasTouch: true, isMobile: true });

    test("its label is readable on its opaque fill, at rest, hovered and focused", async ({ page }) => {
      await page.goto(`${APP}/kit/stumble`, { waitUntil: "load" });
      await page.waitForSelector(".stumble .digit");
      const again = page.locator("a.again");

      const rest = await again.evaluate(readColours);
      expect(channels(rest.background)[3] ?? 1).toBe(1);
      expect(contrast(rest)).toBeGreaterThanOrEqual(4.5);

      await again.hover();
      await expect.poll(async () => contrast(await again.evaluate(readColours))).toBeGreaterThanOrEqual(4.5);
      await again.focus();
      await expect.poll(async () => contrast(await again.evaluate(readColours))).toBeGreaterThanOrEqual(4.5);
    });
  });
}

test.describe("the stumble's try again at desk", () => {
  test.use({ viewport: { width: 1600, height: 1000 } });

  test("it is a plain accent link with no fill, like home", async ({ page }) => {
    await page.goto(`${APP}/kit/stumble`, { waitUntil: "load" });
    await page.waitForSelector(".stumble .digit");
    const again = await page.locator("a.again").evaluate(readColours);
    const home = await page.locator("a.home").evaluate(readColours);
    expect(channels(again.background)[3]).toBe(0);
    expect(again.color).toBe(home.color);
  });
});
