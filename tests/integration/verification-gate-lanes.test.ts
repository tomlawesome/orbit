import { eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db";
import { auditLog, instanceAuthority, localCredentials, users } from "@/db/schema";
import { claimCookieName, sealClaimProof } from "@/lib/auth/bootstrap";
import { decoyHash, hashPassword } from "@/lib/auth/password";
import { VERIFICATION_MAX_CONCURRENT, VERIFICATION_MAX_QUEUED, verificationGate } from "@/lib/auth/verification-gate";
import { getAuthConfig } from "@/lib/env";
import { createLocalUser, verifyCredential, verifyCredentialForUser } from "@/server/local-credentials";
import { createLocalUserAndSendSetupLink } from "@/server/local-credentials/setup-mail";
import type { SmtpNotification } from "@/server/notification-worker";
import { until } from "../../scripts/test-wait.mjs";
import { ORIGIN } from "./support/auth";
import { cleanupIntegrationEnvironment, createIntegrationFixture } from "./support/fixtures";
import { callRoute, loadRoute } from "./support/request-event";

/**
 * Who gets a verification slot when the application gate is saturated: callers
 * that have shown proof (a session, a live setup link, the claim cookie) are
 * served ahead of callers that have not.
 */

const { POST: consumeSetup } = await loadRoute("auth/local/setup");
const { POST: bootstrapLocally } = await loadRoute("auth/bootstrap/local");
const { POST: signIn } = await loadRoute("auth/local/login");

const PASSWORD = "a-correct-local-password";
const NEW_PASSWORD = "a-freshly-chosen-password";
const SATURATING = VERIFICATION_MAX_CONCURRENT + VERIFICATION_MAX_QUEUED;

const createdUsers: string[] = [];
let held: HeldGate | undefined;

interface HeldGate {
  /** Lets the first running task finish, which frees exactly one slot. */
  releaseOne(): void;
  releaseAll(): Promise<void>;
}

/** Fills the application gate: 2 running and 16 waiting, all open-lane, each held on a promise of ours. */
function saturateGate(): HeldGate {
  const releases: Array<() => void> = [];
  const runs = Array.from({ length: SATURATING }, () => {
    const release = new Promise<void>((resolve) => releases.push(resolve));
    return verificationGate.run(async () => release, "open");
  });
  // A waiter displaced by a proven caller is refused; that is not an error here.
  for (const run of runs) run.catch(() => undefined);
  return {
    releaseOne: () => releases[0](),
    async releaseAll() {
      for (const release of releases) release();
      await Promise.allSettled(runs);
    },
  };
}

/** Resolves once a new caller has reached the gate (the call is recorded as it is made). */
async function untilCallerReachesGate(run: { mock: { calls: unknown[] } }): Promise<void> {
  await until("the caller to reach the gate", () => run.mock.calls.length > 0);
}

function post(handler: typeof signIn, path: string, body: unknown, cookie?: string): Promise<Response> {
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

async function errorCode(response: Response): Promise<string> {
  const body = (await response.clone().json()) as { error?: { code?: string } };
  return body.error?.code ?? "";
}

async function seedLocalUser(label: string): Promise<{ id: string; email: string }> {
  const email = `${label}-${crypto.randomUUID().slice(0, 8)}@lane.invalid`;
  const user = await createLocalUser({
    email,
    displayName: `Lane ${label}`,
    passwordHash: await hashPassword(PASSWORD),
  });
  createdUsers.push(user.id);
  return { id: user.id, email };
}

beforeAll(async () => {
  // The decoy hash is made once per process: make it before any gate is saturated or counted.
  await post(signIn, "/api/auth/local/login", { email: "nobody-warm@lane.invalid", password: PASSWORD });
  await decoyHash();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await held?.releaseAll();
  held = undefined;
  if (createdUsers.length > 0) {
    await getDb().delete(users).where(inArray(users.id, createdUsers.splice(0)));
  }
});

afterAll(async () => {
  await cleanupIntegrationEnvironment();
});

describe("verification slots while the gate is saturated", () => {
  it("lets a signed-in confirmation with the right password through once one running task is released", async () => {
    const user = await seedLocalUser("confirm");
    held = saturateGate();
    expect(verificationGate.running).toBe(VERIFICATION_MAX_CONCURRENT);
    expect(verificationGate.waiting).toBe(VERIFICATION_MAX_QUEUED);
    const run = vi.spyOn(verificationGate, "run");

    const confirmation = verifyCredentialForUser(user.id, PASSWORD);
    await untilCallerReachesGate(run);
    held.releaseOne();

    await expect(confirmation).resolves.toEqual({ outcome: "verified", userId: user.id, credentialVersion: expect.any(Date) });
  });

  it("answers throttled to a sign-in check for a known, an unknown and a locked account alike", async () => {
    const known = await seedLocalUser("known");
    const locked = await seedLocalUser("locked");
    await getDb().update(localCredentials)
      .set({ failedAttemptCount: 6, lockedUntil: new Date(Date.now() + 10 * 60_000) })
      .where(eq(localCredentials.userId, locked.id));
    held = saturateGate();

    await expect(verifyCredential(known.email, PASSWORD)).resolves.toEqual({ outcome: "throttled" });
    await expect(verifyCredential("nobody-at-all@lane.invalid", PASSWORD)).resolves.toEqual({ outcome: "throttled" });
    await expect(verifyCredential(locked.email, PASSWORD)).resolves.toEqual({ outcome: "throttled" });
  });
});

describe("setting a password from a setup link", () => {
  function captureMailer() {
    const sent: SmtpNotification[] = [];
    return {
      mailer: { async sendEmail(notification: SmtpNotification) { sent.push(notification); } },
      lastToken(): string {
        const last = sent.at(-1);
        const link = last ? /https?:\/\/\S*\/setup\/(\S+)/u.exec(last.text) : null;
        if (!link) throw new Error("The setup mail carried no link");
        return decodeURIComponent(link[1]);
      },
    };
  }

  it("answers a token nobody was sent with setup_token_invalid and starts no derivation", async () => {
    const run = vi.spyOn(verificationGate, "run");

    const response = await post(consumeSetup, "/api/auth/local/setup", {
      token: "a-token-that-was-never-mailed-to-anyone-0123456789",
      password: NEW_PASSWORD,
    });

    expect(response.status).toBe(400);
    expect(await errorCode(response)).toBe("setup_token_invalid");
    expect(run).toHaveBeenCalledTimes(0);
  });

  it("succeeds with a live token once one running task is released", async () => {
    const fixture = await createIntegrationFixture("lane-setup");
    try {
      const admin = await fixture.session("admin");
      const capture = captureMailer();
      const created = await createLocalUserAndSendSetupLink(
        admin.userId,
        { email: `setup-${fixture.household.id.slice(0, 8)}@lane.invalid`, displayName: "Lane Setup" },
        { mailer: capture.mailer },
      );
      createdUsers.push(created.user.id);
      held = saturateGate();
      const run = vi.spyOn(verificationGate, "run");

      const pending = post(consumeSetup, "/api/auth/local/setup", { token: capture.lastToken(), password: NEW_PASSWORD });
      await untilCallerReachesGate(run);
      held.releaseOne();

      expect((await pending).status).toBe(200);
    } finally {
      await fixture.cleanup();
    }
  });
});

describe("claiming the instance while the gate is saturated", () => {
  it("creates the first administrator as soon as one running task is released, ahead of the waiters", async () => {
    await getDb().delete(instanceAuthority);
    const before = new Set((await getDb().select({ id: users.id }).from(users)).map((row) => row.id));
    const config = getAuthConfig();
    const cookie = `${claimCookieName(config)}=${await sealClaimProof(config)}`;
    held = saturateGate();
    const run = vi.spyOn(verificationGate, "run");

    try {
      const pending = post(bootstrapLocally, "/api/auth/bootstrap/local", {
        email: `first-${crypto.randomUUID().slice(0, 8)}@lane.invalid`,
        displayName: "First",
        password: PASSWORD,
      }, cookie);
      await untilCallerReachesGate(run);
      held.releaseOne();

      expect((await pending).status).toBe(201);
      expect(verificationGate.waiting).toBeGreaterThan(0);
    } finally {
      await held.releaseAll();
      held = undefined;
      const after = await getDb().select({ id: users.id }).from(users);
      createdUsers.push(...after.map((row) => row.id).filter((id) => !before.has(id)));
      await getDb().delete(instanceAuthority);
      // The new administrator's own audit rows hold on to the user row.
      await getDb().delete(auditLog);
    }
  });
});
