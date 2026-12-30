/*
 * One Orbit for the administration tests of #2131, held in memory: the reads
 * the screen makes, answered in the routes' own shapes, and the writes, which
 * change what the next read answers as the engine would. The unit tests mount
 * the page over it (./administration-screen.mjs) and the rig puts it behind
 * page.route (web/tests/rig/administration-support.js), so both speak about
 * the same five people the ratified mock-up draws
 * (design/v19/administration/round-2).
 *
 * It answers as a live instance does (no `fixtureToday`), so a failed read is
 * a failed read and not the fixture harness's stand-in values.
 *
 *   const orbit = administrationOrbit(SCENES.trouble);
 *   orbit.answer("GET", "/api/admin/users")   { status, json }
 *   orbit.sent                                every write, in order
 *   orbit.fails("users")                      that read answers 500 from now on
 *   orbit.refuse("PUT /api/admin/users", { status, code, message })   the next one only
 *   orbit.hold("PUT /api/admin/users")        the next one waits; returns the release
 *   orbit.hold(key, (body) => body.userId === "u-rob")   only his waits
 *   orbit.holdReads()                         every read of a setting waits; returns the release
 *   orbit.holdReads({ asAsked: true })        and answers what was so when it was asked
 *
 * One field the server does not have yet: a person in the people answer who has
 * no way to sign in carries `setupLinkEndsAt`, the end of their newest unused
 * setup link or null for none; for everyone else the key is absent
 * (tests/integration/admin-setup-link-ends-2131.test.ts).
 */
import { SESSION_FIXTURE, WORKSPACE_FIXTURE } from "../../web/src/lib/data/fixtures/workspace.js";

/** The clock every date here is read against: Monday 21 December 2026, 10:42 (UTC, and so London). */
export const NOW = "2026-12-21T10:42:00.000Z";
const at = (/** @type {number} */ minutesAgo) => new Date(Date.parse(NOW) - minutesAgo * 60_000).toISOString();
const MB = 1_048_576;
const GB = 1_073_741_824;

export const PASSWORD = "the-administrators-own";

const person = (/** @type {string} */ id, /** @type {string} */ displayName, /** @type {string} */ local, /** @type {object} */ over = {}) => ({
  id, displayName, email: `${local}@harlow.example`, isInstanceAdmin: false, isPrimaryAdministrator: false, disabledAt: null, ...over,
});

/** The mock-up's five. Ned is the one signed in, and the primary administrator. */
export const FIVE = () => [
  person("u-gran", "Gran", "gran"),
  person("u-rob", "Rob Harlow", "rob"),
  person("u-fixture", "Ned Harlow", "ned", { isInstanceAdmin: true, isPrimaryAdministrator: true }),
  person("u-sue", "Sue Harlow", "sue"),
  person("u-emma", "Emma Harlow", "emma"),
];

/** Nine people, so the search is drawn: the five, and four with a system of their own. */
export const NINE = () => [
  ...FIVE(),
  person("u-hugo", "Hugo Lind", "hugo", { disabledAt: "2026-12-02T09:00:00.000Z" }),
  person("u-aisha", "Aisha Bell", "aisha", { isInstanceAdmin: true }),
  person("u-owen", "Owen Price", "owen"),
  person("u-carys", "Carys Lloyd", "carys"),
];

/** Three who cannot sign in yet: Sue's link still works, Rob's has run out, Gran has none. */
export const JOINING = () => FIVE().map((one) => {
  const ends = /** @type {Record<string, string | null>} */ ({ "u-sue": "2026-12-28T09:00:00.000Z", "u-rob": "2026-12-14T09:00:00.000Z", "u-gran": null });
  return one.id in ends ? { ...one, setupLinkEndsAt: ends[one.id] } : one;
});

