import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ADMIN_DOCUMENT_HEALTH_FIXTURE,
  ADMIN_HEALTH_FIXTURE,
  ADMIN_RECOVERY_BUNDLE_FIXTURE,
  ADMIN_ROTATION_FIXTURE,
  ADMIN_USERS_FIXTURE,
} from "../../web/src/lib/data/fixtures/admin.js";
import { INBOX_FIXTURE } from "../../web/src/lib/data/fixtures/inbox.js";
import { INVITATIONS_FIXTURE, MEMBERS_FIXTURE } from "../../web/src/lib/data/fixtures/household.js";
import { RELAY_FIXTURE } from "../../web/src/lib/data/fixtures/relay.js";
import { REMINDERS_FIXTURE, SENT_LATELY_FIXTURE } from "../../web/src/lib/data/fixtures/settings.js";
import { WORKSPACE_FIXTURE, WORKSPACE_FIXTURE_TODAY } from "../../web/src/lib/data/fixtures/workspace.js";
import { placeholderPageSvg } from "../../web/src/lib/server/document-content-fixture.js";
import { fixtureRoutes, harness } from "../../web/src/lib/server/fixture-routes.js";

/* The collaborators of the fourteen routes of slice 3, and the three checks the
   wrapper puts in front of a handler. Mocked at their module boundary, as the
   routes' own tests do, so a call that reaches one shows in `calls`. */
const mocks = vi.hoisted(() => {
  const names = [
    "readWorkspace", "applyWorkspaceCommand", "checkWorkspaceCommand",
    "listHouseholdMembers", "listRegisteredUserCandidates", "addHouseholdMember", "removeHouseholdMember", "transferHouseholdOwnership",
    "listImapInbox", "getImapReview", "assignImapReceiptHousehold", "discardImapReviewItem", "readHeldImapAttachmentPreview",
    "listJoinRequests", "createJoinRequest", "decideJoinRequest",
    "listHouseholdInvitations", "sendHouseholdInvitation", "withdrawHouseholdInvitation",
    "requestHouseholdDeletion", "hardDeleteHousehold", "restoreHousehold", "pushPublicKey",
  ];
  return {
    ...Object.fromEntries(names.map((name) => [name, vi.fn()])),
    names,
    assertOutsideMaintenance: vi.fn(),
    requireSession: vi.fn(),
    assertCsrf: vi.fn(),
    getDb: vi.fn(),
  };
});
vi.mock("orbit/server/maintenance", async (original) => ({ ...(await original()), assertOutsideMaintenance: mocks.assertOutsideMaintenance }));
vi.mock("orbit/lib/auth/session", async (original) => ({ ...(await original()), requireSession: mocks.requireSession, assertCsrf: mocks.assertCsrf }));
vi.mock("orbit/lib/env", async (original) => ({ ...(await original()), getAuthConfig: () => ({}) }));
vi.mock("orbit/db", async (original) => ({ ...(await original()), getDb: mocks.getDb }));
vi.mock("orbit/server/workspace-repository", () => ({
  readWorkspace: mocks.readWorkspace,
  applyWorkspaceCommand: mocks.applyWorkspaceCommand,
  checkWorkspaceCommand: mocks.checkWorkspaceCommand,
  listHouseholdMembers: mocks.listHouseholdMembers,
  listRegisteredUserCandidates: mocks.listRegisteredUserCandidates,
  addHouseholdMember: mocks.addHouseholdMember,
  removeHouseholdMember: mocks.removeHouseholdMember,
  transferHouseholdOwnership: mocks.transferHouseholdOwnership,
}));
vi.mock("orbit/server/mail-in/imap-inbox", () => ({
  listImapInbox: mocks.listImapInbox,
  getImapReview: mocks.getImapReview,
  assignImapReceiptHousehold: mocks.assignImapReceiptHousehold,
  discardImapReviewItem: mocks.discardImapReviewItem,
}));
vi.mock("orbit/server/mail-in/imap-attachment-preview", () => ({ readHeldImapAttachmentPreview: mocks.readHeldImapAttachmentPreview }));
vi.mock("orbit/server/join-requests", () => ({
  listJoinRequests: mocks.listJoinRequests,
  createJoinRequest: mocks.createJoinRequest,
  decideJoinRequest: mocks.decideJoinRequest,
}));
vi.mock("orbit/server/invitations", () => ({
  listHouseholdInvitations: mocks.listHouseholdInvitations,
  sendHouseholdInvitation: mocks.sendHouseholdInvitation,
  withdrawHouseholdInvitation: mocks.withdrawHouseholdInvitation,
}));
vi.mock("orbit/server/household-lifecycle", () => ({
  requestHouseholdDeletion: mocks.requestHouseholdDeletion,
  hardDeleteHousehold: mocks.hardDeleteHousehold,
  restoreHousehold: mocks.restoreHousehold,
}));
vi.mock("orbit/server/push-keys", () => ({ pushPublicKey: mocks.pushPublicKey }));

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

