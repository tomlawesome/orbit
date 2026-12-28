import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { signIn, seedHousehold, READER, cleanup } from "./support/signed-in";
import { resetDatabaseBetweenSpecFiles } from "./support/database";
import { until } from "./support/until";
import { answerTo } from "./support/answers";
import { homeIsLive } from "./support/keyboard";

resetDatabaseBetweenSpecFiles();

/* #1700: what each document paints, frame by frame, on the OIDC return and the
   OIDC sign-out. The page records into console lines (a navigation discards
   anything held in the page), one JSON line per changed frame.
   #1725: only the animation-frame callback stands for a paint. The recorder's
   MutationObserver runs before the app's own pre-paint observer (app.html), so
   it can see the dial in a gap the browser never paints; its records (raf:
   false) serve the dusk/door checks, never the painted-dial ones. */

type Frame = {
  doc: string; // path of the document the browser asked for
  at: number; // the frame's place in the recording, counted from 1 (ordering, not time)
  path: string;
  body: string;
  raf: boolean; // recorded from a requestAnimationFrame callback: a frame the browser paints
  painted: boolean; // svg.dial in the DOM, visible, and every ancestor up to body visible
  dial: boolean;
  dawn: boolean;
  dusk: boolean;
};

async function recordFrames(page: Page): Promise<Frame[]> {
  const frames: Frame[] = [];
  page.on("console", (m) => {
    if (m.text().startsWith("FRAME ")) frames.push(JSON.parse(m.text().slice(6)));
  });
  await page.addInitScript(() => {
    let seq = 0;
    const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    const doc = nav ? new URL(nav.name).pathname : location.pathname;
    const last = { raf: "", dom: "" };
    const look = (raf: boolean) => {
      const dial = document.querySelector("svg.dial");
      let painted = !!dial;
      for (let el: Element | null = dial; el && painted; el = el.parentElement) {
        if (getComputedStyle(el).visibility !== "visible") painted = false;
        if (el === document.body) break;
      }
      const f = {
        doc,
        raf,
        at: (seq += 1),
        path: location.pathname,
        body: document.body?.className ?? "",
        painted,
        dial: !!dial,
        dawn: !!document.querySelector("#dawn"),
        dusk: !!document.querySelector("#dusk, .dusk"),
      };
      const key = JSON.stringify({ ...f, at: 0 });
      const src = raf ? "raf" : "dom";
      if (key !== last[src]) {
        last[src] = key;
        console.log("FRAME " + JSON.stringify(f));
      }
    };
    document.addEventListener("readystatechange", () => look(false));
    const tick = () => {
      look(true);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    new MutationObserver(() => look(false)).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["class", "style"] });
  });
  return frames;
}

const has = (f: Frame, c: string) => f.body.split(/\s+/).includes(c);

async function signedIn(page: Page): Promise<boolean> {
  return page.evaluate(async () => {
    const r = await fetch("/api/auth/session", { credentials: "same-origin", cache: "no-store" });
    return ((await r.json()) as { authenticated?: boolean }).authenticated === true;
  }).catch(() => false);
}

/* Re-sign-in, then cleanup. A re-sign-in failure never skips cleanup and
   never replaces the test's own error: it is rethrown only if the body passed. */
async function leave(page: Page, household: Parameters<typeof cleanup>[1], bodyFailed: boolean) {
  let signInError: unknown;
  try {
    if (!(await signedIn(page))) await signIn(page);
  } catch (e) {
    signInError = e;
  }
  try {
    await cleanup(page, household);
  } finally {
    if (signInError && !bodyFailed) throw signInError;
  }
}

test("sign-in through the door: no dial before the flight, no bare door during it", async ({ page }) => {
  test.setTimeout(180_000);
  await signIn(page);
  const household = await seedHousehold(page, "Frames1700");
  /* #1725: leave /home first, or its expired-session redirect races the goto */
  await page.goto("about:blank");
  await page.context().clearCookies();
  const frames = await recordFrames(page);
  let bodyFailed = true;
  try {
    await page.goto("/");
    await page.locator("#gate").click();
    await page.getByRole("link", { name: READER() }).click();
    await page.waitForURL(/\/home$/, { timeout: 30_000 });
    await expect
      .poll(() => frames.some((f) => has(f, "instrument")), { timeout: 30_000, message: "no instrument frame recorded: rAF throttled?" })
      .toBe(true);

    const home = frames.filter((f) => f.doc === "/home");
    expect(home.length, "no frames recorded on the /home document").toBeGreaterThan(0);
    const warpAt = home.findIndex((f) => has(f, "showwarp"));
    expect(warpAt, "showwarp never appeared on /home").toBeGreaterThanOrEqual(0);

    expect(home.slice(0, warpAt).some((f) => f.raf), "no animation frame recorded before showwarp: rAF throttled?").toBe(true);

    const early = home.slice(0, warpAt).find((f) => f.raf && f.painted);
    expect(early, `a painted dial before showwarp: ${JSON.stringify(early)}`).toBeUndefined();

    const bare = home.slice(warpAt).find((f) => f.dawn && f.body.trim() === "");
    expect(bare, `the door without the flight classes after showwarp: ${JSON.stringify(bare)}`).toBeUndefined();
    bodyFailed = false;
  } finally {
    await leave(page, household, bodyFailed);
  }
});

