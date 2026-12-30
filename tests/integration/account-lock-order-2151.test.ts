import { createHash, randomBytes } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { until } from "../../scripts/test-wait.mjs";
import { getDb } from "@/db";
import { auditLog, credentialSetupTokens, localCredentials, signInApprovals, users } from "@/db/schema";
import { hashPassword, verifyPassword } from "@/lib/auth/password";
import {
  completePasswordRenewal,
  consumeSetupToken,
  createLocalUser,
  setPassword,
} from "@/server/local-credentials";
import { setUserAddress } from "@/server/local-credentials/address";
import { decideSignInApproval } from "@/server/sign-in-approvals";
import type { SmtpNotification } from "@/server/notification-worker";
import { useCheapPasswordHashing } from "./support/cheap-password-hashing";
import { deferred } from "./support/concurrency";
import { cleanupIntegrationEnvironment, createIntegrationFixture, type IntegrationFixture } from "./support/fixtures";

/**
 * ONE ACCOUNT, THREE WRITERS, ONE ORDER (#2151, note 95713 second bullet and
 * the lock note). Changing an account's address, refusing a sign-in approval
 * and changing a password take the same rows in different orders, so when two
 * of them meet on one account PostgreSQL stops one with 40P01.
 *
 * The orders the code took before the per-account lock came first:
 *
 *   address (setUserAddress)   lifecycle lock, address lock, users row FOR
 *                              UPDATE, links, approvals, audit
 *   refuse (decideSignInApproval)   approval row FOR UPDATE, audit, credential row
 *   password (setPassword, completePasswordRenewal, consumeSetupToken)
 *                              [lifecycle lock for the last], credential row,
 *                              sessions, approvals, audit
 *
 * An audit row carries a foreign key to `users`, so inserting one takes a
 * share lock on the account's row: that is how "approvals, then audit" meets
 * "account row, then approvals". The pairs that really clash are the six
 * below. `consumeSetupToken` against `setUserAddress` cannot: both take the
 * lifecycle lock first, so they never overlap, and neither does a provider
 * sign-in against any of them (it takes the lifecycle and address locks and
 * touches the approvals before the account's row). Those are not tested.
 *
 * Each case forces the overlap without time. A third connection holds the
 * audit table shut; the first writer runs until it holds its rows and waits
 * at its audit insert; the second runs until it is stopped too; then the table
 * is let go. Both must finish, neither with a deadlock, and what
 * they leave must agree with what each was told. The cases wait on
 * `pg_stat_activity` and nothing else.
 */

useCheapPasswordHashing();

const OLD_PASSWORD = "the-old-password-of-this-account";
const NEW_PASSWORD = "a-freshly-chosen-password";
const HOUR_MS = 60 * 60 * 1000;
const DEADLOCK = "40P01";
const AUDIT_INSERT = 'insert into "audit_log"';

let fixture: IntegrationFixture;

beforeEach(async () => {
  fixture = await createIntegrationFixture("account-lock-order-2151");
});

afterEach(async () => {
  await fixture.cleanup();
});

afterAll(async () => {
  await cleanupIntegrationEnvironment();
});

const digest = (secret: string) => createHash("sha256").update(secret, "utf8").digest("hex");
const quietMailer = { async sendEmail(_notification: SmtpNotification) { /* the old-address notice goes nowhere */ } };

/** A local account with a password and one sign-in approval waiting on it. */
async function account() {
  const user = await createLocalUser({ email: `lock-order-${crypto.randomUUID()}@example.invalid`, displayName: "Lock Order" });
  await getDb().insert(localCredentials).values({ userId: user.id, passwordHash: await hashPassword(OLD_PASSWORD) });
  const token = randomBytes(16).toString("base64url");
  const [approval] = await getDb().insert(signInApprovals).values({
    userId: user.id,
    tokenHash: digest(token),
    claimHash: digest(randomBytes(16).toString("base64url")),
    expiresAt: new Date(Date.now() + HOUR_MS),
  }).returning({ id: signInApprovals.id });
  return { id: user.id, approvalId: approval.id, approvalToken: token };
}

async function credentialOf(userId: string) {
  const [row] = await getDb().select().from(localCredentials).where(eq(localCredentials.userId, userId));
  return row;
}

async function approvalOf(id: string) {
  const [row] = await getDb().select().from(signInApprovals).where(eq(signInApprovals.id, id));
  return row;
}

const refusals = async (userId: string) => (await getDb().select({ id: auditLog.id }).from(auditLog)
  .where(and(eq(auditLog.entityId, userId), eq(auditLog.action, "sign_in_refused")))).length;

