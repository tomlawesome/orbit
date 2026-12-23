import { describe, expect, it } from "vitest";

import {
  ADMIN_DOCUMENT_HEALTH_FIXTURE,
  ADMIN_HEALTH_FIXTURE,
  ADMIN_RECOVERY_BUNDLE_FIXTURE,
  ADMIN_ROTATION_FIXTURE,
  ADMIN_USERS_FIXTURE,
} from "../../web/src/lib/data/fixtures/admin.js";
import { RELAY_FIXTURE } from "../../web/src/lib/data/fixtures/relay.js";
import { REMINDERS_FIXTURE, SENT_LATELY_FIXTURE } from "../../web/src/lib/data/fixtures/settings.js";
import { fixtureRoutes, harness } from "../../web/src/lib/server/fixture-routes.js";

/*
 * #1326, slice 2: the administration and settings routes move into the
 * engine, and the engine ships no fixture data. Every `fixture` option those
 * route files carried moves to web/src/lib/server/fixture-routes.js, by route
 * id and method, and must give the same answer.
 *
 * LIST is what the 29 route files held at a4a4e9da2, read from the files
 * (some options are written over several lines, as in admin/provider-links);
 * each is on GET, and no POST, PUT, PATCH or DELETE had one. The expected
 * answers are taken from the old handlers and the fixture data modules, not
 * from the new code.
 */
const LIST = [
  "/api/admin/archive-storage",
  "/api/admin/contact",
  "/api/admin/documents/health",
  "/api/admin/documents/rotation",
  "/api/admin/health",
  "/api/admin/mail-limit",
  "/api/admin/mailbox",
  "/api/admin/provider-links",
  "/api/admin/recovery-bundle",
  "/api/admin/sending",
  "/api/admin/upload-limit",
  "/api/admin/users",
  "/api/settings/mail-relay",
  "/api/settings/reminders",
  "/api/settings/sent",
  "/api/settings/tour",
];

const MIB = 1_048_576;
const upload = await import("orbit/server/upload-limit");
const mail = await import("orbit/server/mail-limit");
const archive = await import("orbit/server/archive-retention");

const archiveTriple = {
  retentionHours: archive.ARCHIVE_RETENTION_HOURS_DEFAULT,
  keepPerHousehold: archive.ARCHIVE_KEEP_PER_HOUSEHOLD_DEFAULT,
  maxTotalBytes: archive.archiveTotalBytesDefault(),
};

/** What each route's old `fixture` gave as its body. */
const BODIES = {
  "/api/admin/archive-storage": {
    archiveStorage: {
      ...archiveTriple,
      defaults: archiveTriple,
      overrides: { retentionHours: null, keepPerHousehold: null, maxTotalBytes: null },
      bounds: {
        retentionHours: [archive.ARCHIVE_RETENTION_HOURS_MIN, archive.ARCHIVE_RETENTION_HOURS_MAX],
        keepPerHousehold: [archive.ARCHIVE_KEEP_PER_HOUSEHOLD_MIN, archive.ARCHIVE_KEEP_PER_HOUSEHOLD_MAX],
        maxTotalGigabytes: [archive.ARCHIVE_TOTAL_GIB_MIN, archive.ARCHIVE_TOTAL_GIB_MAX],
      },
      version: 1,
      updatedAt: null,
    },
  },
  "/api/admin/contact": { contact: { address: null, version: 1, updatedAt: null } },
  "/api/admin/documents/health": ADMIN_DOCUMENT_HEALTH_FIXTURE,
  "/api/admin/documents/rotation": ADMIN_ROTATION_FIXTURE,
  "/api/admin/health": ADMIN_HEALTH_FIXTURE,
  "/api/admin/mail-limit": {
    mailLimit: {
      maxBytes: 25 * MIB,
      defaultBytes: 25 * MIB,
      overrideBytes: null,
      minBytes: mail.MAIL_LIMIT_MIN_MEGABYTES * MIB,
      ceilingBytes: mail.MAIL_LIMIT_MAX_MEGABYTES * MIB,
      version: 1,
      updatedAt: null,
    },
  },
  "/api/admin/mailbox": { mailbox: null },
  "/api/admin/provider-links": { providers: [], primary: null, viewerIsPrimary: false, viewerHasPassword: false },
  "/api/admin/recovery-bundle": ADMIN_RECOVERY_BUNDLE_FIXTURE,
  "/api/admin/sending": { sending: null },
  "/api/admin/upload-limit": {
    uploadLimit: {
      maxBytes: 50 * MIB,
      defaultBytes: 50 * MIB,
      overrideBytes: null,
      minBytes: upload.UPLOAD_LIMIT_MIN_MEGABYTES * MIB,
      ceilingBytes: upload.UPLOAD_LIMIT_MAX_MEGABYTES * MIB,
      version: 1,
      updatedAt: null,
    },
  },
  "/api/admin/users": ADMIN_USERS_FIXTURE,
  "/api/settings/mail-relay": RELAY_FIXTURE,
  "/api/settings/reminders": REMINDERS_FIXTURE,
  "/api/settings/sent": { sent: SENT_LATELY_FIXTURE },
  "/api/settings/tour": { tour: { tourSeenAt: "2026-08-13T09:00:00.000Z" } },
};

