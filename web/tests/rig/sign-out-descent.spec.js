import { expect, test } from "@playwright/test";

import { APP, onPhone, signedIn } from "./a11y-support.js";
import { installClock, playWhile, waitFor } from "./clock-support.js";

/** The page leaving (30 s) and /logout (30 s) follow a settle of seconds, per size and world mode. */
const SIGN_OUT_WORLD_TEST_MS = 240_000;
/** The page leaving (30 s) and /logout (30 s) follow a settle of seconds; the rig's RIG_TEST_MS cannot hold them. */
const SIGN_OUT_TEST_MS = 120_000;

/** How long the descent film may take to start playing (the orb to appear); value unchanged by #2039, its own reason not recorded. */
const DESCENT_PLAYS_MS = 60_000;
/** How long each step of sign-out (dusk, menu closing, /logout, page gone) may take; value unchanged by #2039, its own reason not recorded. */
const SIGN_OUT_SETTLES_MS = 30_000;
/** How long the launch film may take to end (body loses .launching) in page time; value unchanged by #2039, its own reason not recorded. */
const LAUNCH_ENDS_MS = 150_000;

/** @typedef {import("@playwright/test").Page} Page */

/*
 * SIGNING OUT PLAYS THE DESCENT, ALL THE WAY TO THE DUSK (#1262, #1253), moved
 * to the rig (ADR-0039, #1611) from tests/e2e/sign-out-descent.spec.ts.
 *
 * #1262: the owner signed out from home's menu on a real GPU and the page
 * stuck: the descent played, the menu stayed open over it, and the dusk and its
 * /logout never came. #1253 (owner, 2026-10-07): "signing out should always
 * play the reverse flight. No matter where you are." With the motion on, the
 * reader must see the menu go, the descent start and end, the dusk, the
 * address /logout and "Sign back in" -- from home and from another page.
 *
 * The fixture app has no session, and its /api/auth/logout runs the real
 * engine code, so each test answers that one write itself with "no provider
 * session to end" (`redirectTo: null`, what a local-only instance answers);
 * everything the page does after the answer is the product's own. The provider
 * half of the sign-out (the end-session address) is in
 * tests/integration/auth-session-contracts.test.ts.
 *
 * THE WORLD, FORCED (test-only, nothing in the product). This host has no
 * GPU: fitness.js refuses software renderers, so the WebGL2 path would never
 * run here. `forceWorld` makes the browser look fit from inside the page so
 * the voyage is made and drawn beneath the descent. Where the browser has no
 * WebGL2 the same run walks the canvas fallback.
 *
 * Home's walk keeps the stack version's arrival: the launch marker set before
 * the page loads, the ascent waited out, so the world is readied on the page
 * that signs out. /settings is reached plainly, as it was.
 */
/* "With the motion on": the descent is what is judged, so this file opts out
   of the rig's reduced-motion default (#1964). */
test.use({ baseURL: APP, reducedMotion: "no-preference" });

/* #1964 step 3: the ascent's hold, the descent and the journey's beats run on
   the page's own clock, so each test installs Playwright's clock before load
   and lets that time pass in 120 ms steps (clock-support.js) rather than
   waiting it out in real seconds. The menu's layer and the dusk fade on CSS
   transitions, on the real document timeline the faked clock does not move,
   so those waits step at a real PACE. Bounds are the page's own (faked) ms. */
const JOURNEY_MS = 45_000;
const PACE = 50;

/** Lets the page's time pass until the menu is closed (desk) or hidden (pocket).
 *  @param {Page} page @param {boolean} desk @param {string} selector the menu's */
const untilMenuGone = (page, desk, selector) => waitFor(page, ({ desk, selector }) => {
  const el = document.querySelector(selector);
  if (desk) return !el || !el.classList.contains("open");
  return !el || el.getClientRects().length === 0 || getComputedStyle(el).visibility === "hidden";
}, { desk, selector }, { timeout: JOURNEY_MS, pace: PACE });