test("sign-out through the provider: the returning /logout document is staged from its first frame", async ({ page }) => {
  test.setTimeout(180_000);
  /* #2182: the landing finishes before /home is opened again: its own read
     of the households, and, where it landed on /home, home's marker. */
  const landed = answerTo(page, "GET /api/workspace");
  await signIn(page);
  await landed;
  if (new URL(page.url()).pathname === "/home") await homeIsLive(page);
  const household = await seedHousehold(page, "Frames1700b");
  /* home sets its marker once its read of the households is back, so each
     visit waits for that answer first */
  const opened = answerTo(page, "GET /api/workspace");
  await page.goto("/home");
  await opened;
  const bodyOf = page.locator("body");
  /* the app's own marker that /home has settled */
  await expect(bodyOf).toHaveAttribute("data-home-ready", "true");
  const frames = await recordFrames(page);
  let bodyFailed = true;
  try {
    const reopened = answerTo(page, "GET /api/workspace");
    await page.reload();
    await reopened;
    await expect(bodyOf).toHaveAttribute("data-home-ready", "true");
    /* #2039: the returning /logout's own session check (its onMount) proves it
       has hydrated; listen before the sign-out so an early answer is not missed.
       Ending on server-rendered markup alone let the next goto race hydration. */
    const hydrated = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/auth/session" && new URL(r.request().frame().url()).pathname === "/logout");
    /* the menu this layout draws: the desk's account card, or the phone's
       hatch sheet (#morb), whose sign-out is the same createSignOut */
    if (test.info().project.name.startsWith("mobile")) {
      await page.locator("#morb").click();
      await page.locator('.p-sheet-layer.open:has(nav[aria-label="Go to"])').getByRole("button", { name: /sign out/ }).click();
    } else {
      await page.locator("button.orb").first().click();
      await page.locator("button.signout").first().click();
    }
    await page.waitForURL(/\/logout$/, { timeout: 60_000 });
    /* #2039: keep recording until the page's own marker, the dusk beats the
       assertions below judge (showdusk and farewell on the document), not for
       a fixed time. */
    await until("a /logout frame carrying showdusk and farewell", () => frames.some((f) => f.doc === "/logout" && f.dusk && has(f, "showdusk") && has(f, "farewell")));
    await hydrated;

    /* the document the provider sent back: asked for as /logout */
    const back = frames.filter((f) => f.doc === "/logout");
    expect(back.length, "no frames recorded on the returning /logout document").toBeGreaterThan(0);
    const withDusk = back.filter((f) => f.dusk);
    expect(withDusk.length, "no dusk markup seen on /logout").toBeGreaterThan(0);
    const bad = withDusk.find((f) => !has(f, "showdusk") || !has(f, "farewell"));
    expect(bad, `dusk markup drawn before showdusk farewell: ${JSON.stringify(bad)}`).toBeUndefined();
    bodyFailed = false;
  } finally {
    await leave(page, household, bodyFailed);
  }
});

test("ordinary visit to /home paints the dial and never sets launch-owed", async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page);
  const household = await seedHousehold(page, "Frames1700c");
  const frames = await recordFrames(page);
  try {
    await page.goto("/home");
    await expect
      .poll(() => frames.some((f) => f.doc === "/home" && f.raf && f.painted), { timeout: 30_000, message: "no painted dial in an animation frame on /home: rAF throttled?" })
      .toBe(true);
    /* No wait for "nothing happened": launch-owed is only ever added at parse
       (app.html) and lifted at hydration, so the painted-dial frame above, in
       which it must already be gone or be what hid the dial, closes the window. */
    const owed = frames.find((f) => has(f, "launch-owed"));
    expect(owed, `launch-owed was set: ${JSON.stringify(owed)}`).toBeUndefined();
  } finally {
    await cleanup(page, household);
  }
});
