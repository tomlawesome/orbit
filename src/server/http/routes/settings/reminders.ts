import { reminderPreferenceSchema } from "@/lib/preferences";
import { readReminderSettings, writeReminderSettings } from "@/server/reminder-settings";
import { json } from "@/server/http/json";
import { read, write } from "@/server/http/wrap";

/**
 * The signed-in user's own reminder timing (#468): email reminders on or off,
 * the first and final warning offsets, and the instance's outbound-mail state
 * in bounded words.
 *
 * The session is the only input on both verbs — no user id is accepted, so
 * there is nothing to substitute and no way to read or rewrite another
 * reader's timing. `no-store` because a preference the user just changed must
 * never be served from a cache, and the write carries a CSRF token because it
 * changes state (the `/api/preferences` precedent).
 */
export const GET = read(
  async (_event, session) => {
    const reminders = await readReminderSettings(session.user.id);
    return json({ reminders }, { headers: { "cache-control": "no-store" } });
  },
);

export const PUT = write(async (event, session) => {
  const preference = reminderPreferenceSchema.parse(await event.request.json());
  const reminders = await writeReminderSettings(session.user.id, preference);
  return json({ reminders }, { headers: { "cache-control": "no-store" } });
});
