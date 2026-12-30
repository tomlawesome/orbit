import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { nextTurn } from "../../scripts/test-wait.mjs";
import { ask, context, engineHttp } from "../support/engine-http.mjs";

/*
 * #2173, ADR-0054 build order 7: what the administrator sees of the address
 * limits, through the real router, from `GET /api/admin/health`, field
 * `addressLimits`; the kind `requestAddress` reports; the log lines the
 * store's two events become; the sweep timer.
 *
 * Real: the router, the table, the wrapper, the health, operations and sign-in
 * routes, the health answer's own code. Stood in for: the session, the
 * maintenance guard, the administrator check, what the health probes ask of
 * the database, the mail and the scanners, password checking and the logger.
 *
 * "Nothing seen yet" is the process's own memory, so a test that depends on it
 * takes a fresh copy of every module (`boot`). The proxy is named the way the
 * setting names it: `ORBIT_TRUSTED_PROXIES` in the process environment.
 *
 * Left out, on purpose: the words of the screen, which is built later.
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
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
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
vi.mock("orbit/lib/logger", async (original) => ({ ...(await original()), log: mocks.log }));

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

/** The named proxy, a peer that is not on the list, and a visitor. */
const PROXY = "192.0.2.1";
const STRANGER = "198.51.100.7";
const VISITOR = "203.0.113.9";
const RIGHT = "the right password";
const WRONG = "a wrong password";
const HOUR_MS = 60 * 60_000;
/** Private addresses (approved list, owner 22a): a peer on a home network, and one named in a header. */
const PRIVATE_PEER = "192.168.0.0";
const PRIVATE_VISITOR = "10.0.0.0";
const ADDRESSES = [PROXY, STRANGER, VISITOR, PRIVATE_PEER, PRIVATE_VISITOR];

const savedList = process.env.ORBIT_TRUSTED_PROXIES;

/** Names the proxy the way the setting does; `undefined` leaves it unset. */
function setting(value) {
  if (value === undefined) delete process.env.ORBIT_TRUSTED_PROXIES;
  else process.env.ORBIT_TRUSTED_PROXIES = value;
}

