/* The fixture answers for routes the engine serves (#1326, ADR-0035 D).
 *
 * The engine ships no fixture data. Under the test harness hooks.server.js
 * passes `harness` to the engine's mount, which asks it after matching the
 * route and before the key gate, and runs the real handler when it has no
 * answer. A route still in web/ keeps its own `fixture` option (api.js).
 */
import { json } from "@sveltejs/kit";

import { ABOUT_FIXTURE } from "$lib/data/fixtures/about.js";
import {
  ADMIN_DOCUMENT_HEALTH_FIXTURE,
  ADMIN_HEALTH_FIXTURE,
  ADMIN_RECOVERY_BUNDLE_FIXTURE,
  ADMIN_ROTATION_FIXTURE,
  ADMIN_USERS_FIXTURE,
} from "$lib/data/fixtures/admin.js";
import { RELAY_FIXTURE } from "$lib/data/fixtures/relay.js";
import { REMINDERS_FIXTURE, SENT_LATELY_FIXTURE } from "$lib/data/fixtures/settings.js";
import { SYSTEM_STATUS_FIXTURE } from "$lib/data/fixtures/system-status.js";

/** @typedef {import("orbit/lib/contract").ApiEvent} ApiEvent */

const NO_STORE = { headers: { "cache-control": "no-store" } };

const MIB = 1_048_576;

/* The three limits answer "the defaults, never changed", with the engine's own
   bounds. Those modules are loaded when the fixture is asked for, never with
   this file: hooks.server.js loads it in every deployment. */
async function archiveStorage() {
  const {
    ARCHIVE_KEEP_PER_HOUSEHOLD_DEFAULT,
    ARCHIVE_KEEP_PER_HOUSEHOLD_MAX,
    ARCHIVE_KEEP_PER_HOUSEHOLD_MIN,
    ARCHIVE_RETENTION_HOURS_DEFAULT,
    ARCHIVE_RETENTION_HOURS_MAX,
    ARCHIVE_RETENTION_HOURS_MIN,
    ARCHIVE_TOTAL_GIB_MAX,
    ARCHIVE_TOTAL_GIB_MIN,
    archiveTotalBytesDefault,
  } = await import("orbit/server/archive-retention");
  const totalBytes = archiveTotalBytesDefault();
  const triple = { retentionHours: ARCHIVE_RETENTION_HOURS_DEFAULT, keepPerHousehold: ARCHIVE_KEEP_PER_HOUSEHOLD_DEFAULT, maxTotalBytes: totalBytes };
  return json(
    {
      archiveStorage: {
        ...triple,
        defaults: triple,
        overrides: { retentionHours: null, keepPerHousehold: null, maxTotalBytes: null },
        bounds: {
          retentionHours: [ARCHIVE_RETENTION_HOURS_MIN, ARCHIVE_RETENTION_HOURS_MAX],
          keepPerHousehold: [ARCHIVE_KEEP_PER_HOUSEHOLD_MIN, ARCHIVE_KEEP_PER_HOUSEHOLD_MAX],
          maxTotalGigabytes: [ARCHIVE_TOTAL_GIB_MIN, ARCHIVE_TOTAL_GIB_MAX],
        },
        version: 1,
        updatedAt: null,
      },
    },
    NO_STORE,
  );
}

async function mailLimit() {
  const { MAIL_LIMIT_MAX_MEGABYTES, MAIL_LIMIT_MIN_MEGABYTES } = await import("orbit/server/mail-limit");
  return json(
    {
      mailLimit: {
        maxBytes: 25 * MIB,
        defaultBytes: 25 * MIB,
        overrideBytes: null,
        minBytes: MAIL_LIMIT_MIN_MEGABYTES * MIB,
        ceilingBytes: MAIL_LIMIT_MAX_MEGABYTES * MIB,
        version: 1,
        updatedAt: null,
      },
    },
    NO_STORE,
  );
}

