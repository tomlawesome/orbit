import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { until } from "../../scripts/test-wait.mjs";
import { ask, context, engineHttp } from "../support/engine-http.mjs";

/*
 * #2173, ADR-0054 section 7, three faults a review found. Same set-up as
 * address-limits-health-2173.test.mjs (copied, not imported: `vi.mock` is
 * hoisted per file and importing a test file would run its tests), with one
 * difference that matters: the logger is NOT mocked here. The old tests mock
 * it, which hid the first fault.
 *
 * 1. The real logger must not silence `ban_started` and `store_full` for each
 *    other (it drops a repeat of the same line within 60 seconds), while two
 *    bans in the same minute still write one line.
 * 2. The health route reads the address state when the administrator's own
 *    request arrives, not after the other services' checks.
 * 3. "100 within an hour" is any 60 minutes, not fixed blocks.
 *
 * Time: only `Date` and `performance` are faked (the logger's clock is
 * `Date.now()` and the store's is `performance.now()`), so waiting stays on
 * real timers. The store is driven through its own module with made-up keys,
 * which is the same object the sign-in route uses.
 */
const COLD_IMPORT_TIMEOUT_MS = 30_000;

const mocks = vi.hoisted(() => {
  const by = {
    session: ["createSession", "deleteSessionToken", "requireSession"],
    password: ["hashNewPassword"],
    credentials: ["verifyCredential", "assertNotRefusedPassword", "consumeSetupToken", "setupTokenOwner"],
    approvals: ["secondFactorConfigured", "startSignInApproval"],
    maintenance: ["assertOutsideMaintenance"],
    boot: ["getBootPhase"],
    db: ["getDb"],
    authorization: ["requireInstanceAdministrator"],
    operations: ["getAdministratorOperations"],
    readiness: ["checkDatabaseReachable"],
    worker: ["getNotificationWorkerHealth"],
    imap: ["getImapIngestionConfig", "getImapIngestionWorkerHealth"],
    documentConfig: ["getDocumentConfig"],
  };
  const groups = Object.fromEntries(Object.entries(by).map(([group, names]) => [group, Object.fromEntries(names.map((name) => [name, vi.fn()]))]));
  return {
    groups,
    ...Object.assign({}, ...Object.values(groups)),
    getAuthConfig: vi.fn(),
  };
});
vi.mock("orbit/lib/auth/session", async (original) => ({ ...(await original()), ...mocks.groups.session }));
vi.mock("orbit/lib/auth/password", async (original) => ({ ...(await original()), ...mocks.groups.password }));
vi.mock("orbit/server/local-credentials", async (original) => ({ ...(await original()), ...mocks.groups.credentials }));
vi.mock("orbit/server/sign-in-approvals", async (original) => ({ ...(await original()), ...mocks.groups.approvals }));
vi.mock("orbit/server/maintenance", async (original) => ({ ...(await original()), ...mocks.groups.maintenance }));
vi.mock("orbit/server/boot", async (original) => ({ ...(await original()), ...mocks.groups.boot }));
vi.mock("orbit/db", async (original) => ({ ...(await original()), ...mocks.groups.db }));
vi.mock("orbit/server/authorization", async (original) => ({ ...(await original()), ...mocks.groups.authorization }));
vi.mock("orbit/server/admin-operations", async (original) => ({ ...(await original()), ...mocks.groups.operations }));
vi.mock("orbit/server/readiness", async (original) => ({ ...(await original()), ...mocks.groups.readiness }));
vi.mock("orbit/server/notification-worker", async (original) => ({ ...(await original()), ...mocks.groups.worker }));
vi.mock("orbit/server/mail-in/imap-ingestion", async (original) => ({ ...(await original()), ...mocks.groups.imap }));
vi.mock("orbit/server/documents/config", async (original) => ({ ...(await original()), ...mocks.groups.documentConfig }));
vi.mock("orbit/lib/env", async (original) => ({ ...(await original()), getAuthConfig: mocks.getAuthConfig }));

const APP = "https://orbit.example";
const CONFIG = {
  appUrl: new URL(APP),
  sessionSecret: "placeholder-placeholder-placeholder-placeholder",
  sessionTtlSeconds: 3600,
  secureCookies: true,
  oidc: {
    issuer: "https://provider.example", clientId: "orbit", clientSecret: "placeholder", callbackUrl: `${APP}/api/auth/callback`, scopes: "openid",
    claims: { email: "email", emailVerified: "email_verified", name: "name", avatar: "picture" },
  },
};
const USABLE = { verdict: "usable", heldKeyId: "a".repeat(24) };

const PROXY = "192.0.2.1";
const STRANGER = "198.51.100.7";
const VISITOR = "203.0.113.9";
const OTHER_VISITOR = "203.0.113.10";
const THIRD_VISITOR = "203.0.113.11";
const WRONG = "a wrong password";
const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;
const ADDRESSES = [PROXY, STRANGER, VISITOR, OTHER_VISITOR, THIRD_VISITOR];

