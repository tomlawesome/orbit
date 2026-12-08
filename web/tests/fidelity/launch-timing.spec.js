import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, test } from "@playwright/test";

import { THEME_PACKS } from "../../src/lib/theme.js";
import { APP, settle } from "./pocket-states.js";

/*
 * #873 step 1: measure the launch hand-off before anything about it changes.
 *
 * #1263 CHANGED WHAT THE HAND-OFF IS. The arrival now flies once, on `/`,
 * before anything is asked, and the create questions stand in the belong
 * card's drawer: Create goes to /home with no launch marker, no reclaim and no
 * second climb. So the "create" phase below is now the drawer's Create to the
 * navigation, and the "home" phase is home's ordinary arrival (POL-1's dial
 * coming in), not an ascent. The two phases and the report's shape are kept
 * so the benchmark run keeps working; the numbers on either side of
 * #1263 are not like for like. The text below describes the hand-off as it
 * was until then.
 *
 * "The launch" is the create card's hand-off into the flight (Arrival.svelte,
 * `submit()`): on success the login ring shrinks from the card's 500px to the
 * login ring's own 302.4px in place while the login chrome (hidden while the
 * card showed) fades back in, both riding CSS transitions started together.
 * `body.reclaimed` starts them; `location.assign("/home")` fires 620ms later
 * (arrival.js's `markLaunch`, read back by /home's `consumeLaunch()`), and
 * /home then plays the live, un-pinned ascent (`Flight.ascend()`,
 * timeline.js's ASCENT_BASE) over its own data.
 *
 * Nothing today measures whether that hand-off actually holds 60fps. The
 * fidelity gate (screens.spec.js) freezes every CSS animation before its one
 * screenshot, by design (see its own header comment) — it can prove the
 * hand-off's start and end states are pixel-correct, never that the motion
 * between them was smooth. This spec is the other half: it drives the real,
 * live hand-off and the ascent's opening beats, and records the actual
 * requestAnimationFrame interval between every frame the browser painted.
 *
 * It makes no smoothness verdict and changes no timing, easing or transform —
 * see docs/launch-animation-timings.md for the numbers and what they
 * implicate. This file only has to keep collecting them the same way, run
 * after run.
 *
 * Where it runs changed on #1048: this is the `launch-timing` Playwright
 * project, not the `fidelity` one, so the per-merge-request visual gate no
 * longer collects it. It runs by hand on a quiet host
 * (scripts/dev/run-benchmarks.sh, which runs `pnpm --filter orbit-web
 * launch-timing`), no longer from a CI job, because "the same way, run after run" is exactly
 * what a shared machine could not give it.
 */


/*
 * Where each pack's numbers are left for something other than a human to read
 * (#1048). The console line below is still what docs/launch-animation-timings
 * .md is written from; this is the same summary as JSON, one file per pack,
 * so a by-hand run's numbers can be carried forward and the next run's set
 * beside them. One file per pack rather than one
 * shared file because these tests run in sequence in one worker and a shared
 * file would need locking to stay honest about that.
 */
const REPORT_DIR =
  process.env.ORBIT_LAUNCH_TIMING_DIR ??
  join(dirname(fileURLToPath(import.meta.url)), "..", "..", "test-results", "launch-timing");

/*
 * Every pack in play (src/lib/theme.js's THEME_PACKS), because switching one
 * is cheap: screens.spec.js's `capture()` already does it by writing
 * `orbit-theme` into localStorage before the app's first paint, so this does
 * the same rather than inventing a second mechanism.
 *
 * "Both dial dialects" from the issue does NOT apply to this screen: the
 * desk/pocket split (CON-10) is a viewport media query scoped to home's own
 * dial, and grepping flight.css, ringcard.css and arrival.css for `@media`
 * turns up only `prefers-reduced-motion` — nothing viewport-conditional. The
 * create card and the ring it hands off into render one way regardless of
 * viewport, so there is no second dialect of this hand-off to measure. Said
 * plainly in docs/launch-animation-timings.md rather than left implicit.
 */

/*
 * Runs inside the page, installed before its first script so it never misses
 * an early frame. Samples performance.now() — an ABSOLUTE clock, not
 * relative to page load — on every animation frame for up to 4s of that
 * page's own wall time on the create page, and from /home until its window
 * closes (bounding memory and run length rather than trusting a specific
 * beat to end on time — the whole point is not assuming that).
 * Absolute, because the create page sits idle for a few real seconds while
 * the test navigates, waits for it to settle and fills the field before ever
 * clicking Create: only frames from the click onward are the 620ms hand-off,
 * so `window.__submitAt` (set the instant before the click, below) is what
 * the analysis actually windows on, not "since this page loaded".
 *
 * `location.assign("/home")` tears the create document down mid-sequence, so
 * its samples are flushed onto sessionStorage on `pagehide` — same-origin
 * sessionStorage survives that navigation — tagged with which phase
 * collected them and the click time, if any. /home's own phase flushes
 * itself 1.8s after `body[data-home-ready]` appears, timed here in the page
 * (see the test for why), and carries that moment as `homeReadyAt`.
 */
