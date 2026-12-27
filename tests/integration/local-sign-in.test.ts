import { hash } from "@node-rs/argon2";
import type { Algorithm } from "@node-rs/argon2";
import { eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db";
import { auditLog, instanceAuthority, instanceContact, localCredentials, signInApprovals, users } from "@/db/schema";
import { claimCookieName, sealClaimProof } from "@/lib/auth/bootstrap";
import { sessionCookieName } from "@/lib/auth/cookies";
import { hashPassword, needsRehash } from "@/lib/auth/password";
import { verificationGate, VERIFICATION_MAX_CONCURRENT, VERIFICATION_MAX_QUEUED } from "@/lib/auth/verification-gate";
import { getAuthConfig } from "@/lib/env";
import {
  createLocalUser,
  LOCAL_LOCKOUT_CEILING_MS,
  LOCAL_LOCKOUT_FLOOR_MS,
  LOCAL_SIGN_IN_FREE_ATTEMPTS,
  verifyCredentialForUser,
} from "@/server/local-credentials";
import { openInstanceMetadataReader } from "@/server/metadata/fields";
import { ORIGIN } from "./support/auth";
import { cleanupIntegrationEnvironment } from "./support/fixtures";
import { callRoute, loadRoute } from "./support/request-event";
import { readSetCookie } from "./support/set-cookie";

/* Calls through to the real library, but records every `verify`, so the
   refusal test below can count derivations instead of timing them (#1476). */
vi.mock("@node-rs/argon2", async (importOriginal) => {
  const original = await importOriginal<typeof import("@node-rs/argon2")>();
  return { ...original, verify: vi.fn(original.verify) };
});
const { verify: argon2Verify } = await import("@node-rs/argon2");

const { POST: bootstrapLocally } = await loadRoute("auth/bootstrap/local");
const { POST: signIn } = await loadRoute("auth/local/login");
const { GET: sessionStatus } = await loadRoute("auth/session");

const PASSWORD = "a-correct-local-password";
const WRONG_PASSWORD = "a-wrong-local-password";

/* The suite shares one database, so every journey here hands the next an
   unclaimed instance with no users. */
afterEach(async () => {
  const db = getDb();
  await db.delete(instanceAuthority);
  await db.delete(auditLog);
  const existing = await db.select({ id: users.id }).from(users);
  if (existing.length > 0) await db.delete(users).where(inArray(users.id, existing.map((row) => row.id)));
});

afterAll(async () => {
  await cleanupIntegrationEnvironment();
});

/** The cookie the claim route mints, sealed here rather than re-earned. */
async function claimCookie(): Promise<string> {
  const config = getAuthConfig();
  return `${claimCookieName(config)}=${await sealClaimProof(config)}`;
}

function post(
  handler: typeof bootstrapLocally,
  path: string,
  body: unknown,
  cookie?: string,
): Promise<Response> {
  return callRoute(handler, {
    url: `${ORIGIN}${path}`,
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: ORIGIN,
      "sec-fetch-site": "same-origin",
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
  });
}

function claimLocally(body: unknown, cookie?: string): Promise<Response> {
  return post(bootstrapLocally, "/api/auth/bootstrap/local", body, cookie);
}

function signInWith(body: unknown, cookie?: string): Promise<Response> {
  return post(signIn, "/api/auth/local/login", body, cookie);
}

async function errorCode(response: Response): Promise<string> {
  const body = (await response.clone().json()) as { error?: { code?: string } };
  return body.error?.code ?? "";
}

async function countUsers(): Promise<number> {
  return (await getDb().select({ id: users.id }).from(users)).length;
}

/** Reads the session cookie a response set, and asks the session route about it. */
async function whoAmI(response: Response): Promise<Record<string, unknown>> {
  const config = getAuthConfig();
  const token = readSetCookie(response, sessionCookieName(config))?.value;
  if (!token) throw new Error("Response set no session cookie");
  const status = await callRoute(sessionStatus, {
    url: `${ORIGIN}/api/auth/session`,
    headers: { cookie: `${sessionCookieName(config)}=${token}` },
  });
  return (await status.json()) as Record<string, unknown>;
}

async function seedLocalUser(
  label: string,
  options: { password?: string; disabled?: boolean } = {},
): Promise<{ id: string; email: string }> {
  const email = `${label}@local.invalid`;
  const user = await createLocalUser({
    email,
    displayName: `Local ${label}`,
    ...(options.password === undefined ? {} : { passwordHash: await hashPassword(options.password) }),
  });
  if (options.disabled) {
    await getDb().update(users).set({ disabledAt: new Date() }).where(eq(users.id, user.id));
  }
  return { id: user.id, email };
}

async function credentialRow(userId: string) {
  const [row] = await getDb()
    .select({
      passwordHash: localCredentials.passwordHash,
      failedAttemptCount: localCredentials.failedAttemptCount,
      lockedUntil: localCredentials.lockedUntil,
      lastVerifiedAt: localCredentials.lastVerifiedAt,
      updatedAt: localCredentials.updatedAt,
    })
    .from(localCredentials)
    .where(eq(localCredentials.userId, userId));
  return row;
}

/** Locks a credential by writing its row, rather than by spending failed attempts. */
async function lockCredential(userId: string, failedAttemptCount = 6): Promise<void> {
  await getDb().update(localCredentials)
    .set({ failedAttemptCount, lockedUntil: new Date(Date.now() + 10 * 60_000) })
    .where(eq(localCredentials.userId, userId));
}

async function approvalCount(userId: string): Promise<number> {
  return (await getDb().select({ id: signInApprovals.id }).from(signInApprovals)
    .where(eq(signInApprovals.userId, userId))).length;
}

/** What a caller can see of an answer: everything except the cookies it carries. */
async function visibleAnswer(response: Response) {
  const body = (await response.json()) as { error?: { code?: string; message?: string } };
  return {
    status: response.status,
    code: body.error?.code,
    message: body.error?.message,
    cacheControl: response.headers.get("cache-control"),
    headerNames: [...response.headers.keys()].sort(),
  };
}

describe("claiming the instance with a password (ADR-0022 §2)", () => {
  it("seats the first administrator, stores only a hash, and hands back a session", async () => {
    const response = await claimLocally(
      { email: "First.Administrator@local.invalid", displayName: "First administrator", password: PASSWORD },
      await claimCookie(),
    );
    expect(response.status).toBe(201);
    expect(await response.clone().json()).toEqual({ claimed: true });
    const raw = await response.clone().text();
    expect(raw).not.toContain(PASSWORD);

    const [seated] = await getDb()
      .select({
        id: users.id,
        emailEnc: users.emailEnc,
        emailIndex: users.emailIndex,
        isInstanceAdmin: users.isInstanceAdmin,
      })
      .from(users);
    expect(seated.isInstanceAdmin).toBe(true);
    /* The address is encrypted as it is written now (#969), so the row holds
       no readable copy and the claim's own address has to be decrypted to
       check it. The capitalisation the administrator typed still survives:
       only the index that finds the row is case-folded, never the stored
       value. */
    expect(seated.emailIndex).not.toBeNull();
    const cipher = await openInstanceMetadataReader();
    expect(cipher.text("users.email", seated.id, { encrypted: seated.emailEnc }).value)
      .toBe("First.Administrator@local.invalid");
    expect(await getDb().select({ primaryUserId: instanceAuthority.primaryUserId }).from(instanceAuthority))
      .toEqual([{ primaryUserId: seated.id }]);

    /* The password itself is nowhere: the row carries the PHC string of
       ADR-0021 §2 and nothing else. */
    const credential = await credentialRow(seated.id);
    expect(credential.passwordHash.startsWith("$argon2id$v=19$m=65536,t=3,p=1$")).toBe(true);
    expect(credential.passwordHash).not.toContain(PASSWORD);
    expect(credential.failedAttemptCount).toBe(0);

    // The audit record names the method and nothing else (plan §2.8).
    expect(await getDb().select({ action: auditLog.action, changes: auditLog.changes }).from(auditLog))
      .toEqual([{ action: "instance_claimed", changes: { method: "local" } }]);

    // The claim is spent: its cookie is cleared and the session replaces it.
    expect(readSetCookie(response, claimCookieName(getAuthConfig()))?.maxAge).toBe(0);
    const session = await whoAmI(response);
    expect(session.authenticated).toBe(true);
    expect((session.user as { isInstanceAdmin: boolean }).isInstanceAdmin).toBe(true);
  });

  it("creates nobody without the claim cookie", async () => {
    const response = await claimLocally({
      email: "uninvited@local.invalid",
      displayName: "Uninvited",
      password: PASSWORD,
    });
    expect(response.status).toBe(403);
    expect(await errorCode(response)).toBe("bootstrap_required");
    expect(await countUsers()).toBe(0);
  });

  it("refuses a second claim on state, whatever cookie the caller holds", async () => {
    const cookie = await claimCookie();
    expect((await claimLocally({ email: "one@local.invalid", displayName: "One", password: PASSWORD }, cookie)).status)
      .toBe(201);

    const second = await claimLocally(
      { email: "two@local.invalid", displayName: "Two", password: PASSWORD },
      cookie,
    );
    expect(second.status).toBe(409);
    expect(await errorCode(second)).toBe("bootstrap_claimed");
    expect(await countUsers()).toBe(1);
  });

  it("refuses a password below the floor without creating anything", async () => {
    const response = await claimLocally(
      { email: "short@local.invalid", displayName: "Short", password: "short" },
      await claimCookie(),
    );
    expect(response.status).toBe(400);
    expect(await errorCode(response)).toBe("password_rejected");
    expect(await countUsers()).toBe(0);
    expect(await getDb().select({ primaryUserId: instanceAuthority.primaryUserId }).from(instanceAuthority))
      .toEqual([]);
  });
});

describe("local sign-in (ADR-0023 §4)", () => {
  it("signs a local user in and replaces the browser's previous session", async () => {
    const account = await seedLocalUser("returning", { password: PASSWORD });
    const config = getAuthConfig();

    const first = await signInWith({ email: account.email, password: PASSWORD });
    expect(first.status).toBe(200);
    expect(await first.clone().json()).toEqual({ authenticated: true });
    const firstToken = readSetCookie(first, sessionCookieName(config))!.value;
    expect((await whoAmI(first)).authenticated).toBe(true);

    // The address is matched without regard to case, as the unique index is.
    const second = await signInWith(
      { email: account.email.toUpperCase(), password: PASSWORD },
      `${sessionCookieName(config)}=${firstToken}`,
    );
    expect(second.status).toBe(200);
    expect((await whoAmI(second)).authenticated).toBe(true);

    // The session the browser arrived with is gone, not left running beside it.
    const stale = await callRoute(sessionStatus, {
      url: `${ORIGIN}/api/auth/session`,
      headers: { cookie: `${sessionCookieName(config)}=${firstToken}` },
    });
    expect(stale.status).toBe(401);

    const credential = await credentialRow(account.id);
    expect(credential.lastVerifiedAt).not.toBeNull();
    expect(credential.failedAttemptCount).toBe(0);
  });

  it("answers an unknown address, a wrong password, a disabled account and a passwordless account alike", async () => {
    const known = await seedLocalUser("known", { password: PASSWORD });
    const disabled = await seedLocalUser("disabled", { password: PASSWORD, disabled: true });
    const passwordless = await seedLocalUser("passwordless");

    /* One warm-up first: the process's decoy hash is made on its first use
       (ADR-0021 §5), so the decoy exists before the cases below are counted. */
    await signInWith({ email: "warmup@local.invalid", password: WRONG_PASSWORD });

    const cases = [
      { email: "stranger@local.invalid", password: PASSWORD },
      { email: known.email, password: WRONG_PASSWORD },
      { email: disabled.email, password: PASSWORD },
      { email: passwordless.email, password: PASSWORD },
    ];
    const attempts: { status: number; body: string; verified: string[] }[] = [];
    for (const attempt of cases) {
      vi.mocked(argon2Verify).mockClear();
      const response = await signInWith(attempt);
      attempts.push({
        status: response.status,
        body: await response.text(),
        verified: vi.mocked(argon2Verify).mock.calls.map(([stored]) => String(stored)),
      });
    }

    // One status, one body: nothing here says which of the four it was.
    expect(attempts.map((attempt) => attempt.status)).toEqual([401, 401, 401, 401]);
    expect(new Set(attempts.map((attempt) => attempt.body)).size).toBe(1);
    expect(JSON.parse(attempts[0].body).error.code).toBe("credentials_invalid");

    /* And one cost: each case spends exactly one real Argon2 derivation, so
       none separates into "looked something up" and "did not". Counted, not
       timed — wall-clock on a shared runner measured the host (#1476). The
       known account is checked against its own stored hash; the other three
       against one shared decoy that is neither the disabled account's hash
       nor anyone's. */
    for (const attempt of attempts) expect(attempt.verified).toHaveLength(1);
    const knownHash = (await credentialRow(known.id)).passwordHash;
    const disabledHash = (await credentialRow(disabled.id)).passwordHash;
    expect(attempts[1].verified[0]).toBe(knownHash);
    const decoys = [attempts[0], attempts[2], attempts[3]].map((attempt) => attempt.verified[0]);
    expect(new Set(decoys).size).toBe(1);
    expect(decoys[0]).not.toBe(knownHash);
    expect(decoys[0]).not.toBe(disabledHash);
  });

  it("answers a known, an unknown, a look-alike and a malformed address with one status, one cache-control and one body, saying nothing of the address (#916)", async () => {
    /* Moved up from tests/e2e/signed-out.spec.ts (#1612, ADR-0039): the same
       probe, minus the browser. The four addresses are the deleted test's: a
       real account, one that never existed, one shaped like an account that
       plausibly might, and one that is not an address at all. */
    const known = await seedLocalUser("known-probe", { password: PASSWORD });
    const probes = [known.email, "nobody-has-this-address@example.invalid", "orbit@example.invalid", "not-an-address"];

    const answers: { email: string; status: number; cacheControl: string | null; body: string }[] = [];
    for (const email of probes) {
      const response = await signInWith({ email, password: WRONG_PASSWORD });
      answers.push({
        email,
        status: response.status,
        cacheControl: response.headers.get("cache-control"),
        body: await response.text(),
      });
    }

    const shapes = answers.map(({ status, cacheControl, body }) => JSON.stringify({ status, cacheControl, body }));
    expect(new Set(shapes).size, `distinct answers: ${[...new Set(shapes)].join(" | ")}`).toBe(1);
    expect(answers[0].status).toBe(401);
    expect(answers[0].cacheControl).toBeTruthy();

    const { error } = JSON.parse(answers[0].body) as { error: { code: string; message: string } };
    expect(error.code).toBe("credentials_invalid");
    /* Bounded: no count, no remaining time, and not the address it was handed
       back again (ADR-0023 §1). */
    expect(error.message).not.toMatch(/\d/u);
    for (const { email, body } of answers) expect(body).not.toContain(email);
  });

  it("never carries the public contact address into a disabled account's refusal, even when one is set (#788, #860, #1070)", async () => {
    /* #1070: the owner kept the address on the door's own "couldn't open
       safely" screen but ruled it must never reach a disabled or banned
       account's refusal (owner, 2026-09-19) — a route that already answers
       a disabled account identically to a wrong password (line ~344 above).
       This pins that against a real `instance_contact.public_address`, so a
       later change that wired the address into the refusal path would fail
       here rather than only in a screen nobody re-checked. */
    const disabled = await seedLocalUser("disabled-with-contact", { password: PASSWORD, disabled: true });
    const db = getDb();
    const [contact] = await db.select().from(instanceContact).limit(1);
    const address = "ops@example.invalid";
    await db.update(instanceContact).set({ publicAddress: address }).where(eq(instanceContact.singleton, true));
    try {
      const response = await signInWith({ email: disabled.email, password: PASSWORD });
      expect(response.status).toBe(401);
      const body = await response.text();
      expect(body).not.toContain(address);
      expect(JSON.parse(body).error.code).toBe("credentials_invalid");
      // The card the sign-in route's error code renders is Orbit's own fixed
      // sentence for `credentials_invalid` (door-state.js's cardMessageFor),
      // which takes no address at all — asserted structurally alongside this
      // in tests/unit/door-state.test.mjs.
      expect(body).not.toContain("@");
    } finally {
      await db.update(instanceContact).set({ publicAddress: contact?.publicAddress ?? null })
        .where(eq(instanceContact.singleton, true));
    }
  });

  it("leaves five failures free, locks on the sixth, and keeps the count in the row", async () => {
    const account = await seedLocalUser("guessed", { password: PASSWORD });

    for (let attempt = 1; attempt <= LOCAL_SIGN_IN_FREE_ATTEMPTS; attempt += 1) {
      const response = await signInWith({ email: account.email, password: WRONG_PASSWORD });
      expect(response.status).toBe(401);
      expect(await errorCode(response)).toBe("credentials_invalid");
    }
    // Five failures are free: nothing is locked yet.
    expect((await credentialRow(account.id)).lockedUntil).toBeNull();

    const startedAt = Date.now();
    const sixth = await signInWith({ email: account.email, password: WRONG_PASSWORD });
    expect(sixth.status).toBe(401);

    /* The counter and the lock are columns, not process memory, so a restart
       hands the next process the same six failures rather than five fresh
       attempts. Read back from the database to say so. */
    const locked = await credentialRow(account.id);
    expect(locked.failedAttemptCount).toBe(LOCAL_SIGN_IN_FREE_ATTEMPTS + 1);
    expect(locked.lockedUntil).not.toBeNull();
    // One second, the floor of the schedule — not the ceiling, and not zero.
    expect(locked.lockedUntil!.getTime()).toBeGreaterThan(startedAt);
    expect(locked.lockedUntil!.getTime()).toBeLessThanOrEqual(Date.now() + LOCAL_LOCKOUT_FLOOR_MS);
  });

  it("doubles the penalty to the fifteen-minute ceiling, and refuses the right password while it holds", async () => {
    const account = await seedLocalUser("persistent", { password: PASSWORD });
    /* Twenty failures already served: the doubling would be years by now, so
       this is the assertion that the ceiling holds. Set directly rather than
       spending twenty derivations to reach the same row. */
    await getDb().update(localCredentials)
      .set({ failedAttemptCount: 20, lockedUntil: new Date(Date.now() - 1_000) })
      .where(eq(localCredentials.userId, account.id));

    const startedAt = Date.now();
    const response = await signInWith({ email: account.email, password: WRONG_PASSWORD });
    expect(response.status).toBe(401);

    const row = await credentialRow(account.id);
    expect(row.failedAttemptCount).toBe(21);
    expect(row.lockedUntil!.getTime()).toBeGreaterThanOrEqual(startedAt + LOCAL_LOCKOUT_CEILING_MS);
    expect(row.lockedUntil!.getTime()).toBeLessThanOrEqual(Date.now() + LOCAL_LOCKOUT_CEILING_MS);

    /* A correct password is refused while the lock holds: knowing the password
       is not a way out of the backoff. It is refused exactly as a wrong one
       is, and leaves nothing behind. */
    const before = await credentialRow(account.id);
    const correct = await signInWith({ email: account.email, password: PASSWORD });
    expect(correct.status).toBe(401);
    expect(await errorCode(correct)).toBe("credentials_invalid");
    expect(correct.headers.get("set-cookie")).toBeNull();
    expect(await approvalCount(account.id)).toBe(0);
    expect(await credentialRow(account.id)).toEqual(before);
    expect(before.lastVerifiedAt).toBeNull();
  });

  it("answers a wrong password against a locked account as invalid credentials, writing nothing", async () => {
    const account = await seedLocalUser("locked-wrong", { password: PASSWORD });
    await lockCredential(account.id);
    const before = await credentialRow(account.id);

    const response = await signInWith({ email: account.email, password: WRONG_PASSWORD });
    expect(response.status).toBe(401);
    expect(await errorCode(response)).toBe("credentials_invalid");
    expect(await credentialRow(account.id)).toEqual(before);
  });

  it("answers seven wrong passwords alike for a real account and for an address nobody has", async () => {
    const account = await seedLocalUser("sevenfold", { password: PASSWORD });
    await signInWith({ email: "warmup@local.invalid", password: WRONG_PASSWORD });

    const real = [];
    const unknown = [];
    for (let attempt = 1; attempt <= 7; attempt += 1) {
      real.push(await visibleAnswer(await signInWith({ email: account.email, password: WRONG_PASSWORD })));
    }
    for (let attempt = 1; attempt <= 7; attempt += 1) {
      unknown.push(await visibleAnswer(await signInWith({ email: "nobody-here@local.invalid", password: WRONG_PASSWORD })));
    }
    expect(real.map((answer) => answer.status)).toEqual(Array(7).fill(401));
    expect(real).toEqual(unknown);
  });

  it("spends exactly one derivation on a locked, an unknown and a disabled address", async () => {
    const locked = await seedLocalUser("spend-locked", { password: PASSWORD });
    const disabled = await seedLocalUser("spend-disabled", { password: PASSWORD, disabled: true });
    await lockCredential(locked.id);
    // The process's decoy is made on its first use; make it before counting.
    await signInWith({ email: "warmup@local.invalid", password: WRONG_PASSWORD });

    const gateRuns = vi.spyOn(verificationGate, "run");
    try {
      for (const email of [locked.email, "stranger@local.invalid", disabled.email]) {
        gateRuns.mockClear();
        const response = await signInWith({ email, password: PASSWORD });
        expect(response.status, email).toBe(401);
        expect(gateRuns, email).toHaveBeenCalledTimes(1);
      }
    } finally {
      gateRuns.mockRestore();
    }
  });

  it("confirms a signed-in user's password as too many attempts, with no derivation, while the credential is locked", async () => {
    const account = await seedLocalUser("confirming", { password: PASSWORD });
    await lockCredential(account.id);

    const gateRuns = vi.spyOn(verificationGate, "run");
    try {
      expect(await verifyCredentialForUser(account.id, PASSWORD)).toEqual({ outcome: "throttled" });
      expect(gateRuns).not.toHaveBeenCalled();
    } finally {
      gateRuns.mockRestore();
    }
  });

  describe("with the verification gate saturated", () => {
    const held: { release: () => void; done: Promise<unknown> }[] = [];

    afterEach(async () => {
      for (const task of held) task.release();
      await Promise.allSettled(held.map((task) => task.done));
      held.length = 0;
    });

    it("answers a known, an unknown and a locked address with too many attempts", async () => {
      const known = await seedLocalUser("saturated-known", { password: PASSWORD });
      const locked = await seedLocalUser("saturated-locked", { password: PASSWORD });
      await lockCredential(locked.id);
      await signInWith({ email: "warmup@local.invalid", password: WRONG_PASSWORD });

      for (let index = 0; index < VERIFICATION_MAX_CONCURRENT + VERIFICATION_MAX_QUEUED; index += 1) {
        let release!: () => void;
        const hold = new Promise<void>((resolve) => { release = resolve; });
        held.push({ release, done: verificationGate.run(() => hold).catch(() => undefined) });
      }
      expect(verificationGate.running).toBe(VERIFICATION_MAX_CONCURRENT);
      expect(verificationGate.waiting).toBe(VERIFICATION_MAX_QUEUED);

      for (const email of [known.email, "stranger@local.invalid", locked.email]) {
        const response = await signInWith({ email, password: PASSWORD });
        expect(response.status, email).toBe(429);
        expect(await errorCode(response), email).toBe("too_many_attempts");
      }
    });
  });

  it("clears the counter on success and re-hashes a credential made below policy", async () => {
    const account = await seedLocalUser("upgrading", { password: PASSWORD });
    /* A credential from an older, weaker policy, with three failures behind
       it and an expired lock. Both are cleared by one successful sign-in, and
       the hash is replaced in the same write (ADR-0021 §3). */
    const legacyHash = await hash(PASSWORD, {
      memoryCost: 19_456,
      timeCost: 2,
      parallelism: 1,
      outputLen: 32,
      algorithm: 2 as Algorithm,
    });
    expect(needsRehash(legacyHash)).toBe(true);
    await getDb().update(localCredentials)
      .set({ passwordHash: legacyHash, failedAttemptCount: 3, lockedUntil: new Date(Date.now() - 1_000) })
      .where(eq(localCredentials.userId, account.id));

    const response = await signInWith({ email: account.email, password: PASSWORD });
    expect(response.status).toBe(200);

    const row = await credentialRow(account.id);
    expect(row.failedAttemptCount).toBe(0);
    expect(row.lockedUntil).toBeNull();
    expect(row.lastVerifiedAt).not.toBeNull();
    expect(row.passwordHash).not.toBe(legacyHash);
    expect(needsRehash(row.passwordHash)).toBe(false);

    // The upgraded hash still verifies the same password on the next sign-in.
    expect((await signInWith({ email: account.email, password: PASSWORD })).status).toBe(200);
  });

  it("refuses a cross-site post and a malformed body without touching any credential", async () => {
    const account = await seedLocalUser("protected", { password: PASSWORD });

    const crossSite = await callRoute(signIn, {
      url: `${ORIGIN}/api/auth/local/login`,
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://attacker.invalid" },
      body: JSON.stringify({ email: account.email, password: PASSWORD }),
    });
    expect(crossSite.status).toBe(403);
    expect(await errorCode(crossSite)).toBe("csrf_failed");

    const malformed = await callRoute(signIn, {
      url: `${ORIGIN}/api/auth/local/login`,
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, "sec-fetch-site": "same-origin" },
      body: "not json",
    });
    expect(malformed.status).toBe(401);
    expect(await errorCode(malformed)).toBe("credentials_invalid");

    expect((await credentialRow(account.id)).failedAttemptCount).toBe(0);
  });
});