/** Who is in what. The owner is not always first, and Emma's systems are not in the order her card says them. */
const MEMBERS = {
  "hh-harlow-1": [["u-emma", "Emma Harlow", "member"], ["u-fixture", "Ned Harlow", "owner"]],
  "hh-seaside-4551": [["u-rob", "Rob Harlow", "member"], ["u-emma", "Emma Harlow", "owner"], ["u-fixture", "Ned Harlow", "member"]],
  "hh-mumdad-2480": [["u-fixture", "Ned Harlow", "member"], ["u-sue", "Sue Harlow", "owner"]],
  "hh-narrow-15033": [["u-rob", "Rob Harlow", "owner"]],
  "hh-grans-1307": [["u-gran", "Gran", "member"], ["u-emma", "Emma Harlow", "owner"]],
};

/** A mailbox that is set up and collecting, as /api/admin/mailbox answers it. */
export const MAILBOX = (/** @type {object} */ over = {}) => ({
  configured: true, enabled: true, host: "mail.harlow.example", port: 993, accountUser: "orbit@harlow.example",
  mailbox: "INBOX", tlsServerName: "mail.harlow.example", providerProfile: "mailcow", trustedRecipientHeader: "X-Original-To",
  pollSeconds: 300, verificationState: "verified", verifiedAt: "2026-11-03T09:00:00.000Z",
  aliasPattern: "orbit+<code>@harlow.example", credentialSetAt: "2026-11-03T09:00:00.000Z", credentialSetBy: "Ned Harlow",
  hasPassword: true, hasAliasKey: true, version: 3, checkRunning: false,
  health: { status: "available", smtp: "available", imap: "available", checkedAt: at(2), credentialLocked: false },
  ...over,
});
/** A mailbox nobody has set up. */
export const NO_MAILBOX = () => MAILBOX({
  configured: false, enabled: false, host: "", accountUser: "", tlsServerName: "", providerProfile: "other",
  verificationState: "unconfigured", verifiedAt: null, aliasPattern: null, credentialSetAt: null, credentialSetBy: null,
  hasPassword: false, hasAliasKey: false, version: null,
  health: { status: "not_configured", smtp: "not_configured", imap: "not_configured", checkedAt: null, credentialLocked: false },
});

/** Sending through the mailbox's account, as /api/admin/sending answers it. */
export const SENDING = (/** @type {object} */ over = {}) => ({
  configured: true, via: "mailbox", host: "mail.harlow.example", port: 587, security: "starttls", user: "orbit@harlow.example",
  senderName: "Orbit", senderAddress: "orbit@harlow.example", sendsAs: "Orbit <orbit@harlow.example>", password: "mailbox",
  credentialSetBy: "Ned Harlow", credentialSetAt: "2026-11-03T09:00:00.000Z", source: "ui", setBy: "Ned Harlow", setAt: "2026-11-03T09:00:00.000Z",
  lastSent: { what: "reminder", at: at(41) }, version: 2, ...over,
});
/** Nothing set up to send with. */
export const NO_SENDING = () => ({
  configured: false, via: null, host: null, port: null, security: null, user: null, senderName: null, senderAddress: null,
  sendsAs: null, password: null, credentialSetBy: null, credentialSetAt: null, source: null, setBy: null, setAt: null, lastSent: null, version: null,
});

const job = (/** @type {string} */ id, /** @type {string} */ kind, /** @type {number} */ ago, /** @type {object} */ over = {}) => ({
  id: `${id}0000-0000-4000-8000-000000000000`, kind, status: "completed", attempts: 1, lastErrorCode: null, nextAttemptAt: null,
  createdAt: at(ago + 1), updatedAt: at(ago), ...over,
});
/** Three finished jobs, not in the order the screen lists them (newest first). */
const DONE_JOBS = () => [job("5b10", "scan", 71), job("9a07", "scan", 34), job("77f2", "preview", 36)];
/** The one the scanner missed: three tries, the last at 10:02. */
export const FAILED_JOB = () => job("4c1e", "scan", 40, { status: "failed", attempts: 3, lastErrorCode: "scanner_unavailable" });

