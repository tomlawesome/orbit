import { expect, test } from "@playwright/test";

import { APP } from "../fidelity/pocket-states.js";
import { onPhone, signedIn } from "./a11y-support.js";
import { installClock, playWhile } from "./clock-support.js";
import { guardedRoute } from "./workspace-writes.js";

/*
 * #2108: on a phone, the ready notice that follows a written household archive
 * and the archive card's "ready until" line show every word of their sentence.
 *
 * Specification (the issue, not the build):
 *  1. The notice at the foot of the screen ("the archive is written · download it
 *     before <date, time>", `.p-wake .msg`) shows its whole sentence: nothing cut
 *     off, no ellipsis. It grows to as many lines as it needs, stays inside the
 *     screen, and its Dismiss button stays whole and pressable.
 *  2. The card's line under the file name (`.hh-written .p-row .meta`) shows all
 *     its words. The file name (`.title`) keeps its one line with an ellipsis.
 *  3. Nothing else changes: every other notice and every other row keeps one
 *     line with an ellipsis, and a short notice keeps its height.
 * The words themselves do not change.
 *
 * What is measured is what a person sees: every character of the text is
 * located with a Range and must sit inside the element's own box, inside every
 * ancestor that clips, and inside the screen. The page's clock is the test's
 * (a notice is held only 4 s), so the notice is measured while it is held.
 */

const HARLOW = "hh-harlow-1";
const PASSPHRASE = "correct-horse-battery-staple";
const EXPORT_SETTLE = 20_000;
/* Late in the day and a long month name's worth of date, in UTC (pinned below), so the sentence cannot fit one line at 320. */
const EXPIRES = "2026-12-28T23:45:00Z";
const READY = { id: "a-2108", expiresAt: EXPIRES, includesDocuments: true, downloadUrl: "/api/portable-archives/a-2108/download", keepPerHousehold: 2 };
const READY_DATE = "28 Dec, 23:45";
const WAKE_WORDS = `the archive is written · download it before ${READY_DATE}`;
const META_WORDS = `ready until ${READY_DATE} · documents in`;
const job = (/** @type {string} */ status, /** @type {object} */ extra = {}) => ({
  id: "job-2108", status, bytesDone: null, bytesTotal: null, createdAt: "2026-12-20T10:00:00Z",
  failureCode: null, failureMessage: null, canRetry: true, ...extra,
});

test.use({ timezoneId: "UTC", locale: "en-GB" });

test.beforeEach(({}, testInfo) => {
  test.skip(!onPhone(testInfo), "the pocket dialect only; the desk card is another layout");
});

/**
 * What a person sees of an element's text, measured in the page. Each visible
 * character (not whitespace) is located with a Range; it is "seen" only if its
 * box lies inside the element's own box, inside every ancestor whose overflow
 * clips, and inside the screen. Returns the words, the lines they sit on, the
 * characters not seen, and the element's own overflow.
 * @param {import("@playwright/test").Locator} locator
 */
