/*
 * data-settled (#1964 step 4): the product says when a moving surface has
 * stopped, so a spec waits on the marker rather than on time.
 *
 * `settleWhenStill(el)` takes it that `el` has just begun to open. It clears
 * data-settled, waits on the Web Animations API (every finite animation on the
 * element and under it, `finished` promises), each look taken after two
 * painted frames, until a look finds nothing moving; then it sets
 * data-settled. The frames come before every look, the first too: a motion
 * the opening starts a frame late (a mount's slide) is seen, not missed, and
 * so is motion that one motion's end starts (WebKit moves the hover onto what
 * the risen sheet now covers in the frame after the rise, and that cell's
 * transition is still the sheet settling). With nothing moving (reduced
 * motion) it is set two frames after opening. The returned function stops the
 * wait and clears the marker: call it on close. No duration, no timer.
 *
 * Only running, finite animations are waited on, the rule of the specs' own
 * finite-motion.js: an infinite one (a spinner) never finishes; a paused one
 * is held on purpose; and a finished one that fills (`animation: ... both`)
 * stays in getAnimations() with its `finished` already resolved, so waiting
 * on it again would spin.
 */

const nextFrame = () => new Promise((done) => requestAnimationFrame(() => done(undefined)));

/** @param {Animation} a */
const moving = (a) => a.playState === "running" && Number.isFinite(Number(a.effect?.getComputedTiming().endTime));

/**
 * @param {HTMLElement} el
 * @returns {() => void}
 */
export function settleWhenStill(el) {
  let live = true;
  el.removeAttribute("data-settled");
  (async () => {
    for (;;) {
      await nextFrame();
      await nextFrame();
      if (!live) return;
      const running = el.getAnimations({ subtree: true }).filter(moving);
      if (!running.length) break;
      await Promise.allSettled(running.map((a) => a.finished));
    }
    el.setAttribute("data-settled", "");
  })();
  return () => {
    live = false;
    el.removeAttribute("data-settled");
  };
}

/**
 * Marks `el` settled while `row` (which opens by wearing data-open, row.js)
 * is open and its motion has finished. Returns the teardown.
 * @param {HTMLElement} el
 * @param {HTMLElement} row
 * @returns {() => void}
 */
export function settleWithRow(el, row) {
  /** @type {(() => void) | undefined} */
  let stop;
  const sync = () => {
    stop?.();
    stop = row.hasAttribute("data-open") ? settleWhenStill(el) : undefined;
  };
  const watch = new MutationObserver(sync);
  watch.observe(row, { attributes: true, attributeFilter: ["data-open"] });
  sync();
  return () => {
    watch.disconnect();
    stop?.();
  };
}