/*
 * #1326, slice 3: the household-data routes move into the engine: workspace (2),
 * preferences (1), push (2), imap-inbox (3), join-requests (2) and, under
 * households/[householdId], invitations, join-requests, lifecycle and members.
 * Their `fixture` options move to fixture-routes.js, by route id and method,
 * and give the same answer.
 *
 * THE 14 are what the route files held at a4a4e9da2. LIST3 is the fixtures
 * those files carried, read from the files: eight, on six methods of five
 * routes' worth of GET and the two writes. Every other method of the 14 had
 * none. The expected answers come from the old handlers and the fixture data
 * modules, not from the new code (the dry run's refusals are the old verdict's).
 */
const WORKSPACE_ID = "/api/workspace";
const COMMANDS_ID = "/api/workspace/commands";
const PREFERENCES_ID = "/api/preferences";
const INBOX_ID = "/api/imap-inbox";
const PREVIEW_ID = "/api/imap-inbox/[receiptId]/attachments/[attachmentId]/preview";
const REQUESTS_ID = "/api/join-requests";
const INVITATIONS_ID = "/api/households/[householdId]/invitations";
const MEMBERS_ID = "/api/households/[householdId]/members";

const LIST3 = [
  [WORKSPACE_ID, "GET"],
  [COMMANDS_ID, "POST"],
  [PREFERENCES_ID, "PUT"],
  [INBOX_ID, "GET"],
  [PREVIEW_ID, "GET"],
  [REQUESTS_ID, "GET"],
  [INVITATIONS_ID, "GET"],
  [MEMBERS_ID, "GET"],
];

/** Every method of the 14 files that had no `fixture`: they reach the real handler. */
const WITHOUT3 = [
  ["/api/push/config", "GET"],
  ["/api/push/subscriptions", "POST"],
  ["/api/push/subscriptions", "DELETE"],
  ["/api/imap-inbox/[receiptId]", "GET"],
  ["/api/imap-inbox/[receiptId]", "PUT"],
  ["/api/imap-inbox/[receiptId]", "DELETE"],
  ["/api/join-requests/[requestId]", "POST"],
  ["/api/households/[householdId]/join-requests", "POST"],
  [INVITATIONS_ID, "POST"],
  [INVITATIONS_ID, "DELETE"],
  ["/api/households/[householdId]/lifecycle", "POST"],
  [MEMBERS_ID, "POST"],
  [MEMBERS_ID, "DELETE"],
  [MEMBERS_ID, "PATCH"],
];

/** Where each of the 14 files lives in the engine. */
const FILES = {
  "/api/workspace": "workspace.ts",
  "/api/workspace/commands": "workspace/commands.ts",
  "/api/preferences": "preferences.ts",
  "/api/push/config": "push/config.ts",
  "/api/push/subscriptions": "push/subscriptions.ts",
  "/api/imap-inbox": "imap-inbox.ts",
  "/api/imap-inbox/[receiptId]": "imap-inbox/[receiptId].ts",
  [PREVIEW_ID]: "imap-inbox/[receiptId]/attachments/[attachmentId]/preview.ts",
  "/api/join-requests": "join-requests.ts",
  "/api/join-requests/[requestId]": "join-requests/[requestId].ts",
  "/api/households/[householdId]/invitations": "households/[householdId]/invitations.ts",
  "/api/households/[householdId]/join-requests": "households/[householdId]/join-requests.ts",
  "/api/households/[householdId]/lifecycle": "households/[householdId]/lifecycle.ts",
  "/api/households/[householdId]/members": "households/[householdId]/members.ts",
};
const IDS3 = Object.keys(FILES);

const NO_STORE_JSON = { "cache-control": "no-store", "content-type": "application/json" };
const COOKIE = { path: "/", httpOnly: true, sameSite: "lax", secure: false };
const SCENES = "orbit-fixture-scenes";

/** A cookie jar as kit's behaves for these calls: a value set is read back by the next `get`. */
function jar(start = {}) {
  const held = new Map(Object.entries(start));
  const sets = [];
  return {
    sets,
    cookies: {
      get: (name) => held.get(name),
      set: (name, value, options) => { held.set(name, value); sets.push([name, value, options]); },
      delete: (name) => { held.delete(name); },
    },
  };
}