type Settled = { ok: true; value: unknown } | { ok: false; code: string; message: string };

const settle = (work: Promise<unknown>): Promise<Settled> => work.then(
  (value): Settled => ({ ok: true, value }),
  (error: unknown): Settled => {
    let current: unknown = error;
    for (let depth = 0; depth < 5 && current; depth += 1) {
      const code = (current as { code?: unknown }).code;
      if (code === DEADLOCK) return { ok: false, code: DEADLOCK, message: String((current as Error).message) };
      current = (current as { cause?: unknown }).cause;
    }
    const known = error as { code?: unknown; message?: unknown };
    return { ok: false, code: String(known.code ?? "error"), message: String(known.message) };
  },
);

/** The statement each stopped writer is waiting at. */
async function waiting(): Promise<string[]> {
  const rows = await getDb().execute(sql`
    select query from pg_stat_activity
    where datname = current_database() and wait_event_type = 'Lock' and pid <> pg_backend_pid()
  `);
  return Array.from(rows).map((row) => String((row as { query?: unknown }).query));
}

/**
 * Runs `first` until it holds its rows and waits at the audit insert, then
 * `second` until it is stopped too, by whichever lock it meets first, then lets
 * the audit table go. Where the second stops is the code's choice: at a row the
 * first holds, which is the clash, or before it holds anything.
 */
async function overlap(first: () => Promise<unknown>, second: () => Promise<unknown>): Promise<[Settled, Settled]> {
  const held = deferred<void>();
  const release = deferred<void>();
  const holder = getDb().transaction(async (transaction) => {
    await transaction.execute(sql`lock table audit_log in share row exclusive mode`);
    held.resolve();
    await release.promise;
  });
  try {
    await held.promise;
    const one = settle(first());
    await until("the first writer waits at its audit insert", async () => (await waiting()).some((query) => query.includes(AUDIT_INSERT)), { unless: one });
    const two = settle(second());
    await until("the second writer waits as well", async () => (await waiting()).length >= 2, { unless: two });
    release.resolve();
    await holder;
    return await Promise.all([one, two]);
  } finally {
    release.resolve();
    await holder.catch(() => undefined);
  }
}

function neverDeadlocked(...results: Settled[]) {
  expect(results.map((result) => (result.ok ? "finished" : `${result.code}: ${result.message}`)).filter((line) => line.startsWith(DEADLOCK))).toEqual([]);
}

/** Refusing is all or nothing: told "recorded", the approval is denied and counted; told "not", it is not. */
async function expectRefusalConsistent(result: Settled, id: string, approvalId: string) {
  if (!result.ok) throw new Error(`the refusal failed: ${result.code} ${result.message}`);
  const recorded = (result.value as { recorded: boolean }).recorded;
  expect((await approvalOf(approvalId)).outcome === "denied").toBe(recorded);
  expect(await refusals(id)).toBe(recorded ? 1 : 0);
  return recorded;
}

describe("refusing a sign-in approval while the address is changed (#2151)", () => {
  it("both finish, and the refusal and the password mark go together", async () => {
    const { id, approvalId, approvalToken } = await account();
    const before = await credentialOf(id);

    const [refused, changed] = await overlap(
      () => decideSignInApproval(approvalToken, "denied"),
      () => setUserAddress(fixture.users.admin.id, id, "lock-order-new@example.invalid", { mailer: quietMailer }),
    );

    neverDeadlocked(refused, changed);
    expect(changed.ok, JSON.stringify(changed)).toBe(true);
    const recorded = await expectRefusalConsistent(refused, id, approvalId);
    const after = await credentialOf(id);
    expect(after.failedAttemptCount).toBe(before.failedAttemptCount + (recorded ? 1 : 0));
    expect(after.passwordChangeRequiredAt !== null).toBe(recorded);
    expect((await approvalOf(approvalId)).consumedAt).not.toBeNull();
    const [row] = await getDb().select({ index: users.emailIndex }).from(users).where(eq(users.id, id));
    expect(row.index).not.toBeNull();
  }, 60_000);
});