/** Lets the page's time pass until the address is /logout. @param {Page} page */
const untilLogout = (page) => waitFor(page, () => /\/logout$/.test(location.pathname), undefined, { timeout: JOURNEY_MS, pace: PACE });

/* Desk from 840px (home/+page.svelte DESK); below it the pocket's hatch,
   whose sign-out plays the same descent (owner, 2026-10-07, on an iPhone:
   "the dice didn't happen in reverse"). The owner's window was narrow, so a
   narrow desk is walked as well as a wide one. The phone project walks the
   phone size once; the desktop project walks all three widths, the 400px one
   included (a desk browser narrowed to the pocket's dialect, as the stack
   suite's desktop project did). */
const WIDTHS = [
  { label: "phone-narrow", width: 400, height: 860 },
  { label: "narrow desk", width: 960, height: 760 },
  { label: "wide desk", width: 1280, height: 800 },
];

/** @param {Page} page */
async function forceWorld(page) {
  await page.addInitScript(() => {
    /* The forced world is drawn by the runner's software renderer, which a
       real browser's fitness check would refuse, so the canvases are drawn at
       half size each way; this spec judges the order of the descent, not the
       pixels (#2006). */
    Object.defineProperty(window, "devicePixelRatio", { get: () => 0.5, configurable: true });
    if (typeof WebGL2RenderingContext === "undefined") return;
    const proto = WebGL2RenderingContext.prototype;
    const getParameter = proto.getParameter;
    proto.getParameter = /** @type {typeof proto.getParameter} */ (function (/** @type {number} */ p) {
      if (p === 0x9246 /* UNMASKED_RENDERER_WEBGL */) return "e2e forced renderer";
      return getParameter.call(this, p);
    });
    const readPixels = /** @type {(...a: unknown[]) => void} */ (proto.readPixels);
    proto.readPixels = /** @type {typeof proto.readPixels} */ (function (/** @type {unknown[]} */ ...a) {
      if (a[2] === 1 && a[3] === 1) return;
      return readPixels.apply(this, a);
    });
    const getContext = /** @type {(...a: unknown[]) => unknown} */ (HTMLCanvasElement.prototype.getContext);
    HTMLCanvasElement.prototype.getContext = /** @type {typeof HTMLCanvasElement.prototype.getContext} */ (function (/** @type {unknown} */ type, /** @type {Record<string, unknown> | undefined} */ attrs) {
      if (type === "webgl2" && attrs) {
        const { failIfMajorPerformanceCaveat: _drop, ...rest } = attrs;
        return getContext.call(this, type, rest);
      }
      return getContext.call(this, type, attrs);
    });
  });
}

/**
 * What the descent drew on, recorded from inside the page at its warp, and
 * every class the body passed through on the way (#1716). The journey's clock
 * runs every beat that is due in one frame (door/journey.js), and the descent
 * keeps real time, so after one long frame `withdrawing` is put on and taken
 * off again before an observer looking only at the classes now on the body
 * runs. Each mutation record's old value is the body as it stood before that
 * change, so the records together name every state it was in, in order; the
 * order is counted in steps, since a frame-long batch has one timestamp.
 * @param {Page} page
 */
async function watchDescent(page) {
  await page.addInitScript(() => {
    const seen = { world: false, warp: false, step: 0, withdrawStep: 0, farewellStep: 0 };
    /** @type {any} */ (window).__descent = seen;
    /** @param {string} classes one state the body was in */
    const passed = (classes) => {
      const c = ` ${classes} `;
      seen.step += 1;
      if (!seen.withdrawStep && c.includes(" withdrawing ")) seen.withdrawStep = seen.step;
      if (!seen.farewellStep && c.includes(" farewell ")) seen.farewellStep = seen.step;
    };
    const watch = () => new MutationObserver((records) => {
      for (const r of records.slice(1)) passed(r.oldValue ?? "");
      const b = document.body;
      passed(b.className);
      if (b.classList.contains("showwarp") && b.classList.contains("dispersing")) {
        seen.warp = true;
        const gl = document.getElementById("warpgl");
        if (gl && gl.isConnected && gl.style.visibility !== "hidden") seen.world = true;
      }
    }).observe(document.body, { attributes: true, attributeFilter: ["class"], attributeOldValue: true });
    if (document.body) watch(); else addEventListener("DOMContentLoaded", watch);
  });
}

