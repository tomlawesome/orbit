import { and, eq, inArray, sql } from "drizzle-orm";
import type { z } from "zod";
import { getDb } from "@/db";
import { notificationDeliveries, userPreferences } from "@/db/schema";
import type { themePreferenceUpdateSchema } from "@/lib/preferences";

/**
 * Saves a person's preferences and gives the saved row. A channel switched off
 * cancels that person's waiting deliveries on it, in the same transaction, so
 * a save that fails writes neither.
 */
export async function savePreferences(userId: string, update: z.infer<typeof themePreferenceUpdateSchema>) {
  /* Only the settings the request carries are written (#1738 A-S1, W-S2): a
     setting it leaves out keeps its stored value, and a first save leaves the
     database's own defaults in place. */
  const carried = {
    themeId: update.theme,
    ...(update.textSize !== undefined && { textSize: update.textSize }),
    ...(update.emailNotifications !== undefined && { emailNotifications: update.emailNotifications }),
    ...(update.pushNotifications !== undefined && { pushNotifications: update.pushNotifications }),
    ...(update.labelDays !== undefined && { labelDays: update.labelDays }),
    ...(update.skyDriver !== undefined && { skyDriver: update.skyDriver }),
    ...(update.planetSize !== undefined && { planetSize: update.planetSize }),
    ...(update.importanceOfferDismissed !== undefined && { importanceOfferDismissed: update.importanceOfferDismissed }),
  };
  /* The server decides what time a dismissal carries (#1508, #1990 W-S1). The
     browser's clock only says whether this is a new dismissal: a time later
     than the stored one, or any time with none stored. A new one is stored as
     the server's time, so a rotation completing after the save always brings
     the line back. An equal or older time is another setting's save carrying
     the stored one along, or an older save from another device, and does not
     name the column; nor does a request that leaves the field out.
     The later-of is still done by the database in the same statement, so two
     saves at once cannot cross. The time goes in through the column's own
     encoder: the driver refuses a bare Date inside an SQL expression. */
  const sentDismissal = update.recoveryBundleWarningDismissedAt;
  await getDb().transaction(async (transaction) => {
    let incomingDismissal: Date | undefined;
    if (sentDismissal !== undefined) {
      const [current] = await transaction.select().from(userPreferences)
        .where(eq(userPreferences.userId, userId)).limit(1);
      const stored = current?.recoveryBundleWarningDismissedAt;
      if (!stored || Date.parse(sentDismissal) > new Date(stored).getTime()) incomingDismissal = new Date();
    }
    await transaction.insert(userPreferences).values({
      userId,
      ...carried,
      ...(incomingDismissal && { recoveryBundleWarningDismissedAt: incomingDismissal }),
      updatedAt: new Date(),
    }).onConflictDoUpdate({
      target: userPreferences.userId,
      set: {
        ...carried,
        ...(incomingDismissal && {
          recoveryBundleWarningDismissedAt: sql`greatest(${userPreferences.recoveryBundleWarningDismissedAt}, ${sql.param(incomingDismissal, userPreferences.recoveryBundleWarningDismissedAt)})`,
        }),
        updatedAt: new Date(),
      },
    });

    const disabledChannels: Array<"email" | "web_push"> = [];
    if (update.emailNotifications === false) disabledChannels.push("email");
    if (update.pushNotifications === false) disabledChannels.push("web_push");
    if (disabledChannels.length) {
      await transaction.update(notificationDeliveries).set({
        status: "cancelled",
        lockedAt: null,
        lastError: "Disabled in recipient preferences",
        updatedAt: new Date(),
      }).where(and(
        eq(notificationDeliveries.userId, userId),
        inArray(notificationDeliveries.channel, disabledChannels),
        inArray(notificationDeliveries.status, ["pending", "retry"]),
      ));
    }
  });
  const [saved] = await getDb().select().from(userPreferences)
    .where(eq(userPreferences.userId, userId)).limit(1);
  return saved;
}
