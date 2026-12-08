import { test } from "@playwright/test";

// The e2e copy of scripts/test-wait.mjs's `until` (that one reports through
// vitest's onTestFailed, which a Playwright worker does not have). The one
// place the e2e support's poll interval is written. No limit of its own: the
// test's (or hook's) timeout ends a wait, and the annotation below names what
// it was waiting for in the report (#2039).
const POLL_INTERVAL_MS = 50;

/**
 * Poll `condition` until it returns a truthy value, and resolve with it.
 * `unless` is a promise: if it settles first, the wait rejects naming the label.
 * `label` may be a function, read again on every poll, so a long wait names
 * what holds it now rather than what held it when it began.
 */
export function until<T>(
  label: string | (() => string),
  condition: () => T | Promise<T>,
  { unless }: { unless?: Promise<unknown> } = {},
): Promise<Exclude<Awaited<T>, null | undefined | false | 0 | "">> {
  let pending = true;
  const nameOf = () => (typeof label === "function" ? label() : label);
  let annotations: { type: string; description?: string }[] | undefined;
  let note: { type: string; description?: string } | undefined;
  try {
    annotations = test.info().annotations;
    note = { type: "still waiting for", description: nameOf() };
    annotations.push(note);
  } catch {
    // Not inside a test or hook: nothing to annotate.
  }
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (settle: (value: never) => void, value: unknown) => {
      if (!pending) return;
      pending = false;
      clearTimeout(timer);
      const at = annotations && note ? annotations.indexOf(note) : -1;
      if (at >= 0) annotations?.splice(at, 1);
      settle(value as never);
    };
    if (unless) {
      unless.then(
        (reason) => finish(reject, new Error(`gave up waiting for ${nameOf()}${reason === undefined ? "" : `: ${String(reason)}`}`)),
        (reason: unknown) => finish(reject, new Error(`gave up waiting for ${nameOf()}: ${reason instanceof Error ? reason.message : String(reason)}`)),
      );
    }
    const poll = async () => {
      try {
        if (note) note.description = nameOf();
        const value = await condition();
        if (!pending) return;
        if (value) return finish(resolve, value);
      } catch (error) {
        return finish(reject, error);
      }
      timer = setTimeout(poll, POLL_INTERVAL_MS);
    };
    void poll();
  });
}