/** An event as the router hands it over: the route's cookies, params, url and request. */
function eventFor(path, { method = "GET", body, params = {}, cookies = {} } = {}) {
  const { sets, cookies: held } = jar(cookies);
  const raw = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
  return {
    sets,
    event: {
      cookies: held,
      params,
      url: new URL(path, "http://localhost"),
      request: new Request(new URL(path, "http://localhost"), {
        method,
        headers: { "content-type": "application/json" },
        ...(raw === undefined ? {} : { body: raw }),
      }),
    },
  };
}

const keepSaves = { [SCENES]: "keep-saves" };

/** What the harness answers, with its body read. */
async function answer(id, method, event) {
  const response = await harness({ id, method }, event);
  expect(response, `${method} ${id}`).toBeInstanceOf(Response);
  const text = await response.text();
  const json = (response.headers.get("content-type") ?? "").startsWith("application/json");
  return { response, text, body: json && text !== "" ? JSON.parse(text) : null };
}

function expectJson(response, text, headers = NO_STORE_JSON) {
  for (const [name, value] of Object.entries(headers)) expect(response.headers.get(name), name).toBe(value);
  expect(response.headers.get("content-length")).toBe(String(new TextEncoder().encode(text).byteLength));
}

const snapshot = (value) => JSON.parse(JSON.stringify(value));
const SAMPLE = snapshot({ workspace: WORKSPACE_FIXTURE, fixtureToday: WORKSPACE_FIXTURE_TODAY });

/** An item.upsert the fixture can keep (as fixture-scenes.test.mjs saves one). */
const upsert = (item = {}) => ({
  type: "item.upsert",
  householdId: "hh-harlow-1",
  item: { id: "i-new", sectionId: "s-home", title: "Kept by the fixture", currency: "GBP", dueDate: "2026-09-01", recurrenceMonths: 12, ...item },
});