function seen(locator) {
  return locator.evaluate((el) => {
    const TOL = 0.75;
    const boxes = [];
    const own = el.getBoundingClientRect();
    boxes.push({ l: own.left, r: own.right, t: own.top, b: own.bottom });
    for (let p = /** @type {Element | null} */ (el); p && p !== document.documentElement; p = p.parentElement) {
      const cs = getComputedStyle(p);
      const clips = (/** @type {string} */ v) => v !== "visible";
      if (clips(cs.overflowX) || clips(cs.overflowY) || cs.clipPath !== "none") {
        const r = p.getBoundingClientRect();
        boxes.push({
          l: clips(cs.overflowX) ? r.left + p.clientLeft : -Infinity, r: clips(cs.overflowX) ? r.left + p.clientLeft + p.clientWidth : Infinity,
          t: clips(cs.overflowY) ? r.top + p.clientTop : -Infinity, b: clips(cs.overflowY) ? r.top + p.clientTop + p.clientHeight : Infinity,
        });
      }
    }
    const view = { l: 0, r: document.documentElement.clientWidth, t: 0, b: window.innerHeight };
    boxes.push(view);
    /** @type {string[]} */ const hidden = [];
    /** @type {number[]} */ const lineTops = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let text = "";
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const data = /** @type {Text} */ (node).data;
      text += data;
      for (let i = 0; i < data.length; i += 1) {
        if (/\s/.test(data[i])) continue;
        const range = document.createRange();
        range.setStart(node, i);
        range.setEnd(node, i + 1);
        const rects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
        if (rects.length === 0) { hidden.push(`${data[i]}@${i} (no box)`); continue; }
        const r = rects[0];
        if (!lineTops.some((t) => Math.abs(t - r.top) < r.height / 2)) lineTops.push(r.top);
        const out = boxes.some((b) => r.left < b.l - TOL || r.right > b.r + TOL || r.top < b.t - TOL || r.bottom > b.b + TOL);
        if (out) hidden.push(`${data[i]}@${i}`);
      }
    }
    return {
      words: text.replace(/\s+/g, " ").trim(),
      lines: lineTops.length,
      hidden,
      scroll: { w: el.scrollWidth, cw: el.clientWidth, h: el.scrollHeight, ch: el.clientHeight },
      box: { l: own.left, r: own.right, t: own.top, b: own.bottom, h: own.height },
      lineHeight: parseFloat(getComputedStyle(el).lineHeight) || parseFloat(getComputedStyle(el).fontSize) * 1.2,
      view,
    };
  });
}

/** Lets every finite animation on the page finish (the notice rises in), without moving the page's clock.
 *  @param {import("@playwright/test").Page} page */
const stillAnimating = (page) => page.evaluate(() => Promise.all(document.getAnimations()
  .filter((a) => Number.isFinite(a.effect?.getComputedTiming().endTime ?? Infinity)).map((a) => a.finished.catch(() => null))).then(() => true));

/**
 * @param {import("@playwright/test").Page} page
 * @param {{ export: object | null, latest: object | null }} initial
 */
async function exportRoutes(page, initial) {
  const server = { state: initial };
  await page.route(`${APP}/api/households/${HARLOW}/portable-archives`, guardedRoute(async (route) => {
    if (route.request().method() === "GET") return route.fulfill({ json: server.state });
    server.state = { export: job("pending"), latest: server.state.latest };
    return route.fulfill({ status: 202, json: { export: job("pending") } });
  }));
  return server;
}

/**
 * Writes an archive on the phone, to the moment the ready notice is up, with the
 * page's clock held so the 4 s hold cannot run out under the measuring.
 * @param {import("@playwright/test").Page} page
 */
async function archiveWritten(page) {
  await installClock(page);
  const server = await exportRoutes(page, { export: null, latest: null });
  await playWhile(page, async () => {
    await signedIn(`/household/${HARLOW}`, "any-dialect")(page);
    await expect(page.locator('section[data-hh="archive"]')).toBeVisible({ timeout: EXPORT_SETTLE });
  });
  const card = page.locator('section[data-hh="archive"]');
  await card.getByRole("button", { name: "export this system" }).click();
  await card.getByLabel("a passphrase for the file").fill(PASSPHRASE);
  await card.getByLabel("the passphrase again").fill(PASSPHRASE);
  const act = card.getByRole("button", { name: /write the archive/ }).first();
  await act.click(); // arm
  await act.click(); // fire
  await playWhile(page, () => expect(card.locator("#hh-panel-out")).toContainText("queued", { timeout: EXPORT_SETTLE }));
  server.state = { export: job("completed", { bytesDone: 4, bytesTotal: 4 }), latest: READY };
  await playWhile(page, () => expect(page.locator(".p-wake .msg").filter({ hasText: /the archive is written/ })).toHaveCount(1, { timeout: EXPORT_SETTLE }));
  await playWhile(page, () => stillAnimating(page));
  return card;
}