const savedEnvironment = {
  proxies: process.env.ORBIT_TRUSTED_PROXIES,
  level: process.env.ORBIT_LOG_LEVEL,
  format: process.env.ORBIT_LOG_FORMAT,
};
const restoreVariable = (name, value) => {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};

beforeEach(() => {
  process.env.ORBIT_TRUSTED_PROXIES = PROXY;
  /* The real logger, in the form the tests read: one JSON record a line, warnings shown. */
  process.env.ORBIT_LOG_LEVEL = "info";
  process.env.ORBIT_LOG_FORMAT = "json";
  for (const mock of [mocks.getAuthConfig, ...Object.values(mocks.groups).flatMap((group) => Object.values(group))]) mock.mockReset();
  mocks.getAuthConfig.mockReturnValue(CONFIG);
  mocks.getDb.mockImplementation(() => { throw new Error("the database was reached"); });
  mocks.getBootPhase.mockReturnValue("running");
  mocks.hashNewPassword.mockResolvedValue("a hash");
  mocks.createSession.mockResolvedValue({ token: "new-session" });
  mocks.secondFactorConfigured.mockResolvedValue(false);
  mocks.verifyCredential.mockResolvedValue({ outcome: "invalid" });
  mocks.requireSession.mockResolvedValue({ user: { id: "admin-1" } });
  mocks.requireInstanceAdministrator.mockResolvedValue(undefined);
  mocks.getAdministratorOperations.mockResolvedValue({});
  mocks.checkDatabaseReachable.mockResolvedValue(true);
  mocks.getNotificationWorkerHealth.mockReturnValue({ started: true, lastSuccessAt: null, lastErrorAt: null });
  mocks.getImapIngestionConfig.mockResolvedValue({ configured: false, enabled: false });
  mocks.getImapIngestionWorkerHealth.mockReturnValue({ started: false, lastSuccessAt: null, lastErrorAt: null });
  mocks.getDocumentConfig.mockReturnValue({ scanMode: "disabled", tika: { url: "" }, clamAv: { timeoutMs: 1 } });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  restoreVariable("ORBIT_TRUSTED_PROXIES", savedEnvironment.proxies);
  restoreVariable("ORBIT_LOG_LEVEL", savedEnvironment.level);
  restoreVariable("ORBIT_LOG_FORMAT", savedEnvironment.format);
});

/** A fresh copy of the server's modules, so nothing has been seen yet, and the router built from them. */
async function boot() {
  vi.resetModules();
  const { createRouter } = await engineHttp("router");
  const router = createRouter((await engineHttp("routes")).routes);
  const { setKeyStateForTests } = await import("../../src/server/key-state");
  setKeyStateForTests(USABLE);
  return router;
}

async function health(router, { peer, header } = {}) {
  const headers = header === undefined ? {} : { "x-forwarded-for": header };
  const response = await router.handle(ask("/api/admin/health", { headers }), context({ clientAddress: () => peer }));
  expect(response, "the engine has no route for the health answer").not.toBeNull();
  return response;
}

async function signIn(router, { peer = PROXY, header } = {}) {
  const headers = { origin: APP, ...(header === undefined ? {} : { "x-forwarded-for": header }) };
  const request = ask("/api/auth/local/login", { method: "POST", json: { email: "ned@harlow.example", password: WRONG }, headers });
  const response = await router.handle(request, context({ clientAddress: () => peer }));
  expect(response, "the engine has no route for sign-in").not.toBeNull();
  return response;
}

/** A promise the test settles by hand. */
function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

describe("the administrator's own request decides, at the moment it arrives (ADR-0054 section 7)", () => {
  /** How the answer is built: through the five rows, or through the fallback after a late failure. */
  const WAYS = [
    ["the normal branch", () => {}],
    ["the fallback branch (the worker row throws once the held check is released)", () => {
      mocks.getNotificationWorkerHealth.mockImplementation(() => { throw new Error("a row failed outright"); });
    }],
  ];

  /**
   * The administrator's request is made and held at the database check; the
   * other request is made meanwhile; then the check is released.
   */
  async function heldAnswer({ administrator, meanwhile }) {
    const release = deferred();
    mocks.checkDatabaseReachable.mockImplementation(() => release.promise);
    const router = await boot();
    const pending = health(router, administrator);
    await until("the administrator's request reached the held check", () => mocks.checkDatabaseReachable.mock.calls.length > 0);
    expect((await signIn(router, meanwhile)).status).toBe(401);
    release.resolve(true);
    const response = await pending;
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(JSON.stringify(body)).not.toMatch(new RegExp(ADDRESSES.join("|"), "u"));
    return body.health.addressLimits;
  }

  it.each(WAYS)("a headerless administrator request, then a sign-in with a header while a check is held: warn, not_forwarded, in %s", async (_way, prepare) => {
    prepare();
    const limits = await heldAnswer({ administrator: { peer: PROXY }, meanwhile: { peer: PROXY, header: VISITOR } });
    expect(limits).toEqual({ state: "warn", reason: "not_forwarded", banned: 0 });
  }, COLD_IMPORT_TIMEOUT_MS);

  it.each(WAYS)("a good administrator request, then a headerless sign-in while a check is held: ok, null, in %s", async (_way, prepare) => {
    prepare();
    const limits = await heldAnswer({ administrator: { peer: PROXY, header: VISITOR }, meanwhile: { peer: PROXY } });
    expect(limits).toEqual({ state: "ok", reason: null, banned: 0 });
  }, COLD_IMPORT_TIMEOUT_MS);
});

