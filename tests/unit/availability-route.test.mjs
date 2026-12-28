import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * `GET /api/auth/availability`'s own contract (#788, #860, #869): its own
 * tests live here rather than under web/ because it is a plain ESM module
 * once `orbit/...` is aliased (vitest.config.ts) — web/**'s own suites are
 * Playwright and cannot unit-test a single route handler in isolation. Same
 * pattern as tests/unit/hooks-server-init.test.mjs.
 *
 * `phase` is the one field #869 adds: the boot fact the sign-in door now
 * polls on instead of inferring boot from a content-free `degraded`
 * readiness answer. This file pins that the route reads it straight from
 * `getBootPhase()` and still carries `configured`/`contactAddress`
 * unchanged.
 */
const mocks = vi.hoisted(() => ({
  getAuthConfig: vi.fn(),
  readPublicContactAddress: vi.fn(),
  getBootPhase: vi.fn(),
  hasAnyLocalCredential: vi.fn(),
  secondFactorConfigured: vi.fn(),
  getKeyState: vi.fn(),
  outgoingMailReady: vi.fn(),
}));

vi.mock("orbit/lib/env", () => ({ getAuthConfig: mocks.getAuthConfig }));
vi.mock("orbit/server/instance-contact", () => ({ readPublicContactAddress: mocks.readPublicContactAddress }));
vi.mock("orbit/server/boot", () => ({ getBootPhase: mocks.getBootPhase }));
vi.mock("orbit/server/local-credentials", () => ({ hasAnyLocalCredential: mocks.hasAnyLocalCredential }));
vi.mock("orbit/server/key-state", () => ({ getKeyState: mocks.getKeyState }));
vi.mock("orbit/server/sign-in-approvals", () => ({ secondFactorConfigured: mocks.secondFactorConfigured }));
vi.mock("orbit/server/invitations/send", () => ({ outgoingMailReady: mocks.outgoingMailReady }));