const FINE = { locked: false, lockedItems: 0, lockedReceipts: 0, damagedValues: 0, damagedItems: 0, damagedReceipts: 0, damagedDocuments: 0 };
export const PROVIDER = "https://id.harlow.example/realms/home";
const who = (/** @type {string} */ userId, /** @type {string} */ displayName) => ({ userId, displayName });
/** The old provider: Ned, Rob and Gran still linked, and only Ned has a password. */
export const PROVIDER_LINKS = (/** @type {object} */ over = {}) => ({
  providers: [{
    issuer: PROVIDER, configured: false,
    members: [who("u-gran", "Gran"), who("u-fixture", "Ned Harlow"), who("u-rob", "Rob Harlow")],
    stranded: [who("u-rob", "Rob Harlow"), who("u-gran", "Gran")],
  }],
  primary: who("u-fixture", "Ned Harlow"), viewerIsPrimary: true, viewerHasPassword: true, ...over,
});

/** Everything at rest: nothing needs anybody. */
const REST = () => ({
  users: FIVE(),
  mailbox: MAILBOX(),
  sending: SENDING(),
  probes: { mailbox: { result: "available", at: "2026-11-03T09:00:00.000Z" }, relay: { result: "available", at: "2026-11-03T09:05:00.000Z" } },
  jobs: DONE_JOBS(),
  jobCounts: /** @type {Record<string, number>} */ ({ completed: 41 }),
  rotation: { inProgress: false, startedAt: /** @type {string | null} */ (null), secondKeyLoaded: false },
  metadata: { ...FINE },
  previews: { previewBytes: /** @type {number | null} */ (212 * MB), previewsPending: /** @type {number | null} */ (0) },
  /** Why this start could not copy the environment file's SMTP lines. @type {{ reason: "key_unavailable" | "lines_unusable" } | null} */
  importSkipped: null,
  /** What the setup check comes to. */
  probe: "delivered",
  /** The services that are not healthy, by id. @type {Record<string, object>} */
  unwell: {},
  bundle: { exported: true, exportedAt: /** @type {string | null} */ ("2026-11-03T09:00:00.000Z"), rotationCompletedAt: /** @type {string | null} */ (null) },
  dismissedAt: /** @type {string | null} */ (null),
  /** The reader's own settings, as the session carries them. @type {Record<string, any>} */
  preferences: {},
  /** The systems an import has closed for now, by id. @type {string[]} */
  importing: [],
  recoverable: /** @type {{ id: string, name: string, deleteAfter: string }[]} */ ([]),
  providerLinks: PROVIDER_LINKS({ providers: [] }),
  viaProvider: false,
  hasPassword: true,
  contact: { address: /** @type {string | null} */ (null), version: 1, updatedAt: null },
  /** What a landed invitation or setup link says of its email. @type {string | null} */
  sendError: null,
  /** Who the removal of the provider's links could not mail. @type {string[]} */
  unmailed: [],
  /** Whether the sign-in provider takes a step-up start and says where to go (otherwise it cannot be reached). */
  handover: false,
});
/** @typedef {ReturnType<typeof REST>} Orbit */

