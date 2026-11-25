/*
 * data-settled (#1964 step 4): the product says when a moving surface has
 * stopped, so a spec waits on the marker rather than on time.
 *
 * `settleWhenStill(el)` takes it that `el` has just begun to open. It clears
 * data-settled, waits on the Web Animations API (every finite animation on the
 * element and under it, `finished` promises, again until none is left, since a
 * transition can start another), then sets data-settled. With nothing moving
 * (reduced motion) that is at once. The returned function stops the wait and
 * clears the marker: call it on close. No duration, no timer.
 *
 * Infinite animations (a spinner) never finish, so they are not waited on.
 */

/** @param {Animation} a */
const finite = (a) => a.effect?.getComputedTiming().endTime !== Infinity;

/**
 * @param {HTMLElement} el
 * @returns {() => void}
 */
export function settleWhenStill(el) {
  let live = true;
  el.removeAttribute("data-settled");
  (async () => {
    for (;;) {
      const moving = el.getAnimations({ subtree: true }).filter(finite);
      if (!moving.length) break;
      await Promise.allSettled(moving.map((a) => a.finished));
      if (!live) return;
    }
    if (live) el.setAttribute("data-settled", "");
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
