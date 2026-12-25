import { tourPreferenceSchema } from "@/lib/preferences";
import { readTourSettings, writeTourSettings } from "@/server/tour-settings";
import { json } from "@/server/http/json";
import { read, write } from "@/server/http/wrap";

/**
 * The signed-in user's own first-run tour record (#751, slice 1 of #477):
 * whether the walk has been taken, set when they skip or finish it, cleared
 * by "Take the walk again".
 *
 * The session is the only input on both verbs — no user id is accepted, so
 * there is nothing to substitute and no way to read or rewrite another
 * reader's record. `no-store` because a preference the user just changed
 * must never be served from a cache, and the write carries a CSRF token
 * because it changes state (the `/api/preferences` precedent).
 */
export const GET = read(
  async (_event, session) => {
    const tour = await readTourSettings(session.user.id);
    return json({ tour }, { headers: { "cache-control": "no-store" } });
  },
);

export const PUT = write(async (event, session) => {
  const preference = tourPreferenceSchema.parse(await event.request.json());
  const tour = await writeTourSettings(session.user.id, preference);
  return json({ tour }, { headers: { "cache-control": "no-store" } });
});