/**
 * The write this test owns: the sign-out, answered as a local-only instance
 * answers it (no provider session to end).
 * @param {Page} page
 */
async function answerSignOut(page) {
  await page.route("**/api/auth/logout*", (route) => route.fulfill({ json: { redirectTo: null }, headers: { "cache-control": "no-store" } }));
}

/**
 * Opens whichever menu this width draws and returns it and its sign-out control.
 * @param {Page} page @param {boolean} desk @param {string} pocketOrb
 */
async function openMenu(page, desk, pocketOrb) {
  /* the orb takes clicks once the landing's beats hand the chrome back
     (home.css body.bare / body.instrument): the page's time is let pass until
     a click at its centre would reach it, as the click's own retries waited */
  await waitFor(page, (selector) => {
    const orb = document.querySelector(selector);
    const box = orb?.getBoundingClientRect();
    const hit = box && box.width ? document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2) : null;
    return Boolean(orb && hit && (orb === hit || orb.contains(hit)));
  }, desk ? "button.orb" : pocketOrb, { timeout: DESCENT_PLAYS_MS, pace: PACE });
  if (desk) {
    await page.locator("button.orb").click();
    const menu = page.locator("#account");
    await expect(menu).toHaveClass(/open/);
    return { menu, signOut: menu.locator("button.signout") };
  }
  await page.locator(pocketOrb).click();
  const menu = page.locator('.p-sheet-layer:has(nav[aria-label="Go to"])');
  await expect(menu).toHaveClass(/open/);
  return { menu, signOut: menu.getByRole("button", { name: /sign out/ }) };
}

/** The dusk itself, drawn (toBeVisible alone ignores opacity: the dusk is on the page from the first beat at opacity 0). @param {Page} page @param {string} tag */
const duskArrives = async (page, tag) => {
  await waitFor(page, () => {
    const d = document.getElementById("dusk");
    return d !== null && getComputedStyle(d).opacity === "1";
  }, undefined, { timeout: JOURNEY_MS, pace: PACE });
  await expect.poll(() => page.evaluate(() => {
    const d = document.getElementById("dusk");
    return d ? getComputedStyle(d).opacity : "absent";
  }), { message: `${tag}: the dusk never arrived`, timeout: SIGN_OUT_SETTLES_MS }).toBe("1");
};