beforeEach(() => {
  setting(PROXY);
  for (const mock of [mocks.getAuthConfig, ...Object.values(mocks.log), ...Object.values(mocks.groups).flatMap((group) => Object.values(group))]) mock.mockReset();
  mocks.getAuthConfig.mockReturnValue(CONFIG);
  mocks.getDb.mockImplementation(() => { throw new Error("the database was reached"); });
  mocks.getBootPhase.mockReturnValue("running");
  mocks.hashNewPassword.mockResolvedValue("a hash");
  mocks.createSession.mockResolvedValue({ token: "new-session" });
  mocks.secondFactorConfigured.mockResolvedValue(false);
  mocks.verifyCredential.mockImplementation(async (_email, password) => (password === RIGHT ? { outcome: "verified", userId: "u1" } : { outcome: "invalid" }));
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
  setting(savedList);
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

/** The request for the health screen, from `peer`, with `header` as `X-Forwarded-For` when given. */
async function health(router, { peer, header, clientAddress } = {}) {
  const headers = header === undefined ? {} : { "x-forwarded-for": header };
  const response = await router.handle(ask("/api/admin/health", { headers }), context({ clientAddress: clientAddress ?? (() => peer) }));
  expect(response, "the engine has no route for the health answer").not.toBeNull();
  return response;
}

/** A sign-in as a proxy passes it on: the peer is `peer`, the visitor is in `header` when given. */
async function signIn(router, { peer = PROXY, header, password = WRONG } = {}) {
  const headers = { origin: APP, ...(header === undefined ? {} : { "x-forwarded-for": header }) };
  const request = ask("/api/auth/local/login", { method: "POST", json: { email: "ned@harlow.example", password }, headers });
  const response = await router.handle(request, context({ clientAddress: () => peer }));
  expect(response, "the engine has no route for sign-in").not.toBeNull();
  return response;
}

/** `addressLimits` of an answer, after checking its shape: exactly three keys, `banned` a whole number. */
function limitsOf(body) {
  const limits = body.health?.addressLimits ?? body.addressLimits;
  expect(limits, "the health answer has no addressLimits").toBeDefined();
  expect(Object.keys(limits).sort()).toEqual(["banned", "reason", "state"]);
  expect(Number.isInteger(limits.banned) && limits.banned >= 0).toBe(true);
  return limits;
}

/** Asks for the health answer, expects 200, and returns `addressLimits` after the shape check and the no-address check. */
async function limits(router, options) {
  const response = await health(router, options);
  expect(response.status).toBe(200);
  const text = await response.text();
  const found = limitsOf(JSON.parse(text));
  for (const address of ADDRESSES) expect(text, "an address is in the health answer").not.toContain(address);
  return found;
}

const logRecords = () => Object.values(mocks.log).flatMap((fn) => fn.mock.calls.map((call) => call[0]));
const limitLines = (word) => logRecords().filter((record) => record?.event === "auth.address_limit" && new RegExp(`(?<![\\w])${word}(?![\\w])`, "u").test(String(record.detail)));
function expectNoAddressInLogs() {
  const text = JSON.stringify(Object.values(mocks.log).flatMap((fn) => fn.mock.calls));
  for (const address of [...ADDRESSES, "2001:db8"]) expect(text, "an address is in a log line").not.toContain(address);
}

describe("the kind of a request (ADR-0054 section 7, `requestAddress`)", () => {
  let requestAddress;
  beforeEach(async () => {
    ({ requestAddress } = await engineHttp("client-address"));
  });

  it.each([
    ["a named peer with a public visitor in the header", PROXY, VISITOR, "forwarded"],
    ["a named peer with no header", PROXY, null, "unusable"],
    ["a named peer with an empty header", PROXY, "", "unusable"],
    ["a named peer with a header that is not an address", PROXY, "garbage", "unusable"],
    ["a peer that is not named, with a header", STRANGER, VISITOR, "direct"],
    ["a peer that is an empty text", "", VISITOR, "direct"],
    ["no peer at all", null, VISITOR, "direct"],
  ])("with the list, %s", (_why, peer, header, kind) => {
    setting(PROXY);
    expect(requestAddress(peer, header).kind).toBe(kind);
  });

  it.each([
    ["the proxy", PROXY],
    ["a stranger", STRANGER],
  ])("with no list every request is direct, from %s too", (_who, peer) => {
    setting(undefined);
    expect(requestAddress(peer, VISITOR).kind).toBe("direct");
    setting("");
    expect(requestAddress(peer, VISITOR).kind).toBe("direct");
  });
});

describe("what the health answer says of the address limits (ADR-0054 section 7)", () => {
  it.each([["unset", undefined], ["empty", ""]])("with the setting %s: off, not_named, 0", async (_how, value) => {
    setting(value);
    const router = await boot();
    expect(await limits(router, { peer: STRANGER, header: VISITOR })).toEqual({ state: "off", reason: "not_named", banned: 0 });
  }, COLD_IMPORT_TIMEOUT_MS);

  it("with the setting unset, a forwarded header from a private peer still reads off, not_named, 0", async () => {
    setting(undefined);
    const router = await boot();
    expect(await limits(router, { peer: PRIVATE_PEER, header: VISITOR })).toEqual({ state: "off", reason: "not_named", banned: 0 });
  }, COLD_IMPORT_TIMEOUT_MS);

  it("with a value that cannot be read: off, unreadable, 0, and the text of the setting is nowhere in the answer", async () => {
    setting("private");
    const router = await boot();
    const response = await health(router, { peer: PROXY, header: VISITOR });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(limitsOf(JSON.parse(text))).toEqual({ state: "off", reason: "unreadable", banned: 0 });
    expect(text).not.toContain("private");
  }, COLD_IMPORT_TIMEOUT_MS);

  it("wrong address named: after 20 sign-ins from a peer that is not on the list, the health request from it says warn, not_seen", async () => {
    const router = await boot();
    for (let attempt = 0; attempt < 20; attempt += 1) await signIn(router, { peer: STRANGER, header: VISITOR });
    expect(await limits(router, { peer: STRANGER, header: VISITOR })).toEqual({ state: "warn", reason: "not_seen", banned: 0 });
  }, COLD_IMPORT_TIMEOUT_MS);

  it("just started, right address: the first request of the process is the health request through the proxy, and it says ok, null", async () => {
    const router = await boot();
    expect(await limits(router, { peer: PROXY, header: VISITOR })).toEqual({ state: "ok", reason: null, banned: 0 });
  }, COLD_IMPORT_TIMEOUT_MS);

  it("just started, a private address in the header: the request through the proxy says ok, null", async () => {
    const router = await boot();
    expect(await limits(router, { peer: PROXY, header: PRIVATE_VISITOR })).toEqual({ state: "ok", reason: null, banned: 0 });
  }, COLD_IMPORT_TIMEOUT_MS);

  it("the administrator's own request decides: after a headerless request from the proxy, a health request with a header says ok", async () => {
    const router = await boot();
    await signIn(router, { peer: PROXY });
    expect(await limits(router, { peer: PROXY, header: VISITOR })).toEqual({ state: "ok", reason: null, banned: 0 });
  }, COLD_IMPORT_TIMEOUT_MS);

  it("the administrator's own request decides: after a good request, a health request from the proxy with no header says warn, not_forwarded", async () => {
    const router = await boot();
    await signIn(router, { peer: PROXY, header: VISITOR });
    expect(await limits(router, { peer: PROXY })).toEqual({ state: "warn", reason: "not_forwarded", banned: 0 });
  }, COLD_IMPORT_TIMEOUT_MS);

  it("around the proxy: after a headerless sign-in through it, a health request from a peer that is not named says warn, not_forwarded, and asking again says the same", async () => {
    const router = await boot();
    await signIn(router, { peer: PROXY });
    const expected = { state: "warn", reason: "not_forwarded", banned: 0 };
    expect(await limits(router, { peer: STRANGER, header: VISITOR })).toEqual(expected);
    expect(await limits(router, { peer: STRANGER, header: VISITOR })).toEqual(expected);
  }, COLD_IMPORT_TIMEOUT_MS);

  it("around the proxy: after a good sign-in through it, a health request from a peer that is not named says ok, and asking again says the same", async () => {
    const router = await boot();
    await signIn(router, { peer: PROXY, header: VISITOR });
    const expected = { state: "ok", reason: null, banned: 0 };
    expect(await limits(router, { peer: STRANGER, header: VISITOR })).toEqual(expected);
    expect(await limits(router, { peer: STRANGER })).toEqual(expected);
  }, COLD_IMPORT_TIMEOUT_MS);

  it("a route that asks for no address changes nothing: a headerless GET /api/admin/operations from the proxy leaves a later health request from another peer at not_seen", async () => {
    const router = await boot();
    const operations = await router.handle(ask("/api/admin/operations"), context({ clientAddress: () => PROXY }));
    expect(operations?.status).toBe(200);
    expect(await limits(router, { peer: STRANGER, header: VISITOR })).toEqual({ state: "warn", reason: "not_seen", banned: 0 });
  }, COLD_IMPORT_TIMEOUT_MS);

  it("when the shell's address lookup throws, the route still answers 200 and the state is as if the request were direct", async () => {
    const throwing = () => { throw new Error("the shell has no peer"); };
    const router = await boot();
    expect(await limits(router, { clientAddress: throwing, header: VISITOR })).toEqual({ state: "warn", reason: "not_seen", banned: 0 });

    setting(undefined);
    const unset = await boot();
    expect(await limits(unset, { clientAddress: throwing, header: VISITOR })).toEqual({ state: "off", reason: "not_named", banned: 0 });
  }, COLD_IMPORT_TIMEOUT_MS);

  it("when every probe fails, the fallback answer still carries addressLimits, and right", async () => {
    mocks.checkDatabaseReachable.mockImplementation(() => { throw new Error("a probe failed outright"); });
    const router = await boot();
    const response = await health(router, { peer: PROXY, header: VISITOR });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.health.services.map((service) => service.state)).toEqual(["down", "down", "down", "down", "down"]);
    expect(limitsOf(body)).toEqual({ state: "ok", reason: null, banned: 0 });
    expect(JSON.stringify(body)).not.toContain(VISITOR);
  }, COLD_IMPORT_TIMEOUT_MS);
});

describe("banned keys and the log (ADR-0054 sections 4 and 7)", () => {
  /** 100 wrong passwords from `visitor`, the clock moved past the brake after every 5th. */
  async function banVisitor(router, visitor) {
    for (let failure = 1; failure <= 100; failure += 1) {
      const response = await signIn(router, { header: visitor });
      expect(response.status, `failure number ${failure}`).toBe(401);
      if (failure % 5 === 0) vi.advanceTimersByTime(5 * 60_000 + 1000);
    }
  }

  it("`banned` is 1 after one key's 100th failure, in ok and in warn alike, and 0 again when the ban has ended; the ban writes one ban_started line", async () => {
    // Only the clock is faked: waiting in this file stays on the real timers.
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    const router = await boot();
    await banVisitor(router, VISITOR);

    expect(await limits(router, { peer: PROXY, header: VISITOR })).toEqual({ state: "ok", reason: null, banned: 1 });
    expect(await limits(router, { peer: PROXY })).toEqual({ state: "warn", reason: "not_forwarded", banned: 1 });

    vi.advanceTimersByTime(24 * HOUR_MS + 1000);
    expect(await limits(router, { peer: PROXY, header: VISITOR })).toEqual({ state: "ok", reason: null, banned: 0 });

    expect(limitLines("ban_started")).toHaveLength(1);
    expect(limitLines("store_full")).toHaveLength(0);
    expectNoAddressInLogs();
  }, 60_000);

  it("100 evictions from a full store within an hour write one store_full line, more within the hour add none, and none holds an address", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    const router = await boot();
    /* One failure each, from IPv6 documentation /64s: 2001:db8:x:y::1 */
    let next = 0;
    const failOnce = async () => {
      const index = next;
      next += 1;
      const visitor = `2001:db8:${(index >> 12).toString(16)}:${(index & 0xfff).toString(16)}::1`;
      expect((await signIn(router, { header: visitor })).status).toBe(401);
    };
    for (let key = 0; key < 4096; key += 1) await failOnce();
    expect(limitLines("store_full")).toHaveLength(0);

    vi.advanceTimersByTime(HOUR_MS);
    for (let key = 0; key < 100; key += 1) await failOnce();
    expect(limitLines("store_full")).toHaveLength(1);

    /* 100 more within the same hour: still one line. */
    for (let key = 0; key < 100; key += 1) await failOnce();
    expect(limitLines("store_full")).toHaveLength(1);

    /* An hour on, a new burst of 100 may speak again. */
    vi.advanceTimersByTime(HOUR_MS + 1000);
    for (let key = 0; key < 100; key += 1) await failOnce();
    expect(limitLines("store_full")).toHaveLength(2);

    expect(limitLines("ban_started")).toHaveLength(0);
    expectNoAddressInLogs();
  }, 120_000);
});

describe("the server's sweep timer (ADR-0054 section 4)", () => {
  it("is unref'd, so a process with nothing else to do exits", async () => {
    vi.resetModules();
    const made = [];
    // eslint-disable-next-line no-restricted-syntax -- not a wait: sees whether the sweep timer is unref'd
    const realInterval = setInterval;
    vi.stubGlobal("setInterval", (...args) => {
      const timer = realInterval(...args);
      const unref = vi.fn(timer.unref.bind(timer));
      timer.unref = unref;
      made.push({ timer, unref });
      return timer;
    });
    try {
      await engineHttp("sign-in-attempts");
      await nextTurn();
      expect(made.length, "no sweep timer was started").toBeGreaterThan(0);
      for (const { timer, unref } of made) {
        expect(unref).toHaveBeenCalled();
        expect(timer.hasRef()).toBe(false);
      }
    } finally {
      vi.unstubAllGlobals();
      for (const { timer } of made) clearInterval(timer);
    }
  }, COLD_IMPORT_TIMEOUT_MS);
});