describe("GET /api/auth/availability", () => {
  beforeEach(() => {
    vi.resetModules();
    mocks.getAuthConfig.mockReset();
    mocks.readPublicContactAddress.mockReset();
    mocks.getBootPhase.mockReset();
    mocks.hasAnyLocalCredential.mockReset();
    mocks.hasAnyLocalCredential.mockResolvedValue(false);
    mocks.secondFactorConfigured.mockReset();
    mocks.secondFactorConfigured.mockReturnValue(false);
    mocks.outgoingMailReady.mockReset();
    mocks.outgoingMailReady.mockResolvedValue(false);
    mocks.getAuthConfig.mockReturnValue({ oidc: null });
    mocks.readPublicContactAddress.mockResolvedValue(null);
    mocks.getKeyState.mockReset();
    mocks.getKeyState.mockReturnValue({ verdict: "usable", heldKeyId: "a".repeat(24) });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("carries phase: starting straight from getBootPhase (#869)", async () => {
    mocks.getBootPhase.mockReturnValue("starting");

    const { GET } = await import("../../src/server/http/routes/auth/availability.ts");
    const response = await GET();
    const body = await response.json();

    expect(body.phase).toBe("starting");
  });

  it("carries phase: running once boot has finished (#869)", async () => {
    mocks.getBootPhase.mockReturnValue("running");

    const { GET } = await import("../../src/server/http/routes/auth/availability.ts");
    const response = await GET();
    const body = await response.json();

    expect(body.phase).toBe("running");
  });

  it("still carries configured and contactAddress unchanged alongside phase", async () => {
    mocks.getBootPhase.mockReturnValue("running");
    mocks.getAuthConfig.mockImplementation(() => { throw new Error("auth not configured"); });
    mocks.readPublicContactAddress.mockResolvedValue("ops@example.com");

    const { GET } = await import("../../src/server/http/routes/auth/availability.ts");
    const response = await GET();
    const body = await response.json();

    expect(body).toEqual({
      configured: false,
      claimed: true,
      methods: { local: true, oidc: false, localAccounts: false, secondFactor: false, passwordReset: false },
      phase: "running",
      encryptionKey: "usable",
      contactAddress: "ops@example.com",
    });
  });

  it("reports methods.oidc true only when getAuthConfig returns a non-null oidc block (M7 slice 1)", async () => {
    mocks.getBootPhase.mockReturnValue("running");
    mocks.getAuthConfig.mockReturnValue({ oidc: { issuer: "https://auth.example/" } });

    const { GET } = await import("../../src/server/http/routes/auth/availability.ts");
    const response = await GET();
    const body = await response.json();

    expect(body.methods).toEqual({ local: true, oidc: true, localAccounts: false, secondFactor: false, passwordReset: false });
    expect(body.claimed).toBe(true);
  });

  /*
   * Moved from tests/e2e/signed-out.spec.ts (#1612). What a signed-out stranger
   * is told (ADR-0023 §1): whether there is a provider at all, never which. A new
   * key is a new thing a stranger is told, so the key set is asserted, and a
   * configured provider's issuer, client and endpoints appear nowhere in the body.
   */
  it("names no provider, issuer, client or address of one when a provider is configured (ADR-0023 §1)", async () => {
    mocks.getBootPhase.mockReturnValue("running");
    mocks.getAuthConfig.mockReturnValue({
      oidc: { issuer: "https://idp.example/realm", clientId: "orbit-client-id", clientSecret: "placeholder-secret" },
    });
    mocks.hasAnyLocalCredential.mockResolvedValue(true);
    mocks.secondFactorConfigured.mockReturnValue(true);

    const { GET } = await import("../../src/server/http/routes/auth/availability.ts");
    const body = await (await GET()).json();

    expect(Object.keys(body).sort()).toEqual(["claimed", "configured", "contactAddress", "encryptionKey", "methods", "phase"]);
    expect(Object.keys(body.methods).sort()).toEqual(["local", "localAccounts", "oidc", "passwordReset", "secondFactor"]);
    expect(body.methods.oidc).toBe(true);
    const text = JSON.stringify(body);
    for (const leak of ["idp.example", "orbit-client-id", "placeholder-secret", "://"]) {
      expect(text, `the answer names ${leak}`).not.toContain(leak);
    }
  });

  it("reports methods.localAccounts from hasAnyLocalCredential, and false when that read fails (M7 slice 12)", async () => {
    mocks.getBootPhase.mockReturnValue("running");
    mocks.hasAnyLocalCredential.mockResolvedValue(true);

    const { GET } = await import("../../src/server/http/routes/auth/availability.ts");
    expect((await (await GET()).json()).methods.localAccounts).toBe(true);

    mocks.hasAnyLocalCredential.mockRejectedValue(new Error("database away"));
    expect((await (await GET()).json()).methods.localAccounts).toBe(false);
  });

  /*
   * #1033, ADR-0027 §2. The factor is an instance-wide fact, and the signed-out
   * door and the settings screen read it from this one field, so it cannot say
   * one thing here and another there. A read that throws answers false, the
   * same direction every other field on this route fails in: understate what
   * the instance does rather than promise a factor it cannot apply.
   */
  it("reports methods.secondFactor from secondFactorConfigured, and false when that read throws (#1033)", async () => {
    mocks.getBootPhase.mockReturnValue("running");
    mocks.secondFactorConfigured.mockReturnValue(true);

    const { GET } = await import("../../src/server/http/routes/auth/availability.ts");
    expect((await (await GET()).json()).methods.secondFactor).toBe(true);

    vi.resetModules();
    mocks.secondFactorConfigured.mockImplementation(() => { throw new Error("unreadable"); });
    const again = await import("../../src/server/http/routes/auth/availability.ts");
    expect((await (await again.GET()).json()).methods.secondFactor).toBe(false);
  });


  /*
   * #1405. The door reads this one word to decide whether to open at all: with
   * no usable encryption key it sends the reader to the maintenance screen. The
   * address is the unencrypted public contact one, the single address Orbit can
   * still read in that state, and it is what the screen may show.
   */
  it("reports encryptionKey usable when the process holds a usable key (#1405)", async () => {
    mocks.getBootPhase.mockReturnValue("running");
    mocks.getKeyState.mockReturnValue({ verdict: "usable", heldKeyId: "a".repeat(24) });

    const { GET } = await import("../../src/server/http/routes/auth/availability.ts");
    expect((await (await GET()).json()).encryptionKey).toBe("usable");
  });

  it.each([
    ["an unusable verdict", { verdict: "unusable", reason: "mismatch", heldKeyId: "a".repeat(24), storedKeyId: "b".repeat(24) }],
    ["a verdict not yet taken", { verdict: "unknown" }],
  ])("reports encryptionKey unusable for %s, with the contact address, and nothing about the key (#1405)", async (_label, verdict) => {
    mocks.getBootPhase.mockReturnValue("running");
    mocks.getKeyState.mockReturnValue(verdict);
    mocks.readPublicContactAddress.mockResolvedValue("ops@example.com");

    const { GET } = await import("../../src/server/http/routes/auth/availability.ts");
    const response = await GET();
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(body.encryptionKey).toBe("unusable");
    expect(body.contactAddress).toBe("ops@example.com");
    const text = JSON.stringify(body);
    expect(text).not.toContain("a".repeat(24));
    expect(text).not.toContain("b".repeat(24));
    expect(text).not.toContain("mismatch");
  });
});


/*
 * #2172, ADR-0055 section 7 ("No outgoing mail") and build step 7. The door
 * offers "forgot your password?" only when `methods.passwordReset` is true:
 * mail is configured and local accounts are on. It is its own field, apart
 * from `secondFactor`, because #1675 will let the two differ. It describes the
 * instance, never the caller, and a read that fails answers false, in the
 * direction every other field here fails in.
 *
 * "Local accounts are on" means `methods.localAccounts` is true: some account
 * has a password (ADR-0055 section 7). So passwordReset is mail ready AND
 * localAccounts, and false if either read fails.
 */
describe("GET /api/auth/availability: methods.passwordReset (#2172)", () => {
  beforeEach(() => {
    vi.resetModules();
    mocks.getAuthConfig.mockReset();
    mocks.getAuthConfig.mockReturnValue({ oidc: null });
    mocks.readPublicContactAddress.mockReset();
    mocks.readPublicContactAddress.mockResolvedValue(null);
    mocks.getBootPhase.mockReset();
    mocks.getBootPhase.mockReturnValue("running");
    mocks.hasAnyLocalCredential.mockReset();
    mocks.hasAnyLocalCredential.mockResolvedValue(true);
    mocks.secondFactorConfigured.mockReset();
    mocks.secondFactorConfigured.mockReturnValue(false);
    mocks.outgoingMailReady.mockReset();
    mocks.outgoingMailReady.mockResolvedValue(true);
    mocks.getKeyState.mockReset();
    mocks.getKeyState.mockReturnValue({ verdict: "usable", heldKeyId: "a".repeat(24) });
  });

  async function answer(...asks) {
    const { GET } = await import("../../src/server/http/routes/auth/availability.ts");
    const response = await GET(...asks);
    return { status: response.status, body: await response.json() };
  }

  it("is true when mail is configured and there are local accounts", async () => {
    expect((await answer()).body.methods.passwordReset).toBe(true);
  });

  it("is false when mail is not configured", async () => {
    mocks.outgoingMailReady.mockResolvedValue(false);

    expect((await answer()).body.methods.passwordReset).toBe(false);
  });

  it("is false, and nothing else changes, when the check behind it throws", async () => {
    const working = (await answer()).body;
    mocks.outgoingMailReady.mockRejectedValue(new Error("database away"));

    const failing = await answer();

    expect(failing.status).toBe(200);
    expect(failing.body.methods.passwordReset).toBe(false);
    expect(working.methods.passwordReset).toBe(true);
    expect({ ...failing.body, methods: { ...failing.body.methods, passwordReset: true } }).toEqual(working);
  });

  it("is false when mail is ready but no account has a password", async () => {
    mocks.hasAnyLocalCredential.mockResolvedValue(false);

    const { status, body } = await answer();

    expect(status).toBe(200);
    expect(body.methods).toMatchObject({ localAccounts: false, passwordReset: false });
  });

  it("is false, and nothing else changes, when the localAccounts read throws while mail is ready", async () => {
    const working = (await answer()).body;
    mocks.hasAnyLocalCredential.mockRejectedValue(new Error("database away"));

    const failing = await answer();

    expect(failing.status).toBe(200);
    expect(failing.body.methods).toMatchObject({ localAccounts: false, passwordReset: false });
    expect({ ...failing.body, methods: { ...failing.body.methods, localAccounts: true, passwordReset: true } }).toEqual(working);
  });

  it("is false when the check throws without a promise too", async () => {
    mocks.outgoingMailReady.mockImplementation(() => { throw new Error("unreadable"); });

    const failing = await answer();

    expect(failing.status).toBe(200);
    expect(failing.body.methods.passwordReset).toBe(false);
  });

  it("keeps secondFactor's own meaning: the two fields move apart", async () => {
    mocks.secondFactorConfigured.mockReturnValue(true);
    mocks.outgoingMailReady.mockResolvedValue(false);
    expect((await answer()).body.methods).toMatchObject({ secondFactor: true, passwordReset: false });

    mocks.secondFactorConfigured.mockReturnValue(false);
    mocks.outgoingMailReady.mockResolvedValue(true);
    expect((await answer()).body.methods).toMatchObject({ secondFactor: false, passwordReset: true });

    mocks.secondFactorConfigured.mockReturnValue(true);
    expect((await answer()).body.methods).toMatchObject({ secondFactor: true, passwordReset: true });
  });

  it("does not change when secondFactor's own read throws, and the other way round", async () => {
    mocks.secondFactorConfigured.mockImplementation(() => { throw new Error("unreadable"); });
    expect((await answer()).body.methods).toMatchObject({ secondFactor: false, passwordReset: true });
  });

  it("describes the instance, never the caller: any address, cookie or query gives the same answer", async () => {
    const plain = await answer();
    const asked = await answer({
      request: new Request("https://orbit.example/api/auth/availability?email=someone%40example.org&userId=1", {
        headers: { cookie: "orbit_session=a-session-of-somebody; other=1", "x-forwarded-for": "192.0.2.7" },
      }),
      url: new URL("https://orbit.example/api/auth/availability?email=someone%40example.org"),
      cookies: { get: () => "a-session-of-somebody" },
      locals: { user: { id: "somebody" } },
    });

    expect(asked).toEqual(plain);
    /* Nothing the caller sent reached the check: it is asked with no argument at all. */
    for (const call of mocks.outgoingMailReady.mock.calls) expect(call.filter((argument) => argument !== undefined)).toEqual([]);
  });
});
