// @vitest-environment happy-dom
import { afterAll, describe, expect, it, vi } from "vitest";

import { hideVeil, showVeil } from "../../web/src/lib/tour/veil.js";
import { setReducedMotion } from "./v19-tour-test-kit.mjs";

/*
 * #1994: hideVeil() starts a 450ms timer that removes the overlay and then
 * touches `window`. A test file that ends while that timer is pending lets it
 * fire after the file's window is gone ("window is not defined"). The cure is
 * one shared afterEach, registered once for every file, that drops the veil
 * after each test. This file deliberately has no afterEach of its own and
 * never calls the veil's drop helper: the only thing that can clean up after
 * its first test is the shared hook outside the file.
 *
 * The two tests depend on running in order. The second relies on the first:
 * the first leaves a fade pending on purpose, and the second checks that by
 * the time it starts the pending fade is gone and the overlay with it. Without
 * the shared hook the first test's timer is still counted in the second.
 */

const OVERLAY_ID = "orbit-tour-veil";
const overlay = () => document.getElementById(OVERLAY_ID);

afterAll(() => {
  vi.useRealTimers();
});

describe("the shared teardown", () => {
  it("leaves a fade pending when it ends", () => {
    vi.useFakeTimers();
    // happy-dom's default is not guaranteed; a reduced-motion answer would
    // make hideVeil() tear the overlay down at once and start no timer.
    setReducedMotion(false);

    showVeil();
    expect(overlay()).not.toBeNull();

    hideVeil();
    // Fading, not gone: the overlay stays until the 450ms timer fires.
    expect(overlay()).not.toBeNull();
    expect(vi.getTimerCount()).toBe(1);
    // Fake timers stay on and the timer is left pending on purpose.
  });

  it("starts with the fade cancelled and the overlay gone", () => {
    // Relies on the test above. Nothing in this file cancelled its timer, so
    // only a shared afterEach outside the file can have.
    expect(vi.getTimerCount()).toBe(0);
    expect(overlay()).toBeNull();

    expect(() => vi.advanceTimersByTime(500)).not.toThrow();
    expect(overlay()).toBeNull();
  });
});
