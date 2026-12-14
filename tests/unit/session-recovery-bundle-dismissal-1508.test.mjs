import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * #1508 (ruling note 72833, §3): the session's `user` carries the
 * administrator's `recoveryBundleWarningDismissedAt`, the way it carries
 * importanceOfferDismissed, so the administration screen on the desk and on
 * the phone both read the same stored dismissal. A user with no preferences
 * row (the left join gives null) has none; a stored one comes through as an
 * ISO string, because the screen compares it with the ISO
 * `rotationCompletedAt` the recovery-bundle route answers. The database is
 * stood in for, as in session-importance.test.mjs.
 */
const mocks = vi.hoisted(() => ({ record: /** @type {Record<string, any>} */ ({}) }));

vi.mock("@/db", () => {
  const chain = {
    from: () => chain, innerJoin: () => chain, leftJoin: () => chain, where: () => chain,
    limit: async () => [mocks.record],
  };
  return { getDb: () => ({ select: () => chain, update: () => ({ set: () => ({ where: async () => undefined }) }), delete: () => ({ where: async () => undefined }) }) };
});
vi.mock("@/server/metadata/fields", () => ({
  openInstanceMetadataReader: async () => ({ text: () => ({ value: "ned@harlow.example" }) }),
  requireInstanceMetadataWriter: vi.fn(),
}));

const { readSession } = await import("../../src/lib/auth/session");
const { sessionCookieName } = await import("../../src/lib/auth/cookies");

const config = { appUrl: new URL("https://orbit.example"), sessionSecret: "s".repeat(48) };
const cookies = { get: (/** @type {string} */ name) => (name === sessionCookieName(config) ? "token" : undefined) };
const row = (/** @type {Record<string, any>} */ extra) => ({
  id: "s-1", activeHouseholdId: null, expiresAt: new Date(Date.now() + 1e6), lastSeenAt: new Date(),
  userId: "u-1", emailEnc: "x", emailVerified: true, displayName: "Ned", avatarUrl: null, isInstanceAdmin: true,
  disabledAt: null, themeId: null, textSize: null, emailNotifications: null, pushNotifications: null, labelDays: null,
  skyDriver: null, planetSize: null, importanceOfferDismissed: null, recoveryBundleWarningDismissedAt: null, ...extra,
});

beforeEach(() => { mocks.record = row({}); });

describe("readSession recoveryBundleWarningDismissedAt", () => {
  it("is empty for a user who never dismissed it (or has no preferences row)", async () => {
    const session = await readSession(cookies, config);
    expect(/** @type {any} */ (session?.user).recoveryBundleWarningDismissedAt ?? null).toBeNull();
    mocks.record = row({ recoveryBundleWarningDismissedAt: undefined });
    expect(/** @type {any} */ ((await readSession(cookies, config))?.user).recoveryBundleWarningDismissedAt ?? null).toBeNull();
  });

  it("reads a stored timestamp back as an ISO string, from a Date", async () => {
    mocks.record = row({ recoveryBundleWarningDismissedAt: new Date("2026-11-20T09:30:15.123Z") });
    expect(/** @type {any} */ ((await readSession(cookies, config))?.user).recoveryBundleWarningDismissedAt).toBe("2026-11-20T09:30:15.123Z");
  });

  it("reads a stored timestamp back as an ISO string, from a driver string", async () => {
    mocks.record = row({ recoveryBundleWarningDismissedAt: "2026-11-20T09:30:15.123Z" });
    expect(/** @type {any} */ ((await readSession(cookies, config))?.user).recoveryBundleWarningDismissedAt).toBe("2026-11-20T09:30:15.123Z");
  });
});