for (const size of WIDTHS) {
  for (const world of [true, false]) {
    // #2006: the narrow desk with the world forced is quarantined at its third
    // sighting (agent-infra#30); the other variants stay in the gate.
    const quarantined = size.label === "narrow desk" && world;
    test(`sign out from home's menu reaches the dusk (${size.label}, ${world ? "world forced" : "as the browser is"})`, { tag: quarantined ? "@quarantine" : [] }, async ({ page }, info) => {
      // eslint-disable-next-line no-restricted-properties -- a limit the rig default cannot give: the page leaving (30 s) and /logout (30 s) follow a settle of seconds, per size and world mode
      test.setTimeout(SIGN_OUT_WORLD_TEST_MS);
      const phone = onPhone(info);
      const desk = size.width >= 840;
      test.skip(phone && desk, "a phone has no desk");
      test.skip(phone && !world, "a phone walks it once");
      if (!phone) await page.setViewportSize({ width: size.width, height: size.height });
      await installClock(page);
      if (world) await forceWorld(page);
      await watchDescent(page);
      await answerSignOut(page);
      const errors = /** @type {string[]} */ ([]);

      /* The reader arrives the way a real sign-in does, with the launch marker
         set (arrival.js), so home plays its ascent first and readies the
         flight's world on that same page, as the owner's had. */
      await page.addInitScript(() => sessionStorage.setItem("orbit-launch", "departed"));
      /* Home says it is ready only once the ascent's world chores let it
         (#2006): on a slow runner that is past the 15 s action default the
         static-page helper waits under, so readiness joins the climb's own
         wait (owner's answer 136a). */
      await playWhile(page, () => page.goto("/home", { waitUntil: "load" }), { pace: PACE });
      await waitFor(page, () => document.body.dataset.homeReady === "true" && !document.body.classList.contains("launching"), undefined, { timeout: LAUNCH_ENDS_MS, pace: PACE });
      page.on("pageerror", (e) => errors.push(String(e)));
      const { menu, signOut } = await openMenu(page, desk, "#morb");
      await menu.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));

      /* one click (owner, 2026-10-06): the plain sign-out no longer arms */
      await signOut.click();

      /* the menu closes by itself as the sign-out starts. It closes once the
         server has ended the session (sign-out.svelte.js), the hatch's after
         its history entry is off, and its layer hides on a transition that
         only moves as frames are drawn: on a busy runner drawing the forced
         world in software that was past the default 5 s (#1716), so the end
         state is waited for as long as the dusk is */
      await untilMenuGone(page, desk, desk ? "#account" : '.p-sheet-layer:has(nav[aria-label="Go to"])');
      if (desk) await expect.soft(menu, "#1262: the menu is still open after sign-out started").not.toHaveClass(/open/, { timeout: SIGN_OUT_SETTLES_MS });
      else await expect(menu, "#1262: the menu is still open after sign-out started").toBeHidden({ timeout: SIGN_OUT_SETTLES_MS });
      await duskArrives(page, "#1262");
      await untilLogout(page);
      await expect(page, "#1262: the address never became /logout").toHaveURL(/\/logout$/, { timeout: SIGN_OUT_SETTLES_MS });
      await expect(page.getByRole("link", { name: "Sign back in" })).toBeVisible();

      const drawn = await page.evaluate(() => /** @type {any} */ (window).__descent ?? null);
      console.log(`#1262 ${info.project.name} ${size.label}: descent ${drawn?.warp ? (drawn.world ? "over the WebGL2 world" : "on the canvas") : "not seen"}`);
      /* The descent is not timed (#1447): how long its frames take depends on
         the machine, and the behaviour is that it plays, reaches the dusk and
         leaves for /logout, all asserted above; on the faked clock (#1964) its
         time is not the machine's anyway. It must still be seen to start and
         end, in the right order. */
      expect(drawn?.withdrawStep && drawn?.farewellStep, "#1262: the descent was not seen to start and end").toBeTruthy();
      expect((drawn?.farewellStep ?? 0) - (drawn?.withdrawStep ?? 0), "#1262: the descent ended before it started").toBeGreaterThan(0);
      if (desk && world && info.project.name === "rig-desktop") {
        expect(drawn?.world, "#1262: the forced world was not drawn beneath the descent").toBe(true);
      }
      expect(errors, "#1262: the page threw during the sign-out").toEqual([]);
    });
  }
}

/** Whether the page is still drawn over the dusk: "gone", "still showing" or
 *  "nothing drawn"; given `want`, whether it is that. Runs in the page. @param {string | null} want */
const pageOverDusk = (want) => {
  const drawn = [...document.querySelectorAll("main, [role=main], .orb, .p-chrome")]
    .filter((el) => el.getClientRects().length > 0 && !el.closest("#dusk"));
  const standing = drawn.filter((el) => {
    for (let e = /** @type {Element | null} */ (el); e; e = e.parentElement) {
      const c = getComputedStyle(e);
      if (c.visibility === "hidden" || c.opacity === "0") return false;
    }
    return true;
  });
  const state = drawn.length === 0 ? "nothing drawn" : standing.length ? "still showing" : "gone";
  return want ? state === want : state;
};