/** Every method of the 29 files that had no `fixture`, to prove none was added. */
const WITHOUT = [
  ["/api/admin/contact", "POST"],
  ["/api/admin/mail-limit", "POST"],
  ["/api/admin/mailbox", "POST"],
  ["/api/admin/maintenance", "GET"],
  ["/api/admin/maintenance", "POST"],
  ["/api/admin/operations", "GET"],
  ["/api/admin/operations/document-jobs/[jobId]", "POST"],
  ["/api/admin/operations/imap-test", "POST"],
  ["/api/admin/operations/smtp-test", "POST"],
  ["/api/admin/provider-links/remove", "POST"],
  ["/api/admin/sending", "POST"],
  ["/api/admin/systems", "POST"],
  ["/api/admin/upload-limit", "POST"],
  ["/api/admin/archive-storage", "POST"],
  ["/api/admin/users", "POST"],
  ["/api/admin/users", "PUT"],
  ["/api/admin/users", "PATCH"],
  ["/api/admin/users/[userId]/email", "PUT"],
  ["/api/admin/users/[userId]/setup-link", "POST"],
  ["/api/settings/mail-relay", "PUT"],
  ["/api/settings/mail-relay/senders", "POST"],
  ["/api/settings/mail-relay/senders/[id]", "DELETE"],
  ["/api/settings/mail-relay/verification", "POST"],
  ["/api/settings/mail-relay/verify", "GET"],
  ["/api/settings/reminders", "PUT"],
  ["/api/settings/tour", "PUT"],
];

const event = { cookies: {}, request: new Request("http://localhost/") };
const inTheseAreas = (id) => id.startsWith("/api/admin/") || id.startsWith("/api/settings/");

describe("fixture answers of the administration and settings routes (#1326)", () => {
  it("holds a fixture for exactly the routes that had one, on GET only", () => {
    const held = Object.keys(fixtureRoutes).filter(inTheseAreas).sort();
    expect(held).toEqual([...LIST].sort());
    for (const id of held) expect(Object.keys(fixtureRoutes[id]), id).toEqual(["GET"]);
    expect(Object.keys(BODIES).sort()).toEqual([...LIST].sort());
  });

  it.each(LIST)("GET %s answers 200, no-store, and the body it gave before", async (id) => {
    const response = await harness({ id, method: "GET" }, event);
    expect(response, id).toBeInstanceOf(Response);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-type")).toBe("application/json");
    const text = await response.text();
    expect(response.headers.get("content-length")).toBe(String(new TextEncoder().encode(text).byteLength));
    expect(JSON.parse(text)).toEqual(JSON.parse(JSON.stringify(BODIES[id])));
  });

  it.each(WITHOUT)("%s %s has no fixture, so the real handler runs", (id, method) => {
    expect(harness({ id, method }, event)).toBeUndefined();
  });

  it("answers undefined for a method no route here has, and for a route of neither area", () => {
    expect(harness({ id: "/api/admin/users", method: "DELETE" }, event)).toBeUndefined();
    expect(harness({ id: "/api/admin/not-a-route", method: "GET" }, event)).toBeUndefined();
  });
});
