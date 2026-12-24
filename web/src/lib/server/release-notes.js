import { askEngine } from "./ask-engine.js";

/** @returns {import("orbit/lib/whats-new").WhatsNewAnswer} */
export function noReleaseNotes() {
  return { version: null, releases: [] };
}

/**
 * About's release notes (#1713): what `GET /api/release-notes` answers the
 * signed-in reader, or the empty list for a visitor or a failed read.
 *
 * @param {App.Locals} locals
 * @param {typeof globalThis.fetch} fetch
 * @returns {Promise<import("orbit/lib/whats-new").WhatsNewAnswer>}
 */
export async function releaseNotesFor(locals, fetch) {
  if (!locals.session) return noReleaseNotes();
  const { answer } = await askEngine(fetch, "/api/release-notes");
  if (answer) return answer;
  /* By code only: an error's own text can name the database host. */
  locals.log?.warn({
    event: "application.error",
    state: "degraded",
    reason: "unexpected_failure",
    action: "check_database",
    impact: "application_degraded",
  });
  return noReleaseNotes();
}
