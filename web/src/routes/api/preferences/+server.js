import { json } from "@sveltejs/kit";
import { and, eq, inArray, sql } from "drizzle-orm";

import { getDb } from "orbit/db";
import { notificationDeliveries, userPreferences } from "orbit/db/schema";
import { themePreferenceSchema, themePreferenceUpdateSchema } from "orbit/lib/preferences";

import { write } from "$lib/server/api.js";
import { keepImportanceOfferDismissed, keepLabelDays, keepRecoveryBundleWarningDismissedAt, keepPlanetSize, keepSkyDriver } from "$lib/server/fixture-scenes.js";

/** Theme, text size, planet-name days, sky driver, planet size, the importance offer and notification-channel preferences (#735 port). */
export const PUT = write(async (event, session) => {
  const preference = themePreferenceUpdateSchema.parse(await event.request.json());
  /* Only the settings the request carries are written (#1738 A-S1, W-S2): a
     setting it leaves out keeps its stored value, and a first save leaves the
     database's own defaults in place. */
  const carried = {
    themeId: preference.theme,
    ...(preference.textSize !== undefined && { textSize: preference.textSize }),
    ...(preference.emailNotifications !== undefined && { emailNotifications: preference.emailNotifications }),
    ...(preference.pushNotifications !== undefined && { pushNotifications: preference.pushNotifications }),
    ...(preference.labelDays !== undefined && { labelDays: preference.labelDays }),
    ...(preference.skyDriver !== undefined && { skyDriver: preference.skyDriver }),
    ...(preference.planetSize !== undefined && { planetSize: preference.planetSize }),
    ...(preference.importanceOfferDismissed !== undefined && { importanceOfferDismissed: preference.importanceOfferDismissed }),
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
  const sentDismissal = preference.recoveryBundleWarningDismissedAt;
  await getDb().transaction(async (transaction) => {
    /** @type {Date | undefined} */
    let incomingDismissal;
    if (sentDismissal !== undefined) {
      const [current] = await transaction.select().from(userPreferences)
        .where(eq(userPreferences.userId, session.user.id)).limit(1);
      const stored = current?.recoveryBundleWarningDismissedAt;
      if (!stored || Date.parse(sentDismissal) > new Date(stored).getTime()) incomingDismissal = new Date();
    }
    await transaction.insert(userPreferences).values({
      userId: session.user.id,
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

    /** @type {Array<"email" | "web_push">} */
    const disabledChannels = [];
    if (preference.emailNotifications === false) disabledChannels.push("email");
    if (preference.pushNotifications === false) disabledChannels.push("web_push");
    if (disabledChannels.length) {
      await transaction.update(notificationDeliveries).set({
        status: "cancelled",
        lockedAt: null,
        lastError: "Disabled in recipient preferences",
        updatedAt: new Date(),
      }).where(and(
        eq(notificationDeliveries.userId, session.user.id),
        inArray(notificationDeliveries.channel, disabledChannels),
        inArray(notificationDeliveries.status, ["pending", "retry"]),
      ));
    }
  });
  const [saved] = await getDb().select().from(userPreferences)
    .where(eq(userPreferences.userId, session.user.id)).limit(1);
  return json(
    {
      preference: {
        theme: saved.themeId,
        textSize: saved.textSize,
        emailNotifications: saved.emailNotifications,
        pushNotifications: saved.pushNotifications,
        labelDays: saved.labelDays,
        skyDriver: saved.skyDriver,
        planetSize: saved.planetSize,
        importanceOfferDismissed: saved.importanceOfferDismissed,
        recoveryBundleWarningDismissedAt: saved.recoveryBundleWarningDismissedAt ? new Date(saved.recoveryBundleWarningDismissedAt).toISOString() : null,
      },
    },
    { headers: { "cache-control": "no-store" } },
  );
}, {
  /* The fixture harness has no database: the same parse, the same 422 for bad
     input, and the planet-name days kept for a browser that asked for
     keep-saves (fixture-scenes.js). Nothing is stored for any other. */
  fixture: async (event) => {
    const preference = themePreferenceSchema.parse(await event.request.json());
    keepLabelDays(event.cookies, preference.labelDays);
    keepSkyDriver(event.cookies, preference.skyDriver);
    keepPlanetSize(event.cookies, preference.planetSize);
    keepImportanceOfferDismissed(event.cookies, preference.importanceOfferDismissed);
    keepRecoveryBundleWarningDismissedAt(event.cookies, preference.recoveryBundleWarningDismissedAt);
    return json(
      { preference: { theme: preference.theme, textSize: preference.textSize, emailNotifications: preference.emailNotifications, pushNotifications: preference.pushNotifications, labelDays: preference.labelDays, skyDriver: preference.skyDriver, planetSize: preference.planetSize, importanceOfferDismissed: preference.importanceOfferDismissed } },
      { headers: { "cache-control": "no-store" } },
    );
  },
});