describe("fixture answers of the household-data routes (#1326, slice 3)", () => {
  it("holds a fixture for exactly the routes and methods that had one, and for no other of the 14", () => {
    const held = Object.keys(fixtureRoutes).filter((id) => IDS3.includes(id)).sort();
    expect(held).toEqual([...new Set(LIST3.map(([id]) => id))].sort());
    for (const id of held) {
      expect(Object.keys(fixtureRoutes[id]), id).toEqual(LIST3.filter(([one]) => one === id).map(([, method]) => method));
    }
    expect(LIST3).toHaveLength(8);
  });

  it.each(WITHOUT3)("%s %s has no fixture, so the real handler runs", (id, method) => {
    expect(harness({ id, method }, eventFor(id.replace(/\[(\w+)\]/g, "x")).event)).toBeUndefined();
  });

  it("answers undefined for a method none of the 14 has, as for any method that has no fixture", () => {
    const { event } = eventFor("/");
    expect(harness({ id: WORKSPACE_ID, method: "POST" }, event)).toBeUndefined();
    expect(harness({ id: COMMANDS_ID, method: "GET" }, event)).toBeUndefined();
    expect(harness({ id: COMMANDS_ID, method: "PUT" }, event)).toBeUndefined();
    expect(harness({ id: PREFERENCES_ID, method: "GET" }, event)).toBeUndefined();
    expect(harness({ id: PREFERENCES_ID, method: "POST" }, event)).toBeUndefined();
    expect(harness({ id: INBOX_ID, method: "POST" }, event)).toBeUndefined();
    expect(harness({ id: PREVIEW_ID, method: "POST" }, event)).toBeUndefined();
    expect(harness({ id: REQUESTS_ID, method: "POST" }, event)).toBeUndefined();
    expect(harness({ id: "/api/households/[householdId]/lifecycle", method: "GET" }, event)).toBeUndefined();
  });

  describe("GET /api/workspace", () => {
    it("answers the sample workspace and its fixture day, no-store, for a browser that asked for nothing", async () => {
      const { event, sets } = eventFor(WORKSPACE_ID);
      const { response, text, body } = await answer(WORKSPACE_ID, "GET", event);
      expect(response.status).toBe(200);
      expectJson(response, text);
      expect(body).toEqual(SAMPLE);
      expect(body.fixtureToday).toBe("2026-08-13");
      expect(sets).toEqual([]);
    });

    it("adds what the browser's scenes ask for, and nothing else", async () => {
      const noted = await answer(WORKSPACE_ID, "GET", eventFor(WORKSPACE_ID, { cookies: { [SCENES]: "noted-item" } }).event);
      const mot = noted.body.workspace.households.flatMap((household) => household.items).find((item) => item.id === "i-mot");
      expect(mot.notes).toBe("Book the early slot.");
      expect(noted.body.fixtureToday).toBe("2026-08-13");

      const archived = await answer(WORKSPACE_ID, "GET", eventFor(WORKSPACE_ID, { cookies: { [SCENES]: "archived-item" } }).event);
      const harlow = archived.body.workspace.households.find((household) => household.id === "hh-harlow-1");
      expect(harlow.items.find((item) => item.id === "i-archived")).toMatchObject({ status: "archived" });

      const held = await answer(WORKSPACE_ID, "GET", eventFor(WORKSPACE_ID, { cookies: { [SCENES]: "elsewhere,keep-saves" } }).event);
      expect(held.body).toEqual(SAMPLE);
    });
  });

  describe("POST /api/workspace/commands", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-08-13T09:00:00.000Z"));
    });
    afterEach(() => vi.useRealTimers());

    it("answers a good body with the sample workspace, 200 and no-store, and sets no cookie for a browser that did not ask", async () => {
      const { event, sets } = eventFor(COMMANDS_ID, { method: "POST", body: upsert() });
      const { response, text, body } = await answer(COMMANDS_ID, "POST", event);
      expect(response.status).toBe(200);
      expectJson(response, text);
      expect(body).toEqual(SAMPLE);
      expect(sets).toEqual([]);
    });

    it("keeps an item.upsert in the saved cookie for a browser that asked for keep-saves, and answers it in the workspace", async () => {
      const { event, sets } = eventFor(COMMANDS_ID, { method: "POST", body: upsert(), cookies: { [SCENES]: "archived-item,keep-saves" } });
      const { response, text, body } = await answer(COMMANDS_ID, "POST", event);
      expect(response.status).toBe(200);
      expectJson(response, text);
      expect(sets).toHaveLength(1);
      const [[name, value, options]] = sets;
      expect(name).toBe("orbit-fixture-saved");
      expect(options).toEqual(COOKIE);
      const kept = JSON.parse(value);
      expect(kept).toHaveLength(1);
      expect(kept[0].householdId).toBe("hh-harlow-1");
      expect(kept[0].item).toMatchObject({
        id: "i-new", sectionId: "s-home", title: "Kept by the fixture", currency: "GBP", dueDate: "2026-09-01",
        scheduleKind: "renewal", recurrenceMonths: 12, importance: null, status: "active", version: 1,
        updatedAt: "2026-08-13T09:00:00.000Z",
      });
      const harlow = body.workspace.households.find((household) => household.id === "hh-harlow-1");
      expect(harlow.items.find((item) => item.id === "i-new")).toEqual(kept[0].item);
      expect(harlow.items.find((item) => item.id === "i-archived")).toMatchObject({ status: "archived" });
      expect(body.fixtureToday).toBe("2026-08-13");
    });

    it("keeps the last sections.replace in its own cookie for a browser that asked for keep-saves", async () => {
      const sections = [{ id: "s-home", name: "Home", icon: "home", accent: "blue" }];
      const command = { type: "sections.replace", householdId: "hh-harlow-1", sections };
      const { event, sets } = eventFor(COMMANDS_ID, { method: "POST", body: command, cookies: keepSaves });
      const { response } = await answer(COMMANDS_ID, "POST", event);
      expect(response.status).toBe(200);
      expect(sets.map(([name]) => name)).toEqual(sets.length ? ["orbit-fixture-sections"] : []);
    });

    it("answers a body the engine's parse refuses, and one that is no JSON, as the sample workspace too: a fixture never refuses a real save, and keeps nothing", async () => {
      for (const body of [upsert({ title: "  " }), "{", "null", "[]"]) {
        const { event, sets } = eventFor(COMMANDS_ID, { method: "POST", body, cookies: keepSaves });
        const { response, body: answered } = await answer(COMMANDS_ID, "POST", event);
        expect(response.status, String(body)).toBe(200);
        expect(answered, String(body)).toEqual(SAMPLE);
        expect(sets, String(body)).toEqual([]);
      }
    });

    it("answers a dry run that would go through with {} and keeps nothing, with or without keep-saves", async () => {
      for (const cookies of [{}, keepSaves]) {
        const { event, sets } = eventFor(COMMANDS_ID, { method: "POST", body: { ...upsert(), dryRun: true }, cookies });
        const { response, text, body } = await answer(COMMANDS_ID, "POST", event);
        expect(response.status).toBe(200);
        expectJson(response, text);
        expect(body).toEqual({});
        expect(sets).toEqual([]);
      }
    });

    it("answers a dry run the engine's parse refuses as a 200 verdict in the member's words, never as a 4xx", async () => {
      const refused = [
        [{ ...upsert({ title: "  " }), dryRun: true }, { code: "item_name_missing", message: "not yet — give it a name" }],
        [{ ...upsert({ dueDate: undefined }), dryRun: true }, { code: "repeat_needs_date" }],
      ];
      for (const [command, expected] of refused) {
        const { event, sets } = eventFor(COMMANDS_ID, { method: "POST", body: command, cookies: keepSaves });
        const { response, text, body } = await answer(COMMANDS_ID, "POST", event);
        expect(response.status).toBe(200);
        expectJson(response, text);
        expect(body).toEqual({ refusal: expect.objectContaining(expected) });
        expect(typeof body.refusal.message).toBe("string");
        expect(body.refusal.message.length).toBeGreaterThan(0);
        expect(sets).toEqual([]);
      }
    });

    it("answers a dry run that is not an object, or says dryRun any other way, as a real save", async () => {
      for (const body of [{ ...upsert(), dryRun: "true" }, { ...upsert(), dryRun: 1 }]) {
        const { event } = eventFor(COMMANDS_ID, { method: "POST", body });
        const { body: answered } = await answer(COMMANDS_ID, "POST", event);
        expect(answered).toEqual(SAMPLE);
      }
    });
  });

  describe("PUT /api/preferences", () => {
    const FULL = {
      theme: "dawn", textSize: "large", emailNotifications: false, pushNotifications: true, labelDays: 90,
      skyDriver: "warning", planetSize: "importance", importanceOfferDismissed: true,
      recoveryBundleWarningDismissedAt: "2026-08-13T10:00:00.000Z",
    };
    const DEFAULTS = {
      theme: "dawn", textSize: "comfortable", emailNotifications: true, pushNotifications: true, labelDays: 30,
      skyDriver: "due", planetSize: "cost", importanceOfferDismissed: false,
    };

    it("answers the preference it was given, without the recovery bundle time, 200 and no-store; no cookie unless keep-saves", async () => {
      const { event, sets } = eventFor(PREFERENCES_ID, { method: "PUT", body: FULL });
      const { response, text, body } = await answer(PREFERENCES_ID, "PUT", event);
      expect(response.status).toBe(200);
      expectJson(response, text);
      const { recoveryBundleWarningDismissedAt: _held, ...given } = FULL;
      expect(body).toEqual({ preference: given });
      expect(sets).toEqual([]);
    });

    it("fills what the body leaves out with the schema's defaults", async () => {
      const { event } = eventFor(PREFERENCES_ID, { method: "PUT", body: { theme: "dawn" } });
      const { body } = await answer(PREFERENCES_ID, "PUT", event);
      expect(body).toEqual({ preference: DEFAULTS });
    });

    it("holds the planet-name days, sky driver, planet size, importance offer and recovery time for a browser that asked for keep-saves, in that order", async () => {
      const { event, sets } = eventFor(PREFERENCES_ID, { method: "PUT", body: FULL, cookies: { [SCENES]: "full-sky,keep-saves" } });
      await answer(PREFERENCES_ID, "PUT", event);
      expect(sets).toEqual([
        ["orbit-fixture-label-days", "90", COOKIE],
        ["orbit-fixture-sky-driver", "warning", COOKIE],
        ["orbit-fixture-planet-size", "importance", COOKIE],
        ["orbit-fixture-importance-offer-dismissed", "true", COOKIE],
        ["orbit-fixture-recovery-bundle-warning-dismissed-at", "2026-08-13T10:00:00.000Z", COOKIE],
      ]);
    });

    it("holds the defaults a bare body filled in, and no recovery time when none was sent", async () => {
      const { event, sets } = eventFor(PREFERENCES_ID, { method: "PUT", body: { theme: "dawn" }, cookies: keepSaves });
      await answer(PREFERENCES_ID, "PUT", event);
      expect(sets).toEqual([
        ["orbit-fixture-label-days", "30", COOKIE],
        ["orbit-fixture-sky-driver", "due", COOKIE],
        ["orbit-fixture-planet-size", "cost", COOKIE],
        ["orbit-fixture-importance-offer-dismissed", "false", COOKIE],
      ]);
    });
  });

  describe("GET /api/imap-inbox", () => {
    it("answers the sample inbox, 200 and no-store", async () => {
      const { response, text, body } = await answer(INBOX_ID, "GET", eventFor(INBOX_ID).event);
      expect(response.status).toBe(200);
      expectJson(response, text);
      expect(body).toEqual(snapshot(INBOX_FIXTURE));
      expect(body.receipts.length).toBeGreaterThan(0);
    });
  });

  describe("GET /api/join-requests", () => {
    it("answers the one pending request, in the real route's shape, 200 and no-store", async () => {
      const { response, text, body } = await answer(REQUESTS_ID, "GET", eventFor(REQUESTS_ID).event);
      expect(response.status).toBe(200);
      expectJson(response, text);
      expect(body).toEqual({
        requests: [{
          id: "jr-rob-seaside",
          householdId: "hh-seaside-4551",
          householdName: "Seaside Cottage",
          userId: "u-rob",
          displayName: "Rob Harlow",
          createdAt: "2026-08-11T12:00:00.000Z",
        }],
      });
    });
  });

  describe("the ones that read the household or the receipt from the path", () => {
    const HOUSEHOLDS = [...new Set([...Object.keys(MEMBERS_FIXTURE), ...Object.keys(INVITATIONS_FIXTURE)]), "hh-unknown"];

    it.each(HOUSEHOLDS)("GET members of %s answers its roster, or an empty one for a household with no entry", async (householdId) => {
      const path = `/api/households/${householdId}/members`;
      const { response, text, body } = await answer(MEMBERS_ID, "GET", eventFor(path, { params: { householdId } }).event);
      expect(response.status).toBe(200);
      expectJson(response, text);
      expect(body).toEqual(Object.hasOwn(MEMBERS_FIXTURE, householdId) ? snapshot(MEMBERS_FIXTURE[householdId]) : { members: [], candidates: [] });
    });

    it.each(HOUSEHOLDS)("GET invitations of %s answers its list, or an empty one for a household with no entry", async (householdId) => {
      const path = `/api/households/${householdId}/invitations`;
      const { response, text, body } = await answer(INVITATIONS_ID, "GET", eventFor(path, { params: { householdId } }).event);
      expect(response.status).toBe(200);
      expectJson(response, text);
      expect(body).toEqual({ invitations: Object.hasOwn(INVITATIONS_FIXTURE, householdId) ? snapshot(INVITATIONS_FIXTURE[householdId]) : [] });
    });

    it("holds a roster for Harlow Home with its owner, and an invitation the owner sent (the list is not empty by accident)", () => {
      expect(MEMBERS_FIXTURE["hh-harlow-1"].members[0]).toMatchObject({ id: "u-fixture", role: "owner" });
      expect(INVITATIONS_FIXTURE["hh-harlow-1"][0]).toMatchObject({ id: "inv-fixture-1", householdId: "hh-harlow-1" });
    });

    const STAGED = INBOX_FIXTURE.receipts.flatMap((receipt) => (receipt.attachments ?? []).map((attachment) => [receipt.id, attachment]));
    const previewPath = (receiptId, attachmentId, query = "") => `/api/imap-inbox/${receiptId}/attachments/${attachmentId}/preview${query}`;
    const previewEvent = (receiptId, attachmentId, query = "") =>
      eventFor(previewPath(receiptId, attachmentId, query), { params: { receiptId, attachmentId } }).event;

    it("has a held attachment to answer for (the list below is not empty by accident)", () => {
      expect(STAGED.map(([, attachment]) => attachment.id)).toContain("a-insurance-1");
    });

    it.each(STAGED.map(([receiptId, attachment]) => [receiptId, attachment.id, attachment.displayName]))(
      "GET the preview of %s/%s answers the placeholder page of %s under the document headers, as one page",
      async (receiptId, attachmentId, displayName) => {
        const { response, text } = await answer(PREVIEW_ID, "GET", previewEvent(receiptId, attachmentId));
        const svg = placeholderPageSvg(displayName);
        expect(response.status).toBe(200);
        expect(text).toBe(svg);
        expect(Object.fromEntries(response.headers)).toEqual({
          "cache-control": "private, no-store",
          "content-disposition": "inline",
          "content-length": String(Buffer.byteLength(svg)),
          "content-security-policy": "default-src 'none'; sandbox",
          "content-type": "image/svg+xml",
          "x-content-type-options": "nosniff",
          "x-orbit-page-count": "1",
        });
        const first = await answer(PREVIEW_ID, "GET", previewEvent(receiptId, attachmentId, "?page=1"));
        expect(first.text).toBe(svg);
      },
    );

    it("answers a bare 404 for a receipt or an attachment the sample does not hold, and for an attachment of another receipt", async () => {
      const [[receiptId, attachment]] = STAGED;
      const other = INBOX_FIXTURE.receipts.find((receipt) => receipt.id !== receiptId);
      for (const [receipt, attachmentId] of [["r-nothing", attachment.id], [receiptId, "a-nothing"], [other.id, attachment.id]]) {
        const response = await harness({ id: PREVIEW_ID, method: "GET" }, previewEvent(receipt, attachmentId));
        expect(response.status, `${receipt}/${attachmentId}`).toBe(404);
        expect(await response.text()).toBe("");
      }
    });
  });

  it("holds none of the fixture data in the engine: no engine file under routes/ imports a fixture module", () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "server", "http");
    for (const file of Object.values(FILES)) {
      const path = join(root, "routes", file);
      if (!existsSync(path)) continue;
      expect(readFileSync(path, "utf8"), file).not.toMatch(/from\s+["'][^"']*(fixture|\$lib|placeholder)[^"']*["']/i);
    }
  });
});

