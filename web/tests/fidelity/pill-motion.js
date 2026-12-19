/**
 * Whether the tour's pill is still moving between its places (#1974). The
 * pocket film's sampler judges a faint pill only once it has arrived, so
 * "moving" must be exact: a pill fading between places is moving, a pill
 * left faint is a fault.
 *
 * Under Playwright's faked clock, WebKit's computed opacity can lag the
 * pill's own fade: the transition reports `finished`, keyframes 0 -> 1, and
 * the style still reads an in-between value for a moment (#1974 note 71905;
 * on real time it never does). That pill is moving too. A pill that stays
 * like that is still caught: the caller waits PILL_ARRIVE_MS for it, rounds
 * times, and then counts "pill moving between places" as a fault.
 */

/** How long a pill may take to arrive before the sample after it judges it. */
export const PILL_ARRIVE_MS = 20_000;

/**
 * @typedef {{ property: string, playState: string, pending: boolean, to: number | null }} PillFade
 * @typedef {{ inlineOpacity: string, opacity: number, transitions: PillFade[] }} PillState
 */

/**
 * @param {PillState} state
 * @returns {"moving" | "still"}
 */
export function pillMotion(state) {
  if (state.inlineOpacity === "0") return "moving";
  for (const t of state.transitions) {
    if (t.property !== "opacity") continue;
    if (t.playState === "running" || t.pending) return "moving";
    if (t.playState === "finished" && typeof t.to === "number" && Math.abs(state.opacity - t.to) > 0.01) return "moving";
  }
  return "still";
}

/**
 * In the page: the pill's state for `pillMotion`. Self-contained, as it is
 * put in the page as source.
 * @param {HTMLElement} pill
 * @returns {PillState}
 */
export function readPill(pill) {
  const transitions = pill.getAnimations().filter((a) => a instanceof CSSTransition).map((a) => {
    const frames = /** @type {KeyframeEffect | null} */ (a.effect)?.getKeyframes() ?? [];
    const last = frames.length ? Number(frames[frames.length - 1].opacity) : NaN;
    return {
      property: /** @type {CSSTransition} */ (a).transitionProperty,
      playState: a.playState,
      pending: a.pending,
      to: Number.isFinite(last) ? last : null,
    };
  });
  return { inlineOpacity: pill.style.opacity, opacity: parseFloat(getComputedStyle(pill).opacity), transitions };
}

/**
 * The caller's wait for a moving pill: settle, sample, and stop at the first
 * sample whose faults have no "pill moving"; at most `rounds` times.
 * @param {{ settle: () => Promise<unknown>, sample: () => Promise<{ faults: string[] }>, rounds?: number }} o
 * @returns {Promise<string[]>} the last sample's faults
 */
export async function restedPill({ settle, sample, rounds = 3 }) {
  /** @type {string[]} */
  let faults = [];
  for (let round = 0; round < rounds; round++) {
    await settle();
    faults = (await sample()).faults;
    if (!faults.some((f) => f.startsWith("pill moving"))) break;
  }
  return faults;
}

/** @param {import("@playwright/test").Page} page */
export async function installPillMotion(page) {
  await page.addInitScript(`window.__pillMotion = ${pillMotion}; window.__readPill = ${readPill};`);
}