function installFrameLog() {
  const KEY = "orbit-launch-frame-log";
  const phase = location.pathname === "/home" ? "home" : "create";
  /** @type {number[]} */
  const samples = [];
  /* The home window, set once: the timer below and the record both use it. */
  const HOME_WINDOW_MS = 1800;
  let flushed = false;
  /** @type {number | null} */
  let homeReadyAt = null;
  /* The create phase is bounded by its own 4s of wall time. The home phase
     is bounded by its flush instead (G4-R2): it records until the window it
     is timing has closed, 1.8s after home-ready however late that comes, and
     the long cap is only the limit on a home that never becomes ready. */
  const stopAt = performance.now() + (phase === "home" ? 60000 : 4000);
  function tick(/** @type {number} */ t) {
    if (flushed) return;
    samples.push(t);
    if (t < stopAt) requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
  /* `reason` says what ended the recording: the home window's own timer
     ("window") or the page going away ("pagehide"). */
  function flush(/** @type {string} */ reason) {
    if (flushed) return;
    flushed = true;
    const prior = JSON.parse(sessionStorage.getItem(KEY) ?? "[]");
    prior.push({ phase, samples, submitAt: /** @type {any} */ (window).__submitAt ?? null, homeReadyAt, stoppedBy: reason, windowMs: phase === "home" ? HOME_WINDOW_MS : null });
    sessionStorage.setItem(KEY, JSON.stringify(prior));
  }
  addEventListener("pagehide", () => flush("pagehide"));
  if (phase === "home") {
    const seen = new MutationObserver(() => {
      if (document.body?.dataset.homeReady !== "true") return;
      seen.disconnect();
      homeReadyAt = performance.now();
      // eslint-disable-next-line no-restricted-syntax -- measures the home window: the 1.8s the frames are recorded for
      setTimeout(() => flush("window"), HOME_WINDOW_MS);
    });
    /* `document`, not its root element: this runs before the page has one. */
    seen.observe(document, { subtree: true, attributes: true, attributeFilter: ["data-home-ready"] });
  }
}

/** @param {number[]} samples absolute performance.now() rAF timestamps */
function intervalsOf(samples) {
  /** @type {number[]} */
  const out = [];
  for (let i = 1; i < samples.length; i++) out.push(samples[i] - samples[i - 1]);
  return out;
}

/** @param {number[]} values */
function summarise(values) {
  if (values.length === 0) return { count: 0, max: 0, mean: 0, over32: 0, over50: 0 };
  const sum = values.reduce((a, b) => a + b, 0);
  return {
    count: values.length,
    max: Math.round(Math.max(...values) * 100) / 100,
    mean: Math.round((sum / values.length) * 100) / 100,
    /* >32ms: this frame missed more than one 60fps vsync (16.7ms) — a visibly
       dropped frame. >50ms: missed three or more — the kind the owner
       reported as a stutter, not just unevenness. */
    over32: values.filter((v) => v > 32).length,
    over50: values.filter((v) => v > 50).length,
  };
}

/* G4-R2: the home window is 1.8s after home-ready, and the recorder has to
   still be recording when a late home-ready opens it. A bare page at /home
   whose home-ready comes after the create phase's 4s would have ended the
   recording before the window opened. */
test("the frame recorder keeps recording until the home window closes, however late home is ready", async ({ page }) => {
  test.setTimeout(60_000);
  await page.route(`${APP}/home`, (route) =>
    route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>home</title><body></body>" }));
  await page.addInitScript(installFrameLog);
  await page.goto(`${APP}/home`, { waitUntil: "load" });
  await page.waitForFunction(() => performance.now() > 5000);
  await page.evaluate(() => { document.body.dataset.homeReady = "true"; });
  await page.waitForFunction(
    () => (JSON.parse(sessionStorage.getItem("orbit-launch-frame-log") ?? "[]")).some((/** @type {any} */ r) => r.phase === "home"),
    undefined,
    { timeout: 20_000 },
  );
  const home = (await page.evaluate(() => JSON.parse(sessionStorage.getItem("orbit-launch-frame-log") ?? "[]")))
    .find((/** @type {any} */ r) => r.phase === "home");
  expect(home.homeReadyAt, "expected the page to have noted body[data-home-ready]").not.toBeNull();
  const windowMs = home.samples[home.samples.length - 1] - home.homeReadyAt;
  expect(windowMs, "the recording ran on through the whole 1.8s after a late home-ready").toBeGreaterThanOrEqual(1800 - 500);
});

for (const pack of THEME_PACKS) {
  test(`launch hand-off frame timings — ${pack} pack`, async ({ page }) => {
    test.setTimeout(60_000);

    await page.addInitScript(installFrameLog);
    /* Same mechanism screens.spec.js's capture() uses: the app reads
       `orbit-theme` before its first paint, so the pack is in force for the
       whole hand-off rather than swapped in after layout. */
    await page.addInitScript((/** @type {string} */ chosen) => {
      try {
        localStorage.setItem("orbit-theme", chosen);
      } catch {
        /* storage refused: the default pack stands, same fallback capture() takes */
      }
    }, pack);

    await page.goto(`${APP}/?arrival=newcomer&drawer=1`, { waitUntil: "load" });
    /* Same settle condition screens.spec.js's "newcomer-drawer" entry uses:
       the question arrived at, with the drawer's fields in the card. */
    await page.waitForFunction(
      () =>
        document.body.classList.contains("belong") &&
        Boolean(document.querySelector(".nf .belong #hhname")),
    );

    await page.fill("#hhname", "Measured Household");
    await expect(page.locator("#gobtn")).toBeEnabled();
    /* The hand-off's own t=0: everything from here to `body.reclaimed`'s
       620ms is the window the issue is about. */
    await page.evaluate(() => {
      /** @type {any} */ (window).__submitAt = performance.now();
    });
    await page.click("#gobtn");

    /* Arrival.svelte's submit() navigates (#1263: no reclaim any more). */
    await page.waitForURL(/\/home(?:$|[/?#])/, { timeout: 20_000 });
    await page.waitForLoadState("load");
    /* Lets home's arrival run live: the page says it can answer (#1064),
       then the home phase is flushed a fixed 1.8s later. Fixed, not "until
       settle returns", because the promotion gate compares these counts and
       the max with the previous candidate's over the same 1.8s window; a
       window as long as settle takes on that machine would drift against
       it. The page times the window itself (installFrameLog notes the
       moment and flushes from its own 1.8s timer), so no round trip to the
       test runner sits inside it. settle then waits out whatever is still
       running. Frame counts below are only reported, never judged. */
    await page.waitForFunction(
      () => (JSON.parse(sessionStorage.getItem("orbit-launch-frame-log") ?? "[]")).some((/** @type {any} */ r) => r.phase === "home"),
      undefined,
      { timeout: 20_000 },
    );
    const report = await page.evaluate(() => JSON.parse(sessionStorage.getItem("orbit-launch-frame-log") ?? "[]"));
    await settle(page);

    const createPhase = report.find((/** @type {any} */ r) => r.phase === "create");
    const homePhase = report.find((/** @type {any} */ r) => r.phase === "home");
    expect(createPhase?.samples?.length ?? 0, "expected frames captured on the arrival (Create to the navigation)").toBeGreaterThan(0);
    expect(homePhase?.samples?.length ?? 0, "expected frames captured on /home (its ordinary arrival)").toBeGreaterThan(0);
    expect(createPhase?.submitAt, "expected the click timestamp to have been recorded").not.toBeNull();

    /* The home window is a fixed 1.8s after body[data-home-ready], not
       "until settle returned": the recording must have been ended by the
       page's own 1.8s window timer, not by the page going away. That is the
       stop reason, which a busy runner cannot change; the old upper bound on
       the last sample's time was a wall-clock check that failed under load.
       A loaded runner can leave a gap of a frame or more before the flush,
       so the last sample may come short of 1.8s on a correct build; and the
       recorder stops itself only when the window closes (installFrameLog),
       however late home-ready comes; the test above this loop checks that
       (G4-R2). */
    expect(homePhase.homeReadyAt, "expected the page to have noted body[data-home-ready]").not.toBeNull();
    expect(homePhase.stoppedBy, "the home recording must end on its own 1.8s window, not when the page went away").toBe("window");
    expect(homePhase.windowMs, "the window the recorder timed is the 1.8s the promotion gate compares over").toBe(1800);

    /* Only frames from the click onward are the hand-off; everything before
       is the test setup sitting idle on the settled card. */
    const handoffSamples = createPhase.samples.filter((/** @type {number} */ t) => t >= createPhase.submitAt);
    const createIntervals = intervalsOf([createPhase.submitAt, ...handoffSamples]);
    const homeIntervals = intervalsOf(homePhase.samples);

    const measured = {
      pack,
      create: { ...summarise(createIntervals), raw: createIntervals.map((n) => Math.round(n * 100) / 100) },
      home: { ...summarise(homeIntervals), raw: homeIntervals.map((n) => Math.round(n * 100) / 100) },
    };

    /* The report a human reads: docs/launch-animation-timings.md is built
       from this, pack by pack, run by hand and copied in — not asserted on,
       because a smoothness verdict is the next step's call, not this one's. */
    console.log(`LAUNCH_TIMING ${JSON.stringify(measured)}`);

    /* And the same numbers for the promotion gate to keep (#1048). Still no
       verdict here: the comparison is the job's, and it needs the previous
       release candidate's file to make one. */
    mkdirSync(REPORT_DIR, { recursive: true });
    writeFileSync(join(REPORT_DIR, `${pack}.json`), `${JSON.stringify(measured, null, 2)}\n`, "utf8");
  });
}
