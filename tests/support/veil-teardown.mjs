/**
 * Drops the tour veil after every unit test (#1994).
 *
 * hideVeil() starts a 450 ms timer that removes the veil's overlay and then
 * touches `window`. If a test file ends while that timer is pending, it fires
 * after the file's window is gone and the run fails with "window is not
 * defined". #1234 added dropVeil() and called it from one test file only, so
 * any other file that loads the tour could still leave the timer running.
 * This one hook, listed in the `default` project's setupFiles, covers every
 * file.
 *
 * It runs after each test, not once per file: a timer left by one test can
 * fire during a later test in the same file, and by the file's end it may be
 * too late.
 *
 * It does nothing unless there is a real browser-like page. Three checks, any
 * one of which ends it: no `window`, no `document`, or a `window` with no
 * working `removeEventListener`. A dozen Node-environment tests put a
 * hand-made `window` object on `globalThis`; dropVeil() would throw on those.
 *
 * The veil is loaded with a dynamic import inside the hook, not at the top of
 * this file: a top-level import would load the module before a test file's own
 * `vi.mock` calls could replace what it imports, the trap described at the top
 * of tests/support/key-usable.ts. The path is the one the tests import, so the
 * hook cancels the very timer they started.
 *
 * Nothing is caught: an error from dropVeil() should fail the test.
 */
import { afterEach } from "vitest";

afterEach(async () => {
  if (typeof window === "undefined") return;
  if (typeof document === "undefined") return;
  if (typeof window.removeEventListener !== "function") return;

  const { dropVeil } = await import("../../web/src/lib/tour/veil.js");
  dropVeil();
});
