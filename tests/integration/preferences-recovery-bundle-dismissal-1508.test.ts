import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { getDb } from "@/db";
import { userPreferences } from "@/db/schema";
import {
  cleanupIntegrationEnvironment,
  createIntegrationFixture,
  type IntegrationSession,
} from "./support/fixtures";
import { callRouteForSession, loadRoute } from "./support/request-event";

const { PUT: writePreferences } = await loadRoute("preferences");

/**
 * The time rules of the recovery-bundle dismissal (#1508, #1990 W-S1) against
 * PostgreSQL. The unit tests stand in for the database; only a real one runs
 * the SQL the route uses, so this reads the column back after each save.
 * The server decides by comparison: a dismissal time later than the stored
 * one, or with none stored, is a new dismissal and is stored as the server's
 * time at the request (never the browser's); an equal or older one leaves the
 * stored value as it is; the response carries the stored value.
 */
const URL_ = "http://127.0.0.1:3000/api/preferences";
const DAY = 86_400_000;
const FIVE_MINUTES = 5 * 60_000;

afterAll(async () => {
  await cleanupIntegrationEnvironment();
});

function save(session: IntegrationSession, extra: Record<string, unknown>) {
  return callRouteForSession(writePreferences, session, {
    url: URL_,
    method: "PUT",
    body: JSON.stringify({
      theme: "afterdark",
      textSize: "comfortable",
      emailNotifications: true,
      pushNotifications: true,
      labelDays: 30,
      skyDriver: "due",
      ...extra,
    }),
  });
}

async function stored(userId: string): Promise<Date | null> {
  const [row] = await getDb().select({ at: userPreferences.recoveryBundleWarningDismissedAt })
    .from(userPreferences).where(eq(userPreferences.userId, userId));
  return row?.at ?? null;
}

const instant = (value: Date | null) => (value === null ? null : value.getTime());

/** Puts a stored dismissal time in place, as an earlier save would have left it. */
async function seed(userId: string, at: string) {
  await getDb().update(userPreferences).set({ recoveryBundleWarningDismissedAt: new Date(at) })
    .where(eq(userPreferences.userId, userId));
}

async function answered(response: Response): Promise<number | null> {
  const body = await response.json() as { preference: { recoveryBundleWarningDismissedAt: string | null } };
  const at = body.preference.recoveryBundleWarningDismissedAt;
  return at === null ? null : Date.parse(at);
}

describe("PostgreSQL recovery-bundle dismissal time rules", () => {
  it("stores a first dismissal as the server's time, not the browser's, and answers it", async () => {
    const member = await (await createIntegrationFixture("dismissal-first")).session("member");
    const sentAt = Date.now() - FIVE_MINUTES;
    const before = Date.now();
    const response = await save(member, { recoveryBundleWarningDismissedAt: new Date(sentAt).toISOString() });
    const after = Date.now();
    expect(response.status).toBe(200);
    const at = instant(await stored(member.userId));
    expect(at).not.toBeNull();
    expect(at!).toBeGreaterThanOrEqual(before);
    expect(at!).toBeLessThanOrEqual(after);
    expect(await answered(response)).toBe(at);
  });

  it("(a) stores a time later than the server's clock as the server's clock, not the future", async () => {
    const member = await (await createIntegrationFixture("dismissal-future")).session("member");
    const before = Date.now();
    const response = await save(member, { recoveryBundleWarningDismissedAt: new Date(before + 30 * DAY).toISOString() });
    const after = Date.now();
    expect(response.status).toBe(200);
    const at = instant(await stored(member.userId));
    expect(at).not.toBeNull();
    expect(at!).toBeGreaterThanOrEqual(before);
    expect(at!).toBeLessThanOrEqual(after);
    expect(await answered(response)).toBe(at);
  });

  it("(b) never moves the stored time backward; a later dismissal is stored as now", async () => {
    const member = await (await createIntegrationFixture("dismissal-monotonic")).session("member");
    const stamp = "2026-11-10T10:00:00.000Z";
    await save(member, { recoveryBundleWarningDismissedAt: "2026-11-01T08:00:00.000Z" });
    await seed(member.userId, stamp);
    /* older: untouched, and the response carries the stored value */
    const older = await save(member, { recoveryBundleWarningDismissedAt: "2026-11-02T10:00:00.000Z" });
    expect(instant(await stored(member.userId))).toBe(Date.parse(stamp));
    expect(await answered(older)).toBe(Date.parse(stamp));
    /* equal: untouched */
    await save(member, { recoveryBundleWarningDismissedAt: stamp });
    expect(instant(await stored(member.userId))).toBe(Date.parse(stamp));
    /* later (a past time, but later than the stored one): a new dismissal, stored as the server's time */
    const before = Date.now();
    const later = await save(member, { recoveryBundleWarningDismissedAt: "2026-11-12T10:00:00.000Z" });
    const after = Date.now();
    const at = instant(await stored(member.userId));
    expect(at!).toBeGreaterThanOrEqual(before);
    expect(at!).toBeLessThanOrEqual(after);
    expect(at!).toBeGreaterThan(Date.parse(stamp));
    expect(await answered(later)).toBe(at);
  });

  it("a theme change that echoes the stored time leaves it where it was", async () => {
    const member = await (await createIntegrationFixture("dismissal-theme")).session("member");
    const stamp = "2026-11-10T10:00:00.000Z";
    await save(member, { recoveryBundleWarningDismissedAt: "2026-11-01T08:00:00.000Z" });
    await seed(member.userId, stamp);
    const response = await save(member, { theme: "dawn", recoveryBundleWarningDismissedAt: stamp });
    expect(response.status).toBe(200);
    expect(instant(await stored(member.userId))).toBe(Date.parse(stamp));
    expect(await answered(response)).toBe(Date.parse(stamp));
  });

  it("(c) leaves the stored time as it is when a request leaves the field out", async () => {
    const member = await (await createIntegrationFixture("dismissal-omitted")).session("member");
    const stamp = "2026-11-05T12:00:00.000Z";
    await save(member, { recoveryBundleWarningDismissedAt: "2026-11-01T08:00:00.000Z" });
    await seed(member.userId, stamp);
    const response = await save(member, { labelDays: 14 });
    expect(response.status).toBe(200);
    expect(instant(await stored(member.userId))).toBe(Date.parse(stamp));
    expect(await answered(response)).toBe(Date.parse(stamp));
  });
});
