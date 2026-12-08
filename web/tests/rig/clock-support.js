/*
 * The rig's clock helper (#1964 step 3), lifted from the film's own waitFor /
 * playFor (tests/fidelity/tour-pocket-webkit.spec.js). A spec that waits out a
 * product hold (the flight's world wait, a 60 s resend, the descent) installs
 * Playwright's clock before the page loads and lets the page's time pass in
 * 120 ms steps, looking between steps, instead of paying for it in real time.
 * The clock is paused: nothing in the page's time passes between steps.
 * The steps are `fastForward(120)`: one frame each, so the page paints at its
 * own pace without `runFor`'s seven frames a step.
 */

const STEP = 120;
const CLOCKED = new WeakSet();

/* Playwright's own words when pauseAt is given a time the running clock has
   already passed (its clock's fast-forward refuses the past). Matched by that
   wording alone, so no other error from pauseAt is mistaken for it and
   retried. */
const PAST = "Cannot fast-forward to the past";

/** Installs the faked clock on `page` and pauses it there (#1964 section 3,
 *  pattern 1): the page's timers, frames and `Date` move only when the test
 *  moves them (waitFor, playFor, playWhile). Call before the page loads.
 *  @param {import("@playwright/test").Page} page */
export async function installClock(page) {
  await page.clock.install({ time: Date.now() });
  /* The installed clock runs from its install until paused, so it is paused a
     second ahead of the host's clock: near enough that times the server and
     the test reckon from the host's clock (a canResendAt) stay where they
     were, far enough that the pause is not already past. A host slower than
     that second tries again. */
  for (let tries = 0; ; tries += 1) {
    try {
      await page.clock.pauseAt(Date.now() + 1_000);
      break;
    } catch (error) {
      if (tries >= 2 || !String(/** @type {Error} */ (error)?.message).includes(PAST)) throw error;
    }
  }
  CLOCKED.add(page);
}

/** Whether `installClock` ran for `page`.
 *  @param {import("@playwright/test").Page} page */
export function isClocked(page) {
  return CLOCKED.has(page);
}

/* A look that a real navigation interrupts is a miss, not a failure: the next
   step looks in the new document, as `waitForFunction` would. Only
   Playwright's own wording for that counts; any other error is the
   condition's own and fails the wait at once. */
const NAVIGATED = /Execution context was destroyed|because of a navigation/;

/**
 * Waits for `fn(arg)` to be truthy in the page. On a clocked page the clock is
 * moved on 120 ms between looks; `timeout` is then the page's own (faked) ms,
 * and a miss throws, naming the last navigation error looked through, if any.
 * `pace` is real ms between steps, for a wait on something on the real
 * document timeline (a CSS transition), which the faked clock does not move.
 * On a page that is not clocked this is `waitForFunction`.
 * @param {import("@playwright/test").Page} page
 * @param {(arg: any) => any} fn @param {any} [arg] @param {{ timeout?: number, pace?: number }} [options]
 */
export async function waitFor(page, fn, arg, { timeout = 30_000, pace = 0 } = {}) {
  if (!CLOCKED.has(page)) { await page.waitForFunction(fn, arg, { timeout }); return; }
  /** @type {string | null} */
  let lastNavigation = null;
  for (let spent = 0; ; spent += STEP) {
    try {
      if (await page.evaluate(fn, arg)) return;
    } catch (error) {
      const message = String(/** @type {Error} */ (error)?.message);
      if (!NAVIGATED.test(message)) throw error;
      lastNavigation = message;
    }
    if (spent >= timeout) {
      const seen = lastNavigation ? `; last looked through: ${lastNavigation}` : "";
      throw new Error(`not reached in ${timeout} ms of the page's own time${seen}`);
    }
    await page.clock.fastForward(STEP);
    // eslint-disable-next-line no-restricted-syntax -- the pace is a real-time gap on purpose: the page's faked time must not race ahead of a slow network wait (see playWhile)
    if (pace) await new Promise((r) => setTimeout(r, pace));
  }
}

/** Lets `ms` of the page's own time pass, in 120 ms steps (rounded up).
 *  @param {import("@playwright/test").Page} page @param {number} ms */
export async function playFor(page, ms) {
  for (let spent = 0; spent < ms; spent += STEP) await page.clock.fastForward(STEP);
}

/**
 * Runs `action` (test-side work that itself waits on the page's timers or
 * frames: the shared settle in signedIn, a focusHeld read) while the page's
 * time passes in 120 ms steps, until the action settles; returns what it
 * returns, or rejects with its own error. No page-time limit of its own: the
 * rig's test guard is the hang bound (#1964 pattern 6). `pace` is real ms
 * between steps (about a frame by default), so the page's time cannot race
 * far ahead of a slow network wait. On a page that is not clocked it just
 * runs `action`.
 * @template T
 * @param {import("@playwright/test").Page} page @param {() => Promise<T>} action
 * @param {{ pace?: number }} [options]
 * @returns {Promise<T>}
 */
export async function playWhile(page, action, { pace = 16 } = {}) {
  if (!CLOCKED.has(page)) return action();
  let settled = false;
  const running = action();
  running.then(() => { settled = true; }, () => { settled = true; });
  while (!settled) {
    await page.clock.fastForward(STEP);
    // eslint-disable-next-line no-restricted-syntax -- the pace is a real-time gap on purpose: the page's faked time must not race ahead of a slow network wait
    if (!settled) await new Promise((r) => setTimeout(r, pace));
  }
  return running;
}
