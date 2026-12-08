import { onTestFailed } from "vitest";

// The one place a poll interval is written. No limit of its own: the test's
// own limit ends a wait, and names it through onTestFailed.
const POLL_INTERVAL_MS = 50;

/**
 * Poll `condition` until it returns a truthy value, and resolve with it.
 * `unless` is a promise: if it settles first, the wait rejects naming the label.
 */
export function until(label, condition, { unless } = {}) {
  let pending = true;
  try {
    onTestFailed(() => {
      if (pending) console.error(`Still waiting for: ${label}`);
    });
  } catch {
    // Not inside a test: nothing to annotate.
  }
  return new Promise((resolve, reject) => {
    let timer;
    const finish = (settle, value) => {
      if (!pending) return;
      pending = false;
      clearTimeout(timer);
      settle(value);
    };
    if (unless) {
      unless.then(
        (reason) => finish(reject, new Error(`gave up waiting for ${label}${reason === undefined ? "" : `: ${String(reason)}`}`)),
        (reason) => finish(reject, new Error(`gave up waiting for ${label}: ${reason?.message ?? String(reason)}`)),
      );
    }
    const poll = async () => {
      try {
        const value = await condition();
        if (!pending) return;
        if (value) return finish(resolve, value);
      } catch (error) {
        return finish(reject, error);
      }
      timer = setTimeout(poll, POLL_INTERVAL_MS);
    };
    poll();
  });
}

/** One macrotask yield; waits for no duration. */
export function nextTurn() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Turn an assertion (a function that throws until the state is right) into a
 * condition for until(): true once it stops throwing, false while it throws.
 */
export function holds(assertion) {
  return async () => {
    try {
      await assertion();
      return true;
    } catch {
      return false;
    }
  };
}
