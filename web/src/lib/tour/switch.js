/**
 * WHETHER THE TOUR IS ON AT ALL (#1254; design/owner-decisions.md §36, owner,
 * 2026-11-01: "We'll just stop the tour triggering ever, on any platform and
 * come back to it in the future if that sentiment changes."). Off: the film
 * never starts, the record of having seen it is neither read nor written, and
 * no "watch the tour" button is drawn. The film itself stays as it was; to
 * bring it back, set TOUR_ON to true.
 *
 * The browser tests that play the film turn it on with
 * `window.__orbitTourOn = true`, set before the page loads
 * (web/tests/fidelity/tour-switch.js). It lasts for that page load: nothing
 * stores it, and no address, setting or server answer sets it.
 */
const TOUR_ON = false;

/** @returns {boolean} */
export function tourOn() {
  return TOUR_ON || (typeof window !== "undefined" && /** @type {any} */ (window).__orbitTourOn === true);
}
