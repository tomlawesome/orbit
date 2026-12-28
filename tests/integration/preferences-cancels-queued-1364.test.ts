import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { getDb } from "@/db";
import { dueEvents, notificationDeliveries, userPreferences } from "@/db/schema";
import { cleanupIntegrationEnvironment, createIntegrationFixture } from "./support/fixtures";
import { callRouteForSession, loadRoute } from "./support/request-event";

/**
 * Switching a notification channel off cancels what is queued on it (#1364),
 * asked of the route against PostgreSQL: that person's and that channel's
 * deliveries alone, and in one transaction with the setting itself.
 * `reminder-settings.test.ts` holds the same of the reminders' own switch.
 */
const { PUT } = await loadRoute("preferences");

afterAll(async () => {
  await cleanupIntegrationEnvironment();
});

type Channel = "email" | "web_push";
type Status = "pending" | "retry" | "processing" | "sent";

/** A member and an owner of one household, each with a delivery of every status on both channels. */
async function queued(name: string) {
  const fixture = await createIntegrationFixture(name);
  const member = await fixture.session("member");
  const owner = await fixture.session("owner");
  const db = getDb();
  const names = new Map<string, string>();
  for (const [who, { userId }] of Object.entries({ member, owner })) {
    for (const [index, status] of (["pending", "retry", "processing", "sent"] satisfies Status[]).entries()) {
      const [event] = await db.insert(dueEvents).values({
        householdId: fixture.household.id, itemId: fixture.item.id, kind: "renewal", dueDate: `202${who === "owner" ? 7 : 8}-09-0${index + 1}`,
      }).returning({ id: dueEvents.id });
      for (const channel of ["email", "web_push"] satisfies Channel[]) {
        const [row] = await db.insert(notificationDeliveries).values({
          householdId: fixture.household.id, eventId: event.id, userId, channel, scheduledFor: new Date(), status,
        }).returning({ id: notificationDeliveries.id });
        names.set(row.id, `${who} ${channel} ${status}`);
      }
    }
  }
  return {
    member,
    save: (channels: Record<string, boolean>) => callRouteForSession(PUT, member, {
      url: "http://127.0.0.1:3000/api/preferences", method: "PUT", body: JSON.stringify({ theme: "afterdark", ...channels }),
    }),
    async cancelled() {
      const rows = await db.select().from(notificationDeliveries).where(inArray(notificationDeliveries.id, [...names.keys()]));
      return rows.filter((row) => row.status === "cancelled").map((row) => names.get(row.id)).sort();
    },
    async emailSetting() {
      const [row] = await db.select().from(userPreferences).where(eq(userPreferences.userId, member.userId));
      return row?.emailNotifications;
    },
  };
}

describe("PostgreSQL: a channel switched off cancels its queue (#1364)", () => {
  it.each([
    ["email", { emailNotifications: false }, ["member email pending", "member email retry"]],
    ["push", { pushNotifications: false }, ["member web_push pending", "member web_push retry"]],
  ])("%s: only what waits, on that channel, for that person", async (channel, body, expected) => {
    const world = await queued(`preferences-off-${channel}`);
    // Switched on, or not named, it cancels nothing.
    expect((await world.save({ emailNotifications: true, pushNotifications: true })).status).toBe(200);
    expect((await world.save({})).status).toBe(200);
    expect(await world.cancelled()).toEqual([]);

    const answer = await world.save(body);
    expect(answer.status).toBe(200);
    expect((await answer.json() as { preference: unknown }).preference).toMatchObject({ emailNotifications: true, pushNotifications: true, ...body });
    expect(await world.cancelled()).toEqual(expected);
  });

  it("keeps the setting as it was when the cancelling fails", async () => {
    const world = await queued("preferences-off-fails");
    expect((await world.save({ emailNotifications: true })).status).toBe(200);
    const db = getDb();
    await db.execute(sql.raw(`create function refuse_cancel_1364() returns trigger language plpgsql as
      $$ begin raise exception 'refused by the test'; end $$`));
    try {
      await db.execute(sql.raw(`create trigger refuse_cancel_1364 before update on notification_deliveries
        for each row when (new.status = 'cancelled') execute function refuse_cancel_1364()`));
      expect((await world.save({ emailNotifications: false })).status).toBe(500);
    } finally {
      await db.execute(sql.raw("drop function refuse_cancel_1364() cascade"));
    }
    expect(await world.emailSetting()).toBe(true);
    expect(await world.cancelled()).toEqual([]);
    // The same save lands once nothing refuses it, so the refusal above was the trigger's.
    expect((await world.save({ emailNotifications: false })).status).toBe(200);
    expect(await world.emailSetting()).toBe(false);
  });
});