/** The mock-up's scenes, as what the server would answer. Named as the mock-up names them. */
export const SCENES = {
  rest: {},
  mailnew: { mailbox: NO_MAILBOX(), sending: NO_SENDING(), probes: { mailbox: null, relay: null } },
  sending: { sending: NO_SENDING(), probes: { mailbox: null, relay: null } },
  copied: { sending: SENDING({ source: "imported", setAt: "2026-11-07T08:00:00.000Z", setBy: null }) },
  keychange: { rotation: { inProgress: true, startedAt: at(3 * 1440), secondKeyLoaded: true } },
  keylost: { rotation: { inProgress: true, startedAt: at(3 * 1440), secondKeyLoaded: false } },
  locked: {
    metadata: { ...FINE, locked: true, lockedItems: 14, lockedReceipts: 3 },
    users: FIVE().map((one) => ({ ...one, email: null, metadataStatus: { email: "metadata_locked" } })),
  },
  damaged: {
    metadata: { ...FINE, damagedValues: 6, damagedItems: 4, damagedReceipts: 1, damagedDocuments: 1 },
    users: FIVE().map((one) => (one.id === "u-sue" ? { ...one, email: null, metadataStatus: { email: "metadata_integrity_failed" } } : one)),
  },
  provider: { providerLinks: PROVIDER_LINKS(), viaProvider: true },
  bundle: { bundle: { exported: false, exportedAt: null, rotationCompletedAt: null } },
  trouble: {
    /* Nothing newer than the failed test says otherwise, so it still stands. */
    sending: SENDING({ lastSent: { what: "reminder", at: "2026-12-21T09:12:00.000Z" } }),
    probes: { mailbox: { result: "available", at: at(10) }, relay: { result: "smtp_rejected", at: "2026-12-21T09:40:00.000Z" } },
    jobs: [...DONE_JOBS(), FAILED_JOB()],
    jobCounts: { completed: 41, failed: 1 },
    bundle: { exported: false, exportedAt: null, rotationCompletedAt: null },
    recoverable: [{ id: "hh-allotment", name: "The Allotment", deleteAfter: "2027-01-02T09:00:00.000Z" }],
  },
  systems: { recoverable: [{ id: "hh-allotment", name: "The Allotment", deleteAfter: "2027-01-02T09:00:00.000Z" }] },
  many: { users: NINE() },
  joining: { users: JOINING() },
};

/** The reads by the screen's own name for them (`failed.<key>` in lib/data/workspace.js). */
const READS = {
  users: "/api/admin/users", relay: "/api/admin/mailbox", sending: "/api/admin/sending", contact: "/api/admin/contact",
  uploadLimit: "/api/admin/upload-limit", mailLimit: "/api/admin/mail-limit", archiveStorage: "/api/admin/archive-storage",
  rotation: "/api/admin/documents/rotation", metadata: "/api/admin/documents/health", recoveryBundle: "/api/admin/recovery-bundle",
  services: "/api/admin/health", operations: "/api/admin/operations", owners: "/api/households/*/members",
  workspace: "/api/workspace", session: "/api/auth/session",
};
export const READ_KEYS = /** @type {(keyof typeof READS)[]} */ (Object.keys(READS));

const envelope = (/** @type {string} */ code, /** @type {string} */ message) => ({ error: { code, message } });
const week = () => new Date(Date.parse(NOW) + 7 * 86_400_000).toISOString();