describe("changing a password while the address is changed (#2151)", () => {
  it("a signed-in change (setPassword): both finish, the new password stands, the approval is retired", async () => {
    const { id, approvalId } = await account();

    const [password, changed] = await overlap(
      async () => setPassword(id, await hashPassword(NEW_PASSWORD), id),
      () => setUserAddress(fixture.users.admin.id, id, "lock-order-pw-new@example.invalid", { mailer: quietMailer }),
    );

    neverDeadlocked(password, changed);
    expect(password.ok, JSON.stringify(password)).toBe(true);
    expect(changed.ok, JSON.stringify(changed)).toBe(true);
    expect((await verifyPassword((await credentialOf(id)).passwordHash, NEW_PASSWORD)).verified).toBe(true);
    expect((await approvalOf(approvalId)).expiresAt.getTime()).toBeLessThanOrEqual(Date.now());
  }, 60_000);

  it("a forced change after a refusal (completePasswordRenewal): both finish, the new password stands", async () => {
    const { id, approvalId } = await account();
    const requiredAt = new Date(Date.now() - 1000);
    await getDb().update(localCredentials).set({ passwordChangeRequiredAt: requiredAt }).where(eq(localCredentials.userId, id));

    const [renewal, changed] = await overlap(
      async () => completePasswordRenewal(id, requiredAt, await hashPassword(NEW_PASSWORD), NEW_PASSWORD),
      () => setUserAddress(fixture.users.admin.id, id, "lock-order-renew-new@example.invalid", { mailer: quietMailer }),
    );

    neverDeadlocked(renewal, changed);
    expect(renewal.ok, JSON.stringify(renewal)).toBe(true);
    expect(changed.ok, JSON.stringify(changed)).toBe(true);
    const credential = await credentialOf(id);
    expect((await verifyPassword(credential.passwordHash, NEW_PASSWORD)).verified).toBe(true);
    expect(credential.passwordChangeRequiredAt).toBeNull();
    expect((await approvalOf(approvalId)).expiresAt.getTime()).toBeLessThanOrEqual(Date.now());
  }, 60_000);
});

describe("refusing a sign-in approval while the password is changed (#2151, note 95713)", () => {
  /** A refused approval may also have been withdrawn by the change: then the refusal is not recorded, and nothing of it is. */
  async function expectEnd(refused: Settled, id: string, approvalId: string) {
    const recorded = await expectRefusalConsistent(refused, id, approvalId);
    const credential = await credentialOf(id);
    /* A password saved after the refusal clears its mark; one saved before leaves no refusal to mark. */
    if (!recorded) expect(credential.failedAttemptCount).toBe(0);
    return credential;
  }

  it("a signed-in change (setPassword): both finish and the new password stands", async () => {
    const { id, approvalId, approvalToken } = await account();

    const [refused, password] = await overlap(
      () => decideSignInApproval(approvalToken, "denied"),
      async () => setPassword(id, await hashPassword(NEW_PASSWORD), id),
    );

    neverDeadlocked(refused, password);
    expect(password.ok, JSON.stringify(password)).toBe(true);
    const credential = await expectEnd(refused, id, approvalId);
    expect((await verifyPassword(credential.passwordHash, NEW_PASSWORD)).verified).toBe(true);
  }, 60_000);

  it("a forced change (completePasswordRenewal): both finish, and the change either stands or is told it lapsed", async () => {
    const { id, approvalId, approvalToken } = await account();
    const requiredAt = new Date(Date.now() - 1000);
    await getDb().update(localCredentials).set({ passwordChangeRequiredAt: requiredAt }).where(eq(localCredentials.userId, id));

    const [refused, renewal] = await overlap(
      () => decideSignInApproval(approvalToken, "denied"),
      async () => completePasswordRenewal(id, requiredAt, await hashPassword(NEW_PASSWORD), NEW_PASSWORD),
    );

    neverDeadlocked(refused, renewal);
    const credential = await expectEnd(refused, id, approvalId);
    const stands = (await verifyPassword(credential.passwordHash, NEW_PASSWORD)).verified;
    if (renewal.ok) expect(stands).toBe(true);
    else expect(renewal).toMatchObject({ code: "password_change_lapsed" });
  }, 60_000);

  it("a link (consumeSetupToken): both finish and the new password stands", async () => {
    const { id, approvalId, approvalToken } = await account();
    const token = randomBytes(32).toString("base64url");
    await getDb().insert(credentialSetupTokens).values({
      userId: id,
      tokenHash: digest(token),
      purpose: "recovery",
      expiresAt: new Date(Date.now() + HOUR_MS),
      createdByUserId: null,
    });

    const [refused, consumed] = await overlap(
      () => decideSignInApproval(approvalToken, "denied"),
      async () => consumeSetupToken(token, await hashPassword(NEW_PASSWORD)),
    );

    neverDeadlocked(refused, consumed);
    expect(consumed.ok, JSON.stringify(consumed)).toBe(true);
    const credential = await expectEnd(refused, id, approvalId);
    expect((await verifyPassword(credential.passwordHash, NEW_PASSWORD)).verified).toBe(true);
  }, 60_000);
});
