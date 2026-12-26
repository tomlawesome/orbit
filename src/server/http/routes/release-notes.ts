import { readReleaseNotes } from "@/server/whats-new";
import { json } from "@/server/http/json";
import { read } from "@/server/http/wrap";

/**
 * The About page's release notes (#1713, #1326): `{ version, releases }`, every
 * release this image carries, filtered by the caller's own role. Not
 * `/api/whats-new`, which answers only what the member has not seen yet and
 * may record a version for them: this one records nothing.
 */
export const GET = read(async (_event, session) => {
  const answer = await readReleaseNotes(session.user.id, { runningVersion: process.env.ORBIT_VERSION ?? null });
  return json(answer, { headers: { "cache-control": "no-store" } });
});