for (const [width, height] of [[390, 844], [320, 640]]) {
  test.describe(`${width} wide`, () => {
    test.use({ viewport: { width, height } });

    test(`the ready notice shows its whole sentence, inside the screen, with its Dismiss button whole (${width})`, async ({ page }) => {
      await archiveWritten(page);
      const msg = page.locator(".p-wake .msg");
      const notice = page.locator(".p-wake");
      const m = await seen(msg);
      expect(m.words, "the words are the same").toBe(WAKE_WORDS);
      expect(m.hidden, "every character is seen").toEqual([]);
      expect(m.scroll.w, "nothing is scrolled off sideways").toBeLessThanOrEqual(m.scroll.cw + 1);
      expect(m.scroll.h, "nothing is cut off below").toBeLessThanOrEqual(m.scroll.ch + 1);
      /* The notice as a whole is in the screen, and the page does not scroll sideways for it. */
      const n = await seen(notice);
      expect(n.box.l).toBeGreaterThanOrEqual(-0.5);
      expect(n.box.r).toBeLessThanOrEqual(n.view.r + 0.5);
      expect(n.box.t).toBeGreaterThanOrEqual(-0.5);
      expect(n.box.b).toBeLessThanOrEqual(n.view.b + 0.5);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
      /* The Dismiss button: whole, inside the notice and the screen, and what a tap at its centre reaches. */
      const dismiss = notice.getByRole("button", { name: /dismiss/i });
      await expect(dismiss).toBeVisible();
      const d = await seen(dismiss);
      expect(d.hidden, "the button's own words are seen").toEqual([]);
      expect(d.box.l).toBeGreaterThanOrEqual(n.box.l - 0.5);
      expect(d.box.r).toBeLessThanOrEqual(n.box.r + 0.5);
      expect(d.box.t).toBeGreaterThanOrEqual(n.box.t - 0.5);
      expect(d.box.b).toBeLessThanOrEqual(n.box.b + 0.5);
      expect(d.box.r).toBeLessThanOrEqual(d.view.r + 0.5);
      expect(d.box.b).toBeLessThanOrEqual(d.view.b + 0.5);
      expect(await dismiss.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return hit === el || el.contains(hit);
      }), "a tap on the button reaches it").toBe(true);
      /* The notice does not overlap its own message with the button. */
      const overlap = await page.evaluate(() => {
        const a = document.querySelector(".p-wake .msg")?.getBoundingClientRect();
        const b = [...document.querySelectorAll(".p-wake button")].find((x) => /dismiss/i.test(x.textContent ?? "") || /dismiss/i.test(x.getAttribute("aria-label") ?? ""))?.getBoundingClientRect();
        return a && b ? !(a.right <= b.left + 0.5 || b.right <= a.left + 0.5 || a.bottom <= b.top + 0.5 || b.bottom <= a.top + 0.5) : null;
      });
      expect(overlap, "the message and the button do not overlap").toBe(false);
      await dismiss.click();
      await expect(page.locator(".p-wake.up")).toHaveCount(0);
    });

    test(`the archive card's ready line shows all its words and the file name keeps one line with an ellipsis (${width})`, async ({ page }) => {
      const card = await archiveWritten(page);
      const row = card.locator(".hh-written .p-row");
      const meta = row.locator(".meta");
      await expect(meta).toBeVisible();
      const m = await seen(meta);
      expect(m.words, "the words are the same").toBe(META_WORDS);
      expect(m.hidden, "every character is seen").toEqual([]);
      expect(m.scroll.w, "nothing is scrolled off sideways").toBeLessThanOrEqual(m.scroll.cw + 1);
      expect(m.scroll.h, "nothing is cut off below").toBeLessThanOrEqual(m.scroll.ch + 1);
      expect(m.box.r).toBeLessThanOrEqual(m.view.r + 0.5);

      const title = row.locator(".title");
      const t = await seen(title);
      expect(t.lines, "the file name stays on one line").toBe(1);
      expect(t.box.h).toBeLessThanOrEqual(t.lineHeight * 1.5);
      const style = await title.evaluate((el) => {
        const cs = getComputedStyle(el);
        return { textOverflow: cs.textOverflow, whiteSpace: cs.whiteSpace, overflow: cs.overflowX };
      });
      expect(style).toEqual({ textOverflow: "ellipsis", whiteSpace: "nowrap", overflow: "hidden" });
    });
  });
}