async function uploadLimit() {
  const { UPLOAD_LIMIT_MAX_MEGABYTES, UPLOAD_LIMIT_MIN_MEGABYTES } = await import("orbit/server/upload-limit");
  return json(
    {
      uploadLimit: {
        maxBytes: 50 * MIB,
        defaultBytes: 50 * MIB,
        overrideBytes: null,
        minBytes: UPLOAD_LIMIT_MIN_MEGABYTES * MIB,
        ceilingBytes: UPLOAD_LIMIT_MAX_MEGABYTES * MIB,
        version: 1,
        updatedAt: null,
      },
    },
    NO_STORE,
  );
}

/**
 * By route id, then by method. A route answers from the fixture or from the
 * engine, never half of each. No write has one: the gate reads a screen, it
 * never saves it, and a proxy that pretended to write would make the gate
 * agree with a state nothing is holding.
 *
 * @type {Record<string, Record<string, (event: ApiEvent) => Response | Promise<Response>>>}
 */
export const fixtureRoutes = {
  "/api/about": { GET: () => json({ about: ABOUT_FIXTURE }, NO_STORE) },
  "/api/admin/archive-storage": { GET: archiveStorage },
  /* "A settable address, not yet set". Without it the read throws with no
     database, the screen renders the row without its one act, and the
     fidelity gate photographs a card the sheet does not draw. */
  "/api/admin/contact": { GET: () => json({ contact: { address: null, version: 1, updatedAt: null } }, NO_STORE) },
  "/api/admin/documents/health": { GET: () => json(ADMIN_DOCUMENT_HEALTH_FIXTURE, NO_STORE) },
  "/api/admin/documents/rotation": { GET: () => json(ADMIN_ROTATION_FIXTURE, NO_STORE) },
  "/api/admin/health": { GET: () => json(ADMIN_HEALTH_FIXTURE, NO_STORE) },
  "/api/admin/mail-limit": { GET: mailLimit },
  /* "No mailbox". */
  "/api/admin/mailbox": { GET: () => json({ mailbox: null }, NO_STORE) },
  /* "No provider links", so the screen the fidelity gate photographs is
     unchanged. */
  "/api/admin/provider-links": {
    GET: () => json({ providers: [], primary: null, viewerIsPrimary: false, viewerHasPassword: false }, NO_STORE),
  },
  "/api/admin/recovery-bundle": { GET: () => json(ADMIN_RECOVERY_BUNDLE_FIXTURE, NO_STORE) },
  /* "Not set up". */
  "/api/admin/sending": { GET: () => json({ sending: null }, NO_STORE) },
  "/api/admin/upload-limit": { GET: uploadLimit },
  "/api/admin/users": { GET: () => json(ADMIN_USERS_FIXTURE, NO_STORE) },
  "/api/settings/mail-relay": { GET: () => json(RELAY_FIXTURE, NO_STORE) },
  "/api/settings/reminders": { GET: () => json(REMINDERS_FIXTURE, NO_STORE) },
  "/api/settings/sent": { GET: () => json({ sent: SENT_LATELY_FIXTURE }, NO_STORE) },
  /* "Already taken", deliberately. Under fixtures every screen in the gate is
     photographed as a returning reader, so the walk must not open itself over
     seventeen other screenshots. The two tour screens are the ones that want
     the other answer, and they say so where the rest of their setup is: by
     answering this route themselves (tests/fidelity/screens.spec.js,
     `tourDue`), which is how the goodbye already says it is signed out. */
  "/api/settings/tour": { GET: () => json({ tour: { tourSeenAt: "2026-08-13T09:00:00.000Z" } }, NO_STORE) },
  "/api/system-status": { GET: () => json({ status: SYSTEM_STATUS_FIXTURE }, NO_STORE) },
  /* The list is empty, as `/api/settings/tour` answers "already taken":
     screenshots stay still. */
  "/api/whats-new": { GET: () => json({ version: null, releases: [] }, NO_STORE) },
};

/**
 * The interceptor: the fixture for a matched route, or undefined for "run the
 * real handler". Own properties only, so no route or method can name one that
 * every object has.
 *
 * @type {import("orbit/lib/contract").ApiHarness}
 */
export function harness({ id, method }, event) {
  const methods = Object.hasOwn(fixtureRoutes, id) ? fixtureRoutes[id] : {};
  return Object.hasOwn(methods, method) ? methods[method](event) : undefined;
}
