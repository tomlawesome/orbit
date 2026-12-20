import { finiteMotionSettled } from "./finite-motion.js";

/**
 * The page coming to rest on a FAKED clock (#1914, #1973). Its frames are
 * the faked clock's, so the clock is stepped along until the page-side wait
 * (finite-motion.js) answers. The steps outlast that wait's 20 s bound by
 * 2 s, so a wait that cannot end ends by the bound's own answer, not a test
 * timeout.
 *
 * `stopWhen` (#1973): the film moves only while the test steps the clock, so
 * a moment the test must act in (the reader's tap on /create) can open and
 * close inside one settle. When the in-page predicate is true -- checked
 * before the first step and after each one -- the stepping stops at once and
 * the caller acts while the moment lasts.
 *
 * @param {import("@playwright/test").Page} page
 * @param {{ stopWhen?: (() => unknown) | null }} [options]
 * @returns {Promise<"settled" | "stopped">}
 */
export async function settledOnClock(page, { stopWhen = null } = {}) {
  const open = async () => Boolean(stopWhen && (await page.evaluate(stopWhen)));
  if (await open()) return "stopped";
  let done = false;
  const wait = finiteMotionSettled(page).finally(() => { done = true; });
  /* a stop leaves the page-side wait running; its answer is not needed */
  wait.catch(() => {});
  for (let i = 0; i < 440 && !done; i++) {
    await page.clock.fastForward(50);
    /* CSS animations and transitions run on the real document timeline, which
       the faked clock does not move: letting the finite ones end between steps
       keeps the film from running far ahead of what the sampler sees */
    await finiteCssEnded(page);
    if (await open()) return "stopped";
  }
  await wait;
  return "settled";
}

/** Resolves once every finite CSS animation or transition now running has ended (their own end event).
 *  @param {import("@playwright/test").Page} page */
export const finiteCssEnded = (page) => page.evaluate(async () => {
  /* one rendered frame first, so a transition the step just triggered exists; a 1 ms animation on
     the document timeline ends on a real frame (the film's clock fires requestAnimationFrame only
     when a step runs it, so it cannot be the frame here) */
  await document.documentElement.animate([{}, {}], 1).finished;
  await Promise.all(document.getAnimations()
    .filter((a) => a.playState === "running" && Number.isFinite(Number(a.effect?.getComputedTiming().endTime)))
    .map((a) => a.finished.catch(() => {})));
});
// Verified only in Chromium here; it still needs a WebKit run in CI.
