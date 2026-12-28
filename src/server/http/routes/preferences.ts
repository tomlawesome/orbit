import { themePreferenceUpdateSchema } from "@/lib/preferences";
import { savePreferences } from "@/server/preferences";
import { json } from "@/server/http/json";
import { write } from "@/server/http/wrap";

/** Theme, text size, planet-name days, sky driver, planet size, the importance offer and notification-channel preferences (#735 port). */
export const PUT = write(async (event, session) => {
  const preference = themePreferenceUpdateSchema.parse(await event.request.json());
  const saved = await savePreferences(session.user.id, preference);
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
});
