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

/** Installs the faked clock on `page` and pauses it there (#1964 section 3,
 *  pattern 1): the page's timers, frames and `Date` move only when the test
 *  moves them (waitFor, playFor). Call before the page loads.
 *  @param {import("@playwright/test").Page} page */
export async function installClock(page) {
  await page.clock.install({ time: Date.now() });
  /* The installed clock runs from its install until paused, so it is paused a
     second ahead of the host's clock; a host too slow for that tries again. */
  for (let tries = 0; ; tries += 1) {
    try {
      await page.clock.pauseAt(Date.now() + 1_000);
      break;
    } catch (error) {
      if (tries >= 2 || !/past/i.test(String(/** @type {Error} */ (error)?.message))) throw error;
    }
  }
  CLOCKED.add(page);
}

/** Whether `installClock` ran for `page`.
 *  @param {import("@playwright/test").Page} page */
export function isClocked(page) {
  return CLOCKED.has(page);
}

/* A look that a navigation interrupts is a miss, not a failure: the next step
   looks in the new document, as `waitForFunction` would. */
const NAVIGATED = /Execution context was destroyed|navigat/i;

/** @param {import("@playwright/test").Page} page @param {(arg: any) => any} fn @param {any} arg */
async function look(page, fn, arg) {
  try {
    return await page.evaluate(fn, arg);
  } catch (error) {
    if (NAVIGATED.test(String(/** @type {Error} */ (error)?.message))) return false;
    throw error;
  }
}

/**
 * Waits for `fn(arg)` to be truthy in the page. On a clocked page the clock is
 * moved on 120 ms between looks; `timeout` is then the page's own (faked) ms,
 * and a miss throws. `pace` is real ms between steps, for a wait on something
 * on the real document timeline (a CSS transition), which the faked clock does
 * not move. A navigation mid-wait is looked through. On a page that is not
 * clocked this is `waitForFunction`.
 * @param {import("@playwright/test").Page} page
 * @param {(arg: any) => any} fn @param {any} [arg] @param {{ timeout?: number, pace?: number }} [options]
 */
export async function waitFor(page, fn, arg, { timeout = 30_000, pace = 0 } = {}) {
  if (!CLOCKED.has(page)) { await page.waitForFunction(fn, arg, { timeout }); return; }
  for (let spent = 0; ; spent += STEP) {
    if (await look(page, fn, arg)) return;
    if (spent >= timeout) throw new Error(`not reached in ${timeout} ms of the page's own time`);
    await page.clock.fastForward(STEP);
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
 * frames: a shared helper's `waitForTimeout`-free settle, a poll whose page
 * code awaits a frame) while the page's time passes in 120 ms steps, until the
 * action settles; returns what it returns. `timeout` is the page's own (faked)
 * ms; past it, it throws. On a page that is not clocked it just runs `action`.
 * @template T
 * @param {import("@playwright/test").Page} page @param {() => Promise<T>} action
 * @param {{ timeout?: number, pace?: number }} [options]
 * @returns {Promise<T>}
 */
export async function playWhile(page, action, { timeout = 30_000, pace = 0 } = {}) {
  if (!CLOCKED.has(page)) return action();
  let settled = false;
  const running = action().finally(() => { settled = true; });
  running.catch(() => {});
  for (let spent = 0; !settled; spent += STEP) {
    if (spent >= timeout) throw new Error(`still running after ${timeout} ms of the page's own time`);
    await page.clock.fastForward(STEP);
    await new Promise((r) => setTimeout(r, pace));
  }
  return running;
}
