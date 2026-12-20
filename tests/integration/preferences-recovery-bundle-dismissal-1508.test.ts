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
 * The time rules of the recovery-bundle dismissal (#1508) against PostgreSQL.
 * The unit tests stand in for the database; only a real one runs the SQL
 * `greatest()` the route uses, so this reads the column back after each save.
 */
const URL_ = "http://127.0.0.1:3000/api/preferences";
const DAY = 86_400_000;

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

describe("PostgreSQL recovery-bundle dismissal time rules", () => {
  it("stores a first dismissal as sent", async () => {
    const member = await (await createIntegrationFixture("dismissal-first")).session("member");
    const sent = "2026-11-01T08:15:30.123Z";
    const response = await save(member, { recoveryBundleWarningDismissedAt: sent });
    expect(response.status).toBe(200);
    expect(instant(await stored(member.userId))).toBe(Date.parse(sent));
  });

  it("(a) stores a time later than the server's clock as the server's clock", async () => {
    const member = await (await createIntegrationFixture("dismissal-future")).session("member");
    const before = Date.now();
    const response = await save(member, { recoveryBundleWarningDismissedAt: new Date(before + 30 * DAY).toISOString() });
    const after = Date.now();
    expect(response.status).toBe(200);
    const at = instant(await stored(member.userId));
    expect(at).not.toBeNull();
    expect(at!).toBeGreaterThanOrEqual(before);
    expect(at!).toBeLessThanOrEqual(after);
  });

  it("(b) never moves the stored time backward, and moves it forward", async () => {
    const member = await (await createIntegrationFixture("dismissal-monotonic")).session("member");
    const newer = "2026-11-10T10:00:00.000Z";
    const older = "2026-11-02T10:00:00.000Z";
    const newest = "2026-11-12T10:00:00.000Z";
    await save(member, { recoveryBundleWarningDismissedAt: newer });
    await save(member, { recoveryBundleWarningDismissedAt: older });
    expect(instant(await stored(member.userId))).toBe(Date.parse(newer));
    await save(member, { recoveryBundleWarningDismissedAt: newest });
    expect(instant(await stored(member.userId))).toBe(Date.parse(newest));
  });

  it("(c) leaves the stored time as it is when a request leaves the field out", async () => {
    const member = await (await createIntegrationFixture("dismissal-omitted")).session("member");
    const sent = "2026-11-05T12:00:00.000Z";
    await save(member, { recoveryBundleWarningDismissedAt: sent });
    const response = await save(member, { labelDays: 14 });
    expect(response.status).toBe(200);
    expect(instant(await stored(member.userId))).toBe(Date.parse(sent));
  });
});