/*
 * The wrapper's order, on the routes themselves. The harness answers before the
 * maintenance guard, the session and the CSRF check, which all need a database
 * the fixture harness does not have; a fixture that throws gets the route's own
 * envelope; and a method with no fixture goes down the real path.
 */
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
// chunk-inputs: src/server/http/routes/**
const loadRoute = (id) => import(/* @vite-ignore */ join(ROOT, "src/server/http/routes", FILES[id]));
const asHarness = (id, method) => (seen) => harness({ id, method }, seen);

describe("the moved routes and their fixtures (#1326, slice 3)", () => {
  beforeEach(() => {
    for (const name of mocks.names) mocks[name].mockReset();
    mocks.assertOutsideMaintenance.mockReset().mockRejectedValue(new Error("the maintenance guard was reached"));
    mocks.requireSession.mockReset().mockRejectedValue(new Error("a session was asked for"));
    mocks.assertCsrf.mockReset().mockImplementation(() => { throw new Error("the CSRF token was checked"); });
    mocks.getDb.mockReset().mockImplementation(() => { throw new Error("the database was reached"); });
  });

  const HELD = INBOX_FIXTURE.receipts.find((one) => one.attachments?.some((attachment) => attachment.id === "a-insurance-1"));

  const reached = () => [
    mocks.assertOutsideMaintenance, mocks.requireSession, mocks.assertCsrf, mocks.getDb, ...mocks.names.map((name) => mocks[name]),
  ].filter((fn) => fn.mock.calls.length > 0).length;

  it.each(LIST3)("%s %s answers from its fixture before the maintenance guard, the session and the CSRF check", async (id, method) => {
    const { event } = {
      [WORKSPACE_ID]: eventFor(WORKSPACE_ID),
      [COMMANDS_ID]: eventFor(COMMANDS_ID, { method: "POST", body: { ...upsert(), dryRun: true } }),
      [PREFERENCES_ID]: eventFor(PREFERENCES_ID, { method: "PUT", body: { theme: "dawn" } }),
      [INBOX_ID]: eventFor(INBOX_ID),
      [PREVIEW_ID]: eventFor(`/api/imap-inbox/${HELD.id}/attachments/a-insurance-1/preview`, { params: { receiptId: HELD.id, attachmentId: "a-insurance-1" } }),
      [REQUESTS_ID]: eventFor(REQUESTS_ID),
      [INVITATIONS_ID]: eventFor("/api/households/hh-harlow-1/invitations", { params: { householdId: "hh-harlow-1" } }),
      [MEMBERS_ID]: eventFor("/api/households/hh-harlow-1/members", { params: { householdId: "hh-harlow-1" } }),
    }[id];
    const route = await loadRoute(id);
    const response = await route[method](event, asHarness(id, method));
    expect(response.status).toBe(200);
    expect(reached()).toBe(0);
  });

  it.each(WITHOUT3)("%s %s has no fixture: with the harness on it goes down the real path, to the maintenance guard first", async (id, method) => {
    const route = await loadRoute(id);
    const { event } = eventFor(id.replace(/\[(\w+)\]/g, "x"), { method, ...(method === "GET" ? {} : { body: {} }), params: { householdId: "x", receiptId: "x", requestId: "x", attachmentId: "x" } });
    const response = await route[method](event, asHarness(id, method));
    expect(response.status).toBe(500);
    expect(mocks.assertOutsideMaintenance).toHaveBeenCalledTimes(1);
  });

  it("answers a fixture that throws in the route's own error envelope: a preference the schema refuses is a 422 validation_failed", async () => {
    const { PUT } = await loadRoute(PREFERENCES_ID);
    const response = await PUT(eventFor(PREFERENCES_ID, { method: "PUT", body: { theme: "atlas" } }).event, asHarness(PREFERENCES_ID, "PUT"));
    expect(response.status).toBe(422);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const { error } = await response.json();
    expect(error.code).toBe("validation_failed");
    expect(reached()).toBe(0);
  });

  it("answers a preference body that is no JSON in the envelope's own 400 invalid_json", async () => {
    const { PUT } = await loadRoute(PREFERENCES_ID);
    const response = await PUT(eventFor(PREFERENCES_ID, { method: "PUT", body: "{" }).event, asHarness(PREFERENCES_ID, "PUT"));
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe("invalid_json");
    expect(reached()).toBe(0);
  });

  it("answers a preview page the fixture's own parse refuses with the 400 envelope, before it looks for the receipt", async () => {
    const { GET } = await loadRoute(PREVIEW_ID);
    const path = "/api/imap-inbox/r-nothing/attachments/a-nothing/preview?page=0";
    const response = await GET(eventFor(path, { params: { receiptId: "r-nothing", attachmentId: "a-nothing" } }).event, asHarness(PREVIEW_ID, "GET"));
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe("document_preview_page_invalid");
  });

  it("answers a second page of a one-page placeholder with the 404 envelope", async () => {
    const [receipt] = INBOX_FIXTURE.receipts.filter((one) => one.attachments?.length);
    const attachment = receipt.attachments[0];
    const { GET } = await loadRoute(PREVIEW_ID);
    const path = `/api/imap-inbox/${receipt.id}/attachments/${attachment.id}/preview?page=2`;
    const response = await GET(eventFor(path, { params: { receiptId: receipt.id, attachmentId: attachment.id } }).event, asHarness(PREVIEW_ID, "GET"));
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.json()).toEqual({
      error: { code: "document_preview_page_not_found", message: "That page is past the end of this document" },
    });
  });
});