describe("the store drives the real logger (ADR-0054 section 7)", () => {
  let store;
  let warnings;
  let counter;

  /** Fakes the two clocks, takes a fresh copy of the modules, and listens on console.warn. */
  async function open() {
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    vi.resetModules();
    warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    ({ signInAttempts: store } = await engineHttp("sign-in-attempts"));
    counter = 0;
  }
  const advance = (ms) => vi.advanceTimersByTime(ms);

  /** What reached console.warn as an `auth.address_limit` record, in order, as its detail. */
  function lines() {
    const records = warnings.mock.calls.map((call) => String(call[0]));
    for (const text of records) for (const address of [...ADDRESSES, "2001:db8"]) expect(text, "an address is in a log line").not.toContain(address);
    return records
      .map((text) => JSON.parse(text))
      .filter((record) => record.event === "auth.address_limit")
      .map((record) => record.detail);
  }

  /** One failure from a key never seen before; once the store is full it pushes out a live entry. */
  const drop = () => { store.begin(`new-key-${counter++}`)?.failed(); };
  const dropMany = (count) => { for (let done = 0; done < count; done += 1) drop(); };
  /** Fills the store to its 4096 keys, so the next new key drops one. */
  const fill = () => dropMany(4096);

  /** Failures `from`..`to` for each key, the clock moved past the brake after every 5th. */
  function failures(keys, from, to) {
    for (let failure = from; failure <= to; failure += 1) {
      for (const key of keys) store.begin(key)?.failed();
      if (failure % 5 === 0) advance(5 * MINUTE_MS + SECOND_MS);
    }
  }
  const lastFailure = (key) => store.begin(key)?.failed();

  describe("a ban and a full store do not silence each other", () => {
    it("a ban, then seconds later a full store: both lines", async () => {
      await open();
      failures([VISITOR], 1, 99);
      lastFailure(VISITOR);
      expect(store.bannedCount).toBe(1);
      advance(5 * SECOND_MS);
      fill();
      dropMany(110);
      expect(lines()).toEqual(["ban_started", "store_full"]);
    });

    it("a full store, then seconds later a ban: both lines", async () => {
      await open();
      fill();
      failures([VISITOR], 1, 99);
      dropMany(100);
      advance(5 * SECOND_MS);
      lastFailure(VISITOR);
      expect(store.bannedCount).toBe(1);
      expect(lines()).toEqual(["store_full", "ban_started"]);
    });
  });

  describe("what is accepted: bans in the same minute share one line", () => {
    it("two bans within the same minute write one line, and a ban more than a minute later writes another", async () => {
      await open();
      failures([VISITOR, OTHER_VISITOR, THIRD_VISITOR], 1, 99);
      lastFailure(VISITOR);
      advance(10 * SECOND_MS);
      lastFailure(OTHER_VISITOR);
      expect(store.bannedCount).toBe(2);
      expect(lines()).toEqual(["ban_started"]);

      advance(MINUTE_MS + SECOND_MS);
      lastFailure(THIRD_VISITOR);
      expect(store.bannedCount).toBe(3);
      expect(lines()).toEqual(["ban_started", "ban_started"]);
    });
  });

  describe("100 within an hour means any 60 minutes (ADR-0054 section 7)", () => {
    it("1 drop at 0:00, 98 at 0:59 and 1 at 1:00:01 are not 100 within an hour; one more at 1:00:01 is, and writes the line then", async () => {
      await open();
      fill();
      drop();
      advance(59 * MINUTE_MS);
      dropMany(98);
      advance(MINUTE_MS + SECOND_MS);
      drop();
      expect(lines()).toEqual([]);
      drop();
      expect(lines()).toEqual(["store_full"]);
    });

    it("99 drops, a pause of more than an hour, then 1 more: no line", async () => {
      await open();
      fill();
      dropMany(99);
      advance(HOUR_MS + SECOND_MS);
      drop();
      expect(lines()).toEqual([]);
    });

    it("after a line there is no second one for an hour; then one again as soon as 100 lie within an hour", async () => {
      await open();
      fill();
      dropMany(100);
      expect(lines()).toEqual(["store_full"]);

      advance(30 * MINUTE_MS);
      dropMany(200);
      expect(lines(), "a second line inside the hour").toEqual(["store_full"]);

      /* 61 minutes after the line: the 200 drops of half an hour ago lie within the hour behind this one. */
      advance(31 * MINUTE_MS);
      drop();
      expect(lines()).toEqual(["store_full", "store_full"]);
    });
  });
});
