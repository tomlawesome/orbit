import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { nextTurn, until } from "../../scripts/test-wait.mjs";
import { ask, context, engineHttp } from "../support/engine-http.mjs";

/*
 * #2173, ADR-0054 build order 6: the sign-in route and the address limits,
 * through the router, so the address is the one the router works out from the
 * peer and `X-Forwarded-For`.
 *
 * Real: the router, the table, the wrapper, the sign-in route, the setup route.
 * Stood in for: password checking (`verifyCredential`), which a test holds
 * open or answers by the password it is given, and what asks the database, the
 * mail or the clock of the session store.
 *
 * The proxy is named the way the setting names it: `ORBIT_TRUSTED_PROXIES` in
 * the process environment, read when the request arrives. Every test uses an
 * address of its own, because the counts live in the server's memory for as
 * long as this file runs.
 */
const COLD_IMPORT_TIMEOUT_MS = 30_000;

const mocks = vi.hoisted(() => {
  const by = {
    session: ["createSession", "deleteSessionToken"],
    password: ["hashNewPassword"],
    credentials: ["verifyCredential", "assertNotRefusedPassword", "consumeSetupToken", "setupTokenOwner", "recordSupersededSignIn"],
    approvals: ["secondFactorConfigured", "startSignInApproval"],
    maintenance: ["assertOutsideMaintenance"],
    boot: ["getBootPhase"],
    db: ["getDb"],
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

/** The named proxy, and a peer that is not on the list. */
const PROXY = "192.0.2.1";
const STRANGER = "198.51.100.77";
const RIGHT = "the right password";
const WRONG = "a wrong password";
const FIVE = 5;

/** What the password check hands out with a right password: the credential's version. */
const VERSION = new Date("2026-12-01T10:00:00.000Z");

let router;
let errors;
let setKeyStateForTests;
const savedList = process.env.ORBIT_TRUSTED_PROXIES;

beforeAll(async () => {
  const { createRouter } = await engineHttp("router");
  router = createRouter((await engineHttp("routes")).routes);
  ({ setKeyStateForTests } = await import("../../src/server/key-state"));
  errors = await import("../../src/lib/auth/errors");
}, COLD_IMPORT_TIMEOUT_MS);

beforeEach(() => {
  setKeyStateForTests(USABLE);
  process.env.ORBIT_TRUSTED_PROXIES = PROXY;
  for (const mock of [mocks.getAuthConfig, ...Object.values(mocks.log), ...Object.values(mocks.groups).flatMap((group) => Object.values(group))]) mock.mockReset();
  mocks.getAuthConfig.mockReturnValue(CONFIG);
  mocks.getDb.mockImplementation(() => { throw new Error("the database was reached"); });
  mocks.getBootPhase.mockReturnValue("running");
  mocks.hashNewPassword.mockResolvedValue("a hash");
  mocks.setupTokenOwner.mockResolvedValue("u1");
  mocks.consumeSetupToken.mockResolvedValue({ userId: "u1" });
  mocks.createSession.mockResolvedValue({ token: "new-session" });
  mocks.secondFactorConfigured.mockResolvedValue(false);
  mocks.verifyCredential.mockImplementation(async (_email, password) => (password === RIGHT ? { outcome: "verified", userId: "u1", credentialVersion: VERSION } : { outcome: "invalid" }));
});

afterEach(() => {
  vi.useRealTimers();
  if (savedList === undefined) delete process.env.ORBIT_TRUSTED_PROXIES;
  else process.env.ORBIT_TRUSTED_PROXIES = savedList;
});

let nextVisitor = 10;
/** A visitor address no other test has used. */
const visitor = () => `203.0.113.${nextVisitor++}`;

/** A sign-in as the named proxy passes it on: the peer is the proxy, the visitor is in the header. */
async function signIn({ from, peer = PROXY, password = WRONG, email = "ned@harlow.example", headers = {} } = {}) {
  const forwarded = from === undefined ? {} : { "x-forwarded-for": from };
  const request = ask("/api/auth/local/login", { method: "POST", json: { email, password }, headers: { origin: APP, ...forwarded, ...headers } });
  const response = await router.handle(request, context({ clientAddress: () => peer }));
  expect(response, "the engine has no route for sign-in").not.toBeNull();
  return response;
}
const reached = () => mocks.verifyCredential.mock.calls.length;

async function expectRefused(response) {
  expect(response.status).toBe(429);
  expect((await response.json()).error.code).toBe("too_many_attempts");
}
async function expectWrong(response) {
  expect(response.status).toBe(401);
  expect((await response.json()).error.code).toBe("credentials_invalid");
}

/** Everything a caller can see of an answer. */
async function shape(response) {
  return { status: response.status, headers: [...response.headers].sort(), body: await response.text() };
}

describe("a refusal by address (ADR-0054 sections 5 and 6)", () => {
  it("after 5 wrong passwords, a 6th with the right password is refused 429 too_many_attempts and never reaches password checking", async () => {
    const from = visitor();
    for (let attempt = 0; attempt < FIVE; attempt += 1) await expectWrong(await signIn({ from }));
    expect(reached()).toBe(FIVE);

    const refused = await signIn({ from, password: RIGHT });
    await expectRefused(refused);
    expect(refused.headers.getSetCookie()).toEqual([]);
    expect(reached()).toBe(FIVE);
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it("the refusal is the gate's own refusal, byte for byte, and says the same for a known and an unknown account", async () => {
    mocks.verifyCredential.mockResolvedValueOnce({ outcome: "throttled" });
    const gateAnswer = await shape(await signIn({ from: visitor() }));
    expect(gateAnswer.status).toBe(429);

    const known = visitor();
    const unknown = visitor();
    for (let attempt = 0; attempt < FIVE; attempt += 1) {
      await signIn({ from: known });
      await signIn({ from: unknown, email: "nobody@harlow.example" });
    }
    const forKnown = await shape(await signIn({ from: known, password: RIGHT }));
    const forUnknown = await shape(await signIn({ from: unknown, email: "nobody@harlow.example", password: RIGHT }));
    expect(forKnown).toEqual(gateAnswer);
    expect(forUnknown).toEqual(gateAnswer);
    expect(forKnown.headers.map(([name]) => name)).not.toContain("retry-after");
  });

  it("a refusal does not look the account up, however many are refused", async () => {
    const from = visitor();
    for (let attempt = 0; attempt < FIVE; attempt += 1) await signIn({ from });
    for (let attempt = 0; attempt < 3; attempt += 1) await expectRefused(await signIn({ from }));
    expect(reached()).toBe(FIVE);
    expect(mocks.getDb).not.toHaveBeenCalled();
  });

  it("sign-ins with no named proxy are judged on the password alone: the 6th, with the right password, goes through", async () => {
    delete process.env.ORBIT_TRUSTED_PROXIES;
    const from = visitor();
    for (let attempt = 0; attempt < FIVE; attempt += 1) await expectWrong(await signIn({ from }));
    const sixth = await signIn({ from, password: RIGHT });
    expect(sixth.status).toBe(200);
    expect(reached()).toBe(FIVE + 1);
  });

  it.each([
    ["no forwarded header", undefined],
    ["an empty forwarded header", ""],
  ])("a named proxy that sends %s is never refused by address", async (_why, from) => {
    for (let attempt = 0; attempt < 10; attempt += 1) await expectWrong(await signIn({ from }));
    const last = await signIn({ from, password: RIGHT });
    expect(last.status).toBe(200);
    expect(reached()).toBe(11);
  });

  it("a forged header from a peer that is not named is counted nowhere: not under the address it claims, and not under the peer", async () => {
    const claimed = visitor();
    for (let attempt = 0; attempt < 10; attempt += 1) await expectWrong(await signIn({ peer: STRANGER, from: claimed }));
    expect(reached()).toBe(10);

    // The same claimed address, now arriving through the named proxy, starts from nothing.
    await expectWrong(await signIn({ from: claimed }));
    expect(reached()).toBe(11);
    // And the stranger's own address has no count either, whatever the header says.
    const other = visitor();
    for (let attempt = 0; attempt < FIVE; attempt += 1) await signIn({ peer: STRANGER, from: other });
    const sixth = await signIn({ peer: STRANGER, from: other, password: RIGHT });
    expect(sixth.status).toBe(200);
  });

  it("two visitors behind the proxy are counted apart: one refused, the other not", async () => {
    const noisy = visitor();
    const quiet = visitor();
    for (let attempt = 0; attempt < FIVE; attempt += 1) await signIn({ from: noisy });
    await expectRefused(await signIn({ from: noisy }));
    await expectWrong(await signIn({ from: quiet }));
  });
});

describe("one address in a burst (ADR-0054 section 5)", () => {
  it("30 at once from one address: exactly 5 reach password checking, 25 are refused at once, and a second address is still let in", async () => {
    const held = [];
    mocks.verifyCredential.mockImplementation(() => new Promise((resolve) => { held.push(resolve); }));
    const from = visitor();

    const settled = [];
    const sent = Array.from({ length: 30 }, () => signIn({ from }).then((response) => { settled.push(response); return response; }));
    const releaseAll = () => { for (const release of held) release({ outcome: "invalid" }); };

    try {
      await until("5 sign-ins to reach password checking", () => reached() >= 5);
      await nextTurn();
      expect(reached()).toBe(5);
      await until("25 sign-ins to be refused while the 5 are held", () => settled.length === 25);
      expect(held).toHaveLength(5);
      for (const response of settled) await expectRefused(response);

      const second = signIn({ from: visitor() });
      await until("the second address to reach password checking", () => reached() === 6);
      held.at(-1)({ outcome: "invalid" });
      await second;
    } finally {
      releaseAll();
      await Promise.all(sent);
    }
  });
});

describe("a place is given back unless the password was wrong (ADR-0054 section 5, step 4)", () => {
  /** Four wrong passwords are on record for `from`: one more is let through, and the one after is refused. */
  async function expectFourOnRecord(from) {
    const before = reached();
    await expectWrong(await signIn({ from }));
    expect(reached()).toBe(before + 1);
    await expectRefused(await signIn({ from, password: RIGHT }));
    expect(reached()).toBe(before + 1);
  }
  async function recordFour(from) {
    for (let attempt = 0; attempt < 4; attempt += 1) await expectWrong(await signIn({ from }));
  }

  it("10 right passwords one after another all succeed from an address that has 4 wrong ones on record, and the count stays 4", async () => {
    const from = visitor();
    await recordFour(from);
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const response = await signIn({ from, password: RIGHT });
      expect(response.status, `right-password sign-in number ${attempt + 1}`).toBe(200);
    }
    await expectFourOnRecord(from);
  });

  it("a sign-in the gate itself refuses leaves the count at 4", async () => {
    const from = visitor();
    await recordFour(from);
    mocks.verifyCredential.mockResolvedValueOnce({ outcome: "throttled" });
    await expectRefused(await signIn({ from }));
    await expectFourOnRecord(from);
  });

  it("a sign-in whose verification throws leaves the count at 4", async () => {
    const from = visitor();
    await recordFour(from);
    mocks.verifyCredential.mockRejectedValueOnce(new Error("the database went away"));
    expect((await signIn({ from })).status).toBe(502);
    await expectFourOnRecord(from);
  });
});

describe("a banned address (ADR-0054 section 4)", () => {
  it("is refused whatever the password and however long the brake has been over, yet a setup or reset link from it still works", async () => {
    // Only the clock is faked: waiting in this file stays on the real timers.
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    const from = visitor();
    for (let failure = 1; failure <= 100; failure += 1) {
      const response = await signIn({ from });
      expect(response.status, `failure number ${failure}`).toBe(401);
      if (failure % FIVE === 0) vi.advanceTimersByTime(5 * 60_000 + 1000);
    }
    const reachedBefore = reached();
    expect(reachedBefore).toBe(100);

    // Well past the 5 minute brake, still inside the 24 hours.
    vi.advanceTimersByTime(10 * 60_000);
    await expectRefused(await signIn({ from, password: RIGHT }));
    expect(reached()).toBe(reachedBefore);

    const link = ask("/api/auth/local/setup", {
      method: "POST",
      json: { token: "a-token", password: RIGHT },
      headers: { origin: APP, "x-forwarded-for": from },
    });
    const used = await router.handle(link, context({ clientAddress: () => PROXY }));
    expect(used.status).toBe(200);
    expect(mocks.consumeSetupToken).toHaveBeenCalledExactlyOnceWith("a-token", "a hash");
  });
});

describe("what the router makes of the setting and the header (ADR-0054 sections 2, 3 and 5)", () => {
  /** As `signIn`, but the forwarded header goes in as one header line per entry of `lines`. */
  async function signInWithLines(lines, { password = WRONG } = {}) {
    const headers = new Headers({ origin: APP });
    for (const line of lines) headers.append("x-forwarded-for", line);
    const request = ask("/api/auth/local/login", { method: "POST", json: { email: "ned@harlow.example", password }, headers });
    const response = await router.handle(request, context({ clientAddress: () => PROXY }));
    expect(response, "the engine has no route for sign-in").not.toBeNull();
    return response;
  }

  it("a setting that cannot be read (a trailing comma) names no proxy: nobody is refused by address, and the 6th with the right password goes through", async () => {
    process.env.ORBIT_TRUSTED_PROXIES = `${PROXY},`;
    const from = "198.51.100.101";
    for (let attempt = 0; attempt < FIVE; attempt += 1) await expectWrong(await signIn({ from }));
    const sixth = await signIn({ from, password: RIGHT });
    expect(sixth.status).toBe(200);
    expect(reached()).toBe(FIVE + 1);
  });

  it("a peer that arrives as the IPv4-mapped IPv6 form of the named proxy is still the proxy: the visitor is counted and refused after 5", async () => {
    const from = "198.51.100.102";
    const peer = `::ffff:${PROXY}`;
    for (let attempt = 0; attempt < FIVE; attempt += 1) await expectWrong(await signIn({ peer, from }));
    await expectRefused(await signIn({ peer, from, password: RIGHT }));
    expect(reached()).toBe(FIVE);
  });

  it("forged entries on the left, a different one each time, change nothing: the visitor is counted under the rightmost unnamed address, and the forged ones start from nothing", async () => {
    const real = "198.51.100.103";
    const forged = ["198.51.100.104", "198.51.100.105", "198.51.100.106", "198.51.100.107", "198.51.100.108", "198.51.100.109"];
    for (let attempt = 0; attempt < FIVE; attempt += 1) await expectWrong(await signIn({ from: `${forged[attempt]}, ${real}` }));
    await expectRefused(await signIn({ from: `${forged[FIVE]}, ${real}`, password: RIGHT }));
    expect(reached()).toBe(FIVE);

    // Each forged address on its own has no count: a fresh visitor under it is let in, wrong password or right.
    const before = reached();
    await expectWrong(await signIn({ from: forged[0] }));
    expect(reached()).toBe(before + 1);
    expect((await signIn({ from: forged[1], password: RIGHT })).status).toBe(200);
  });

  it("a header sent as two repeated X-Forwarded-For lines is read as one list, the rightmost entry being the visitor", async () => {
    const real = "198.51.100.110";
    const forged = "198.51.100.111";
    for (let attempt = 0; attempt < FIVE; attempt += 1) await expectWrong(await signInWithLines([forged, real]));
    await expectRefused(await signInWithLines([forged, real], { password: RIGHT }));
    expect(reached()).toBe(FIVE);
    // The same list on one line is the same visitor.
    await expectRefused(await signIn({ from: `${forged}, ${real}`, password: RIGHT }));
    // And a proxy named in the last line is skipped, reaching back into the line before.
    await expectRefused(await signInWithLines([`${forged}, ${real}`, PROXY], { password: RIGHT }));
    expect(reached()).toBe(FIVE);
  });

  it("IPv6 visitors are counted by /64: two addresses in one /64 share a count, another /64 does not", async () => {
    const one = "2001:db8:0:a1::5";
    const sameSubnet = "2001:db8:0:a1:ffff:eeee:dddd:9";
    const otherSubnet = "2001:db8:0:a2::5";
    for (let attempt = 0; attempt < 3; attempt += 1) await expectWrong(await signIn({ from: one }));
    for (let attempt = 0; attempt < 2; attempt += 1) await expectWrong(await signIn({ from: sameSubnet }));
    await expectRefused(await signIn({ from: one, password: RIGHT }));
    await expectRefused(await signIn({ from: sameSubnet, password: RIGHT }));
    expect(reached()).toBe(FIVE);

    const sixth = await signIn({ from: otherSubnet, password: RIGHT });
    expect(sixth.status).toBe(200);
    expect(reached()).toBe(FIVE + 1);
  });
});

describe("a sign-in whose password was replaced after it was checked", () => {
  /** The error the mint throws; a missing class fails the test that needs it, not the file. */
  function superseded() {
    expect(errors.CredentialSupersededError, "CredentialSupersededError is not exported from the auth errors").toBeTypeOf("function");
    return new errors.CredentialSupersededError();
  }
  const startedAnswer = () => ({ claim: "the-claim", expiresAt: new Date("2030-01-01T00:10:00.000Z"), canResendAt: new Date("2030-01-01T00:01:00.000Z"), limited: false });

  it("with no mail relay, the verified version goes to the session", async () => {
    const response = await signIn({ from: visitor(), password: RIGHT });
    expect(response.status).toBe(200);
    expect(mocks.createSession).toHaveBeenCalledTimes(1);
    expect(mocks.createSession.mock.calls[0][3]).toMatchObject({ credentialVersion: VERSION });
  });

  it("with a mail relay, the verified version goes to the approval", async () => {
    mocks.secondFactorConfigured.mockResolvedValue(true);
    mocks.startSignInApproval.mockResolvedValue(startedAnswer());
    const response = await signIn({ from: visitor(), password: RIGHT });
    expect(response.status).toBe(200);
    expect(mocks.startSignInApproval).toHaveBeenCalledTimes(1);
    expect(mocks.startSignInApproval.mock.calls[0][2]).toMatchObject({ credentialVersion: VERSION });
  });

  describe.each([
    ["the session", () => { mocks.secondFactorConfigured.mockResolvedValue(false); mocks.createSession.mockRejectedValue(superseded()); }],
    ["the approval", () => { mocks.secondFactorConfigured.mockResolvedValue(true); mocks.startSignInApproval.mockRejectedValue(superseded()); }],
  ])("when %s is refused for a password saved meanwhile", (_what, arrange) => {
    it("answers byte for byte as a wrong password does, with no cookie", async () => {
      const wrong = await shape(await signIn({ from: visitor() }));
      arrange();

      const late = await shape(await signIn({ from: visitor(), password: RIGHT }));

      expect(late.status).toBe(401);
      expect(late).toEqual(wrong);
      expect(late.headers.map(([name]) => name)).not.toContain("set-cookie");
    });

    it("counts one failure against the account and one against the address", async () => {
      const from = visitor();
      for (let attempt = 0; attempt < 3; attempt += 1) await expectWrong(await signIn({ from }));
      arrange();

      await expectWrong(await signIn({ from, password: RIGHT }));

      expect(mocks.recordSupersededSignIn).toHaveBeenCalledTimes(1);
      expect(mocks.recordSupersededSignIn).toHaveBeenCalledWith("u1");
      // Four are on record: one more is let through, the one after is refused.
      await expectWrong(await signIn({ from }));
      await expectRefused(await signIn({ from, password: RIGHT }));
    });
  });
});