/*
 * #1326 slice 3, specification part 1, point 5: hooks.server.js loads
 * fixture-routes.js in every deployment, so loading it must not by itself load an
 * engine module hooks.server.js did not already load. Shown on the static
 * import graph: every engine file (under src/) that fixture-routes.js reaches by
 * a static import is also reached by hooks.server.js's other static imports. A
 * dynamic import() is lazy and does not count; that is how the three limits'
 * modules are loaded, when their fixture is asked for.
 */
describe("loading fixture-routes.js loads no engine module hooks.server.js did not (#1326)", () => {
  // chunk-inputs: web/src/hooks.server.js web/src/lib/server/*.js web/src/lib/data/fixtures/*.js src/server/http/routes/**
  const web = join(ROOT, "web/src");
  const SOURCE = join(ROOT, "src");
  const hooks = join(web, "hooks.server.js");
  const fixtures = join(web, "lib/server/fixture-routes.js");

  const STATIC_IMPORT = /(?:^|[\n;])\s*(?:import|export)\s+(?!type\b)[^;]*?\bfrom\s*["']([^"']+)["']|(?:^|[\n;])\s*import\s*["']([^"']+)["']/g;

  function resolveSpecifier(from, specifier) {
    let base;
    if (specifier.startsWith(".")) base = join(dirname(from), specifier);
    else if (specifier.startsWith("$lib/")) base = join(web, "lib", specifier.slice(5));
    else if (specifier.startsWith("orbit/")) base = join(SOURCE, specifier.slice(6));
    else if (specifier.startsWith("@/")) base = join(SOURCE, specifier.slice(2));
    else return null;
    for (const candidate of [base, `${base}.js`, `${base}.ts`, join(base, "index.js"), join(base, "index.ts")]) {
      if (/\.(js|ts)$/.test(candidate) && existsSync(candidate)) return candidate;
    }
    return `unresolved:${specifier}`;
  }

  function staticImports(file) {
    const code = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
    return [...code.matchAll(STATIC_IMPORT)].map((match) => match[1] ?? match[2]);
  }

  function reach(entry, skip = new Set()) {
    const seen = new Set();
    const pending = [entry];
    while (pending.length > 0) {
      const file = pending.pop();
      if (seen.has(file) || skip.has(file)) continue;
      seen.add(file);
      if (file.startsWith("unresolved:")) continue;
      for (const specifier of staticImports(file)) {
        const target = resolveSpecifier(file, specifier);
        if (target) pending.push(target);
      }
    }
    return seen;
  }

  const engine = (file) => file.startsWith(SOURCE) || /^unresolved:(orbit|@)\//.test(file);

  it("reads its imports the way the bundler does (the walk is not empty)", () => {
    const own = reach(fixtures);
    expect(own.has(join(web, "lib/data/fixtures/admin.js"))).toBe(true);
    const others = reach(hooks, new Set([fixtures]));
    expect(others.has(join(web, "lib/server/archive-slot.js"))).toBe(true);
    expect(others.has(fixtures)).toBe(false);
    expect(staticImports(fixtures)).toContain("@sveltejs/kit");
  });

  it("reaches no engine file that hooks.server.js's other static imports do not", () => {
    const already = reach(hooks, new Set([fixtures]));
    const added = [...reach(fixtures)].filter((file) => engine(file) && !already.has(file));
    expect(added.map((file) => file.replace(ROOT, ""))).toEqual([]);
  });
});