/*
 * #1253: Chrome's menu (every desk page but home) revoked and then walked to
 * /logout with no descent, so the dusk was never flown to. Signed out from
 * /settings, with the motion on, the reader must see the descent start and
 * end, the dusk, the address /logout and "Sign back in", as from home.
 */
// #2089: the phone-narrow variant is quarantined at its third sighting
// (agent-infra#30); the other variants stay in the gate.
for (const size of WIDTHS.filter((s) => s.label !== "narrow desk")) {
  test(`sign out from another page's menu plays the descent (${size.label})`, { tag: size.label === "phone-narrow" ? "@quarantine" : [] }, async ({ page }, info) => {
    /* The stack suite gave this 240 s. Its own waits here are the dusk (30 s),
       the page leaving (30 s) and /logout (30 s), after a state that settles in
       a few seconds; the default 30 s cannot hold them, 120 s holds them all
       and the setup with room on a busy host. */
    // eslint-disable-next-line no-restricted-properties -- a limit the rig default cannot give: the page leaving (30 s) and /logout (30 s) follow a settle of seconds; the rig's RIG_TEST_MS cannot hold them
    test.setTimeout(SIGN_OUT_TEST_MS);
    const phone = onPhone(info);
    const desk = size.width >= 840;
    test.skip(phone && desk, "a phone has no desk");
    if (!phone) await page.setViewportSize({ width: size.width, height: size.height });
    await installClock(page);
    await watchDescent(page);
    await answerSignOut(page);
    const errors = /** @type {string[]} */ ([]);

    await playWhile(page, () => signedIn("/settings", "any-dialect")(page), { pace: PACE });
    page.on("pageerror", (e) => errors.push(String(e)));
    const { menu, signOut } = await openMenu(page, desk, "button.porb");
    await menu.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));

    await signOut.click();

    /* the menu closes as the sign-out starts (#1262) */
    await untilMenuGone(page, desk, desk ? "#account" : '.p-sheet-layer:has(nav[aria-label="Go to"])');
    if (desk) await expect.soft(menu, "#1253: the menu is still open after sign-out started").not.toHaveClass(/open/);
    else await expect(menu, "#1253: the menu is still open after sign-out started").toBeHidden();
    await duskArrives(page, "#1253");
    /* and the page has left with the descent (home's own beats): settings'
       content, the desk's or the phone's, is not left standing over the
       dusk. Its main region and the menu's orb or top bar are looked for where drawn (the desk's
       .page, the phone's main), and at least one must be drawn at all, or
       a width whose other dialect is display:none would pass for nothing. */
    await waitFor(page, pageOverDusk, "gone", { timeout: JOURNEY_MS, pace: PACE });
    await expect.poll(() => page.evaluate(pageOverDusk, null), { message: "#1253: the page is still showing over the dusk", timeout: SIGN_OUT_SETTLES_MS }).toBe("gone");
    await untilLogout(page);
    await expect(page, "#1253: the address never became /logout").toHaveURL(/\/logout$/, { timeout: SIGN_OUT_SETTLES_MS });
    await expect(page.getByRole("link", { name: "Sign back in" })).toBeVisible();

    const drawn = await page.evaluate(() => /** @type {any} */ (window).__descent ?? null);
    expect(drawn?.withdrawStep && drawn?.farewellStep, "#1253: the descent was not seen to start and end").toBeTruthy();
    expect((drawn?.farewellStep ?? 0) - (drawn?.withdrawStep ?? 0), "#1253: the descent ended before it started").toBeGreaterThan(0);
    expect(errors, "#1253: the page threw during the sign-out").toEqual([]);
  });
}
