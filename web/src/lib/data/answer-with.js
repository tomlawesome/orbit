/*
 * One stored answer with a few values changed (#2145). It lives beside the
 * fixtures folder, not in it: the contract test reads every export of that
 * folder as a stored answer. No `$lib` import and no engine import, so a
 * Playwright file can load it by relative path.
 */

/** The fields whose changes are merged one level in, not swapped whole. */
const MERGED = ["user", "methods", "limits", "retention"];

/**
 * A copy of `answer` with `changes` made. A field the answer does not have, at
 * the top or one level into user, methods, limits and retention, throws and
 * names it, so a typo cannot pass for a different answer.
 * @template T
 * @param {T} answer
 * @param {Record<string, any>} changes
 * @returns {T}
 */
export function answerWith(answer, changes) {
  const whole = /** @type {Record<string, any>} */ (answer);
  const made = structuredClone(whole);
  for (const [key, value] of Object.entries(changes)) {
    if (!(key in whole)) throw new Error(`answerWith: the answer has no field "${key}"`);
    if (MERGED.includes(key) && value && typeof value === "object" && whole[key] && typeof whole[key] === "object") {
      for (const [inner, innerValue] of Object.entries(value)) {
        if (!(inner in whole[key])) throw new Error(`answerWith: "${key}" has no field "${inner}"`);
        made[key][inner] = innerValue;
      }
    } else made[key] = value;
  }
  return /** @type {T} */ (made);
}
