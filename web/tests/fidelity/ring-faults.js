/**
 * The pocket film's ring check (#1960), on its own so it can be tested. Every
 * ring the film draws must be the outline of something real; see the comment
 * below. Like film-ended.js, `installRingFaults` puts this very function in
 * the page, as `window.__ringFaults()`, before the page loads: the film's
 * sampler runs inside the page and cannot import it.
 *
 * @returns {string[]} the faults, in the sampler's own words
 */
export function ringFaults() {
  /** @type {string[]} */
  const faults = [];
  /* Every ring must be the outline of something real: the film's own
     account (`__lit`, vocabulary.js's litBoxes) gives each ring beside the
     box of the element it was drawn round as it measures NOW — the two must
     agree to a pixel, the element must still be in the document and shown,
     and no ring may be up that the film does not account for (one left
     behind by a screen change). The rings' own frame after a scroll is
     allowed for by the caller (two samples running). */
  const rings = [.../** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll("#orbit-tour-film .tourfilm-ring"))]
    .filter((r) => r.style.opacity !== "0");
  /** @type {{ ring: {x:number,y:number,w:number,h:number}, target: {x:number,y:number,w:number,h:number}, connected: boolean, shown: boolean, sel: string }[]} */
  const lit = /** @type {any} */ (window).__lit?.() ?? [];
  if (rings.length > lit.length) faults.push(`${rings.length - lit.length} ring(s) the film does not account for`);
  for (const one of lit) {
    const where = `${one.sel} at ${Math.round(one.ring.x)},${Math.round(one.ring.y)} ${Math.round(one.ring.w)}x${Math.round(one.ring.h)}`;
    if (!one.connected) { faults.push(`a ring round an element no longer in the document: ${where}`); continue; }
    if (one.ring.w < 1 || one.ring.h < 1 || one.target.w < 1 || one.target.h < 1) { faults.push(`a ring round nothing (0x0): ${where}`); continue; }
    const off = one.ring.x + one.ring.w <= 0 || one.ring.y + one.ring.h <= 0 || one.ring.x >= window.innerWidth || one.ring.y >= window.innerHeight;
    if (off) continue; /* a control the page has scrolled away is not on the screen to mislead */
    if (!one.shown) faults.push(`a ring round something a reader cannot see: ${where}`);
    const drift = Math.max(Math.abs(one.ring.x - one.target.x), Math.abs(one.ring.y - one.target.y),
      Math.abs(one.ring.w - one.target.w), Math.abs(one.ring.h - one.target.h));
    /* The ring growing out of the dot (vocabulary.js's growInto, 200ms) is
       the design's own motion, not a ring in the wrong place: a ring with
       that animation still running is in transit. */
    const el = rings.find((r) => { const b = r.getBoundingClientRect(); return Math.abs(b.left - one.ring.x) < 0.5 && Math.abs(b.top - one.ring.y) < 0.5; });
    if (el && el.getAnimations().some((a) => !(a instanceof CSSTransition) && a.playState === "running")) continue;
    /* Likewise the control pressing itself (vocabulary.js's press, 240ms):
       the ring follows it frame by frame, and a starved browser's frame
       can be a tenth of a second late. */
    if ([...document.querySelectorAll(one.sel)].some((t) => t.getAnimations().some((a) => !(a instanceof CSSTransition) && a.playState === "running"))) continue;
    /* And a control inside a bottom sheet that is still sliding (#1960): the
       panel's rise (Sheet.svelte, --p-rise) moves the control every frame,
       and the ring, re-measured a frame later, is a frame behind it. Only
       that sheet is excused; a ring still off once it has stopped is a fault. */
    if ([...document.querySelectorAll(one.sel)].some((t) => {
      const panel = t.closest(".p-sheet-panel");
      return panel && panel.getAnimations().some((a) => a instanceof CSSTransition && a.transitionProperty === "transform"
        && (a.playState === "running" || a.pending));
    })) continue;
    /* 2px is the lift: the control rises 2px inside its ring (applyLift). */
    if (drift > 2.5) faults.push(`a ring ${Math.round(drift)}px off its element: ${where}`);
  }
  return faults;
}

/** @param {import("@playwright/test").Page} page */
export async function installRingFaults(page) {
  await page.addInitScript(`window.__ringFaults = ${ringFaults};`);
}