/** @param {Partial<Record<keyof Orbit, any>>} [over] a scene, or any part of one */
export function administrationOrbit(over = {}) {
  const state = /** @type {Orbit} */ (structuredClone({ ...REST(), ...over }));
  const limits = {
    upload: { maxBytes: 50 * MB, defaultBytes: 50 * MB, overrideBytes: null, minBytes: MB, ceilingBytes: 100 * MB, version: 5, updatedAt: null },
    mail: { maxBytes: 25 * MB, defaultBytes: 25 * MB, overrideBytes: null, minBytes: MB, ceilingBytes: 50 * MB, version: 6, updatedAt: null },
    archive: {
      retentionHours: 6, keepPerHousehold: 2, maxTotalBytes: 10 * GB,
      defaults: { retentionHours: 6, keepPerHousehold: 2, maxTotalBytes: 10 * GB },
      overrides: { retentionHours: null, keepPerHousehold: null, maxTotalBytes: null },
      bounds: { retentionHours: [1, 720], keepPerHousehold: [1, 10], maxTotalGigabytes: [1, 102_400] }, version: 7, updatedAt: null,
    },
  };
  const members = structuredClone(MEMBERS);
  /** @type {{ method: string, path: string, body: any }[]} */
  const sent = [];
  /** @type {{ method: string, path: string }[]} */
  const reads = [];
  const failing = new Set();
  /** @type {Map<string, { status: number, code: string, message: string }[]>} */
  const refusals = new Map();
  /** @type {Map<string, { until: Promise<void>, match: (body: any) => boolean }>} */
  const held = new Map();
  let failedAs = 500;
  /** @type {{ until: Promise<void>, asAsked: boolean } | null} */
  let readsHeld = null;

  const roster = () => ({ users: state.users, totalUsers: state.users.length, truncated: false });
  const workspace = () => {
    const one = structuredClone(WORKSPACE_FIXTURE);
    for (const household of one.households) Object.assign(household, { today: NOW.slice(0, 10), memberCount: (/** @type {any} */ (members))[household.id].length });
    /* A system being imported answers with its name and nothing in it (src/server/workspace-repository.ts). */
    for (const household of one.households.filter(({ id }) => state.importing.includes(id))) {
      Object.assign(household, { importInProgress: true, sections: [], items: [], activities: [], readNotificationIds: [], dismissedNotificationIds: [] });
    }
    return { ...one, recoverableHouseholds: state.recoverable };
  };

  /** @param {string} path @returns {any} */
  function read(path) {
    switch (path) {
      case "/api/auth/session": return {
        ...structuredClone(SESSION_FIXTURE),
        user: { ...SESSION_FIXTURE.user, ...state.preferences, isInstanceAdmin: true, recoveryBundleWarningDismissedAt: state.dismissedAt },
      };
      case "/api/auth/methods": return { local: { set: state.hasPassword, changedAt: null }, oidc: [] };
      case "/api/auth/sessions": return { sessions: [{ id: "s-own", current: true, viaProvider: state.viaProvider, createdAt: NOW, lastSeenAt: NOW }] };
      case "/api/workspace": return { workspace: workspace() };
      case "/api/admin/users": return roster();
      case "/api/admin/mailbox": return { mailbox: state.mailbox };
      case "/api/admin/sending": return { sending: state.sending };
      case "/api/admin/contact": return { contact: state.contact };
      case "/api/admin/upload-limit": return { uploadLimit: limits.upload };
      case "/api/admin/mail-limit": return { mailLimit: limits.mail };
      case "/api/admin/archive-storage": return { archiveStorage: limits.archive };
      case "/api/admin/documents/rotation": return { rotation: state.rotation };
      case "/api/admin/documents/health": return { health: { metadata: state.metadata, ...state.previews } };
      case "/api/admin/recovery-bundle": return { recoveryBundle: state.bundle };
      case "/api/admin/provider-links": return state.providerLinks;
      case "/api/admin/operations": return { operations: {
        documentJobs: state.jobs, documentJobCounts: state.jobCounts, mailProbes: state.probes,
        mailSending: { source: state.sending.source, importSkipped: state.importSkipped, importedFromEnvironment: state.sending.source === "imported" },
      } };
      case "/api/admin/health": return { health: {
        build: { version: "1.3.0", channel: "preview", revision: "fd6a7e6" },
        services: ["document-parser", "virus-scanner", "database", "mailbox-ingestion", "notification-worker"]
          .map((id) => ({ id, state: "ok", checkedAt: at(1), lastSuccessAt: at(1), lastErrorAt: null, signaturesAt: at(300), ...state.unwell[id] })),
        addressLimits: { state: "off", reason: "not_named", banned: 0 },
      } };
      default: {
        const household = /^\/api\/households\/([^/]+)\/members$/.exec(path)?.[1];
        const list = household && (/** @type {any} */ (members))[household];
        return list ? { members: list.map((/** @type {string[]} */ [id, displayName, role]) => ({ id, displayName, avatarUrl: null, role })), candidates: [] } : null;
      }
    }
  }

  /** @param {any} limit @param {any} body */
  function setLimit(limit, body) {
    limit.overrideBytes = body.action === "default" ? null : body.megabytes * MB;
    limit.maxBytes = limit.overrideBytes ?? limit.defaultBytes;
  }

  /** What a write does, once it is let through. @param {string} method @param {string} path @param {any} body */
  function write(method, path, body) {
    const key = `${method} ${path}`;
    const one = state.users.find((user) => user.id === body?.userId);
    if (key === "PUT /api/admin/users" && one) { one.isInstanceAdmin = body.administrator; return roster(); }
    if (key === "PATCH /api/admin/users" && one) { /** @type {any} */ (one).disabledAt = body.disabled ? NOW : null; return roster(); }
    if (key === "POST /api/admin/users") {
      const user = person(`u-new-${state.users.length}`, body.displayName, "x", { email: body.email, setupLinkEndsAt: week() });
      state.users.push(user);
      return { user, sentTo: body.email, expiresAt: week(), sendError: state.sendError };
    }
    const own = /^\/api\/admin\/users\/([^/]+)\/(setup-link|email)$/.exec(path);
    if (own) {
      const user = /** @type {any} */ (state.users.find((each) => each.id === own[1]));
      if (own[2] === "setup-link" && "setupLinkEndsAt" in user) user.setupLinkEndsAt = week();
      if (own[2] === "setup-link") return { sentTo: user.email, expiresAt: week(), sendError: state.sendError };
      user.email = body.email;
      delete user.metadataStatus;
      return { user, noticeError: null };
    }
    const joined = /^\/api\/households\/([^/]+)\/members$/.exec(path);
    if (joined) {
      const user = state.users.find((each) => each.id === body.userId);
      (/** @type {any} */ (members))[joined[1]].push([body.userId, user?.displayName, "member"]);
      return { ok: true };
    }
    if (/\/lifecycle$/.test(path)) { state.recoverable = state.recoverable.filter((each) => !path.includes(each.id)); return { ok: true }; }
    if (key === "POST /api/admin/provider-links/remove") {
      const recipients = state.providerLinks.providers[0].stranded.map(({ userId }) => ({
        userId, mailed: !state.unmailed.includes(userId), reason: state.unmailed.includes(userId) ? "smtp_rejected" : null,
      }));
      state.providerLinks.providers = [];
      const mailed = recipients.filter((each) => each.mailed).length;
      return { removed: 3, members: 3, mailed, mailFailed: recipients.length - mailed, sessionsEnded: 1, recipients };
    }
    if (key === "POST /api/admin/mailbox") {
      if (body.action === "set") state.mailbox = MAILBOX({ ...body, action: undefined, password: undefined, version: 4 });
      if (body.action === "disable" || body.action === "enable") state.mailbox.enabled = body.action === "enable";
      if (body.action === "remove") Object.assign(state.mailbox, { hasPassword: false, enabled: false });
      return { mailbox: state.mailbox, outcome: { set: "verified", rotate: "verified", verify: "verified", probe: state.probe, fetch_now: "checked" }[/** @type {string} */ (body.action)] ?? null, reason: null };
    }
    if (key === "POST /api/admin/sending") { state.sending = SENDING({ via: body.via, senderName: body.senderName, senderAddress: body.senderAddress, sendsAs: `${body.senderName} <${body.senderAddress}>`, version: 3 }); return { sending: state.sending, outcome: "verified" }; }
    if (key === "POST /api/admin/operations/smtp-test") return { result: state.probes.relay?.result ?? "available" };
    if (key === "POST /api/admin/operations/imap-test") return { result: state.probes.mailbox?.result ?? "available" };
    if (/^POST \/api\/admin\/operations\/document-jobs\//.test(key)) {
      state.jobs = state.jobs.map((each) => (path.endsWith(each.id) ? { ...each, status: "pending", updatedAt: NOW } : each));
      return { ok: true };
    }
    if (key === "POST /api/auth/step-up/start" && state.handover) return { location: "https://id.harlow.example/authorize?step-up" };
    if (key === "POST /api/admin/contact") { state.contact = { ...state.contact, address: body.address ?? null, version: 2 }; return { contact: state.contact }; }
    if (key === "POST /api/admin/upload-limit") { setLimit(limits.upload, body); return { uploadLimit: limits.upload }; }
    if (key === "POST /api/admin/mail-limit") { setLimit(limits.mail, body); return { mailLimit: limits.mail }; }
    if (key === "POST /api/admin/archive-storage") {
      const set = { retentionHours: body.retentionHours, keepPerHousehold: body.keepPerHousehold, maxTotalBytes: body.maxTotalGigabytes * GB };
      const none = { retentionHours: null, keepPerHousehold: null, maxTotalBytes: null };
      Object.assign(limits.archive, body.action === "default" ? { ...limits.archive.defaults, overrides: none } : { ...set, overrides: set });
      return { archiveStorage: limits.archive };
    }
    if (key === "POST /api/admin/systems") return { id: "hh-new" };
    if (key === "PUT /api/preferences") { state.dismissedAt = body.recoveryBundleWarningDismissedAt ?? state.dismissedAt; return { ok: true }; }
    return null;
  }

  return {
    state, sent, reads, limits,
    /** The writes of one kind. @param {string} key "PUT /api/admin/users" */
    wrote: (key) => sent.filter((one) => `${one.method} ${one.path}` === key).map((one) => one.body),
    /** Those reads fail from now on. @param {...string} keys */
    fails: (...keys) => { for (const key of keys) failing.add((/** @type {any} */ (READS))[key]); },
    /** Every read answers again. */
    recovers: () => failing.clear(),
    /** What a failed read answers with (500 unless said). @param {number} status */
    failsAs: (status) => { failedAs = status; },
    /** @param {string} key @param {{ status: number, code: string, message: string }} refusal */
    refuse: (key, refusal) => { refusals.set(key, [...(refusals.get(key) ?? []), refusal]); },
    /** The writes of that kind, or only those whose body `match` picks, wait until the returned function is called. @param {string} key @param {(body: any) => boolean} [match] */
    hold(key, match = () => true) {
      /** @type {() => void} */
      let release = () => {};
      held.set(key, { match, until: new Promise((resolve) => { release = () => { held.delete(key); resolve(); }; }) });
      return () => release();
    },
    /**
     * Every read of the administrator's waits until the returned function is called. It answers what is so by then, or
     * with `asAsked` what was so when it was asked. A second hold keeps the reads asked after it, to be let go in any order.
     * @param {{ asAsked?: boolean }} [how]
     */
    holdReads({ asAsked = false } = {}) {
      /** @type {() => void} */
      let release = () => {};
      const hold = { asAsked, until: /** @type {Promise<void>} */ (new Promise((resolve) => { release = () => { if (readsHeld === hold) readsHeld = null; resolve(); }; })) };
      readsHeld = hold;
      return () => release();
    },
    /** The answer to one request, or null for one this Orbit does not know. @param {string} method @param {string} path @param {any} [body] @returns {Promise<{ status: number, json: any } | null>} */
    async answer(method, path, body) {
      if (method === "GET") {
        const now = () => {
          const known = read(path);
          if (known === null) return null;
          const household = /^\/api\/households\/([^/]+)\/members$/.exec(path)?.[1];
          if (household && state.importing.includes(household)) return { status: 409, json: envelope("import_in_progress", "This system is being imported") };
          return failing.has(household ? READS.owners : path)
            ? { status: failedAs, json: envelope(failedAs === 403 ? "forbidden" : "internal_error", "no answer") }
            : { status: 200, json: structuredClone(known) };
        };
        const hold = path.startsWith("/api/admin/") ? readsHeld : null;
        const asked = hold?.asAsked ? now() : null;
        await hold?.until;
        const answered = asked ?? now();
        if (answered) reads.push({ method, path });
        return answered;
      }
      const key = `${method} ${path}`;
      sent.push({ method, path, body });
      const waits = held.get(key);
      if (waits?.match(body)) await waits.until;
      const refusal = refusals.get(key)?.shift()
        /* The route takes no change without the theme (themePreferenceUpdateSchema, src/lib/preferences.ts). */
        ?? (key === "PUT /api/preferences" && !body?.theme ? { status: 400, code: "invalid_request", message: "Choose a theme" } : undefined);
      if (refusal) return { status: refusal.status, json: envelope(refusal.code, refusal.message) };
      const done = write(method, path, body);
      return done === null ? null : { status: 200, json: structuredClone(done) };
    },
  };
}
