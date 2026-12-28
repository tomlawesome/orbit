import { env } from "$env/dynamic/private";

import { LIBRARIES_FIXTURE } from "$lib/data/fixtures/about.js";
import { prebuiltLibraries } from "$lib/server/about-libraries.js";
import { noReleaseNotes, releaseNotesFor } from "$lib/server/release-notes.js";

/**
 * The libraries the About page credits (#1256), as a ready list: the image
 * build writes `libraries.json` beside the bill of materials (#1575,
 * scripts/about-sbom.mjs) and it is read once per process, so a visit neither
 * fetches the SBOM nor groups it.
 *
 * A build without one -- a development build -- has no file, which is
 * "absent", not a failure: the page says this build carries none. A read that
 * fails answers the same for that visit and is tried again on the next. Under
 * fixtures the gate's own list stands in, so the photograph has rows.
 *
 * The page's release notes (#1713) come with it: the { version, releases }
 * shape GET /api/release-notes answers, for the session's own user, filtered by
 * role. Under fixtures, and for a visitor with no session, the list is empty
 * and nothing is asked. Reading them records nothing. A read
 * that fails is logged and answers the empty list, so the page still loads.
 */
/** @type {import("./$types").PageServerLoad} */
export async function load({ locals, fetch }) {
  if (env.ORBIT_FIXTURES === "1") return { libraries: LIBRARIES_FIXTURE, releaseNotes: noReleaseNotes() };
  const [libraries, releaseNotes] = await Promise.all([prebuiltLibraries(), releaseNotesFor(locals, fetch)]);
  return { libraries, releaseNotes };
}
