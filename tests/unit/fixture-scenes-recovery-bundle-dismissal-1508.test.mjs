import { describe, expect, it } from "vitest";

import { SCENES_COOKIE, keepRecoveryBundleWarningDismissedAt, recoveryBundleWarningDismissedAtOf } from "../../web/src/lib/server/fixture-scenes.js";

/*
 * #1508 (ruling note 72833, section 3 and section 6 item 9): the fixture app
 * has no database, so a dismissal of the "No recovery bundle exported" line
 * would be lost on reload and the browser test could not show "reload, still
 * gone". Like the importance-offer dismissal, a browser that opted in
 * (`keep-saves`) has the timestamp held in its own cookie; PUT /api/preferences
 * keeps it (keepRecoveryBundleWarningDismissedAt) and the next read of the
 * session's user (recoveryBundleWarningDismissedAtOf, which GET /api/auth/session
 * spreads into `user`) returns it. A browser that did not opt in holds nothing,
 * so every pixel baseline stays where it was.
 */

const jar = (/** @type {Record<string, string>} */ start = {}) => {
  const held = { ...start };
  return { held, get: (/** @type {string} */ name) => held[name], set: (/** @type {string} */ name, /** @type {string} */ value) => { held[name] = value; } };
};

const WHEN = "2026-11-28T09:30:00.000Z";

describe("the fixture app keeps the recovery-bundle line's dismissal (#1508)", () => {
  it("keeps the ISO timestamp for a keep-saves browser, and the next read returns it unchanged", () => {
    const cookies = jar({ [SCENES_COOKIE]: "keep-saves" });
    expect(recoveryBundleWarningDismissedAtOf(cookies)).toBeNull();
    keepRecoveryBundleWarningDismissedAt(cookies, WHEN);
    expect(recoveryBundleWarningDismissedAtOf(cookies)).toBe(WHEN);
  });

  it("holds nothing for a browser that did not opt in", () => {
    const cookies = jar();
    keepRecoveryBundleWarningDismissedAt(cookies, WHEN);
    expect(cookies.held).toEqual({});
    expect(recoveryBundleWarningDismissedAtOf(cookies)).toBeNull();
  });

  it("keeps nothing when the PUT carried no dismissal (a theme change leaves it alone)", () => {
    const cookies = jar({ [SCENES_COOKIE]: "keep-saves" });
    keepRecoveryBundleWarningDismissedAt(cookies, WHEN);
    keepRecoveryBundleWarningDismissedAt(cookies, undefined);
    expect(recoveryBundleWarningDismissedAtOf(cookies)).toBe(WHEN);
  });

  it("answers null for a damaged cookie rather than a made-up time", () => {
    const cookies = jar({ [SCENES_COOKIE]: "keep-saves", "orbit-fixture-recovery-bundle-warning-dismissed-at": "not a time" });
    expect(recoveryBundleWarningDismissedAtOf(cookies)).toBeNull();
  });
});