/*
 * Point 3: nothing else changes. A different notice and a different row, each
 * with words too long for the line, still keep one line and end in an ellipsis;
 * a short notice keeps the height of one line.
 */
test.describe("everything else keeps its one line (390 wide)", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("a different notice with long words stays one line with an ellipsis, and a short notice keeps one line's height", async ({ page }) => {
    const LONG = "Orbit could not reach the storage volume because the configured mount point /srv/orbit/archives/household-harlow-home/exports was unavailable at this moment";
    /* A failed preference save raises a notice of the server's own words. */
    await page.route(`${APP}/api/preferences`, guardedRoute(async (route) => {
      if (route.request().method() !== "PUT") return route.fallback();
      await route.fulfill({ status: 500, json: { error: { code: "preferences_unavailable", message: LONG } } });
    }));
    await signedIn("/settings", "any-dialect")(page);
    await page.locator(".st-pack[aria-pressed=false]").first().click();
    const msg = page.locator(".p-wake .msg");
    await expect(msg).toContainText("not saved");
    await stillAnimating(page);
    const long = await seen(msg);
    expect(long.words).toContain(LONG.slice(0, 40));
    expect(long.lines, "one line").toBe(1);
    expect(long.box.h).toBeLessThanOrEqual(long.lineHeight * 1.5);
    expect(long.scroll.w, "its words run past the line, so it ends in an ellipsis").toBeGreaterThan(long.scroll.cw + 1);
    expect(await msg.evaluate((el) => getComputedStyle(el).textOverflow)).toBe("ellipsis");

    /* A short notice, from the kit page: whole, and one line high. */
    await page.goto(`${APP}/kit`, { waitUntil: "load" });
    await page.locator("[data-wake]").click();
    const short = page.locator(".p-wake .msg");
    await expect(short).toContainText("Boiler service completed");
    await stillAnimating(page);
    const s = await seen(short);
    expect(s.hidden).toEqual([]);
    expect(s.lines).toBe(1);
    expect(s.box.h).toBeLessThanOrEqual(s.lineHeight * 1.5);
    expect(Math.abs(s.box.h - long.box.h), "a long notice is no taller than a short one").toBeLessThanOrEqual(1);
  });

  test("other rows keep one line with an ellipsis, a long meta line included", async ({ page }) => {
    /* The fixture's own rows, on a 320-wide screen where their lines run long: the "sent to you lately" list. */
    await page.setViewportSize({ width: 320, height: 640 });
    await signedIn("/settings", "any-dialect")(page);
    await page.locator("#st-tab-sent").click();
    const rows = page.locator("#st-panel-sent .p-row");
    await expect(rows.first()).toBeVisible();
    const count = await rows.count();
    expect(count).toBeGreaterThan(1);
    let cut = 0;
    for (let i = 0; i < count; i += 1) {
      for (const part of [rows.nth(i).locator(".title"), rows.nth(i).locator(".meta")]) {
        const p = await seen(part);
        expect(p.lines, `row ${i}: one line`).toBe(1);
        expect(p.box.h, `row ${i}: one line high`).toBeLessThanOrEqual(p.lineHeight * 1.5);
        expect(await part.evaluate((el) => getComputedStyle(el).textOverflow), `row ${i}: ellipsis`).toBe("ellipsis");
        if (p.hidden.length > 0 || p.scroll.w > p.scroll.cw + 1) cut += 1;
      }
    }
    expect(cut, "at least one line here is long enough to be cut with an ellipsis").toBeGreaterThan(0);
  });
});
