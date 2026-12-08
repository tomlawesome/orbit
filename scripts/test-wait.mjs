// Waiting in a test (#2039). until(label, cond, {unless}) polls on a real
// setTimeout; holds(assertion) turns an assertion into a condition for it;
// nextTurn() is one macrotask yield. None has a limit of its own: the test's
// limit ends a wait.
//
// until() cannot run under vi.useFakeTimers(): its poll uses the faked
// setTimeout, so the fake clock must be advanced for it to tick, and a wait
// that needs real I/O hangs. A test that fakes setTimeout takes a file-local
// turn on a real setImmediate captured before the fake clock, with a
// one-line disable saying so, and loops over it for its own until(); see
// tests/unit/archive-slot-upload-spool-1792.test.mjs (the turn) and
// tests/unit/archive-early-refusal-1797.test.mjs (the local until loop).
import { onTestFailed } from "vitest";

// The one place a poll interval is written. No limit of its own: the test's
// own limit ends a wait, and names it through onTestFailed.
const POLL_INTERVAL_MS = 50;

const LAST_ERROR_CHARS = 2000;
const lastErrorText = (condition) => {
  if (!condition?.lastError) return "";
  const text = String(condition.lastError.message ?? condition.lastError);
  return `\n  last assertion failure: ${text.length > LAST_ERROR_CHARS ? `${text.slice(0, LAST_ERROR_CHARS)} ...` : text}`;
};

/**
 * Poll `condition` until it returns a truthy value, and resolve with it.
 * `unless` is a promise: if it settles first, the wait rejects naming the label.
 */
export function until(label, condition, { unless } = {}) {
  let pending = true;
  try {
    onTestFailed(() => {
      if (pending) console.error(`Still waiting for: ${label}${lastErrorText(condition)}`);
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
        (reason) => finish(reject, new Error(`gave up waiting for ${label}${reason === undefined ? "" : `: ${String(reason)}`}${lastErrorText(condition)}`)),
        (reason) => finish(reject, new Error(`gave up waiting for ${label}: ${reason?.message ?? String(reason)}${lastErrorText(condition)}`)),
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
 * condition for until(): true once it stops throwing, false while it throws,
 * as vi.waitFor retried. The last thing it threw is kept on `lastError`, and
 * until() reports it when the wait gives up or the test fails.
 */
export function holds(assertion) {
  const condition = async () => {
    try {
      await assertion();
      condition.lastError = undefined;
      return true;
    } catch (error) {
      condition.lastError = error;
      return false;
    }
  };
  condition.lastError = undefined;
  return condition;
}
