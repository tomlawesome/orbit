import { hash as argonHash } from "@node-rs/argon2";
import type { Algorithm } from "@node-rs/argon2";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { until } from "../../scripts/test-wait.mjs";
import { getDb } from "@/db";
import {
  auditLog,
  credentialSetupTokens,
  externalIdentities,
  localCredentials,
  sessions,
  signInApprovals,
  signInApprovalSends,
  users,
} from "@/db/schema";
import * as authErrors from "@/lib/auth/errors";
import { hashPassword, needsRehash, verifyPassword } from "@/lib/auth/password";
import { createSession, deleteSessionToken } from "@/lib/auth/session";
import { getAuthConfig, resetAuthConfigForTests } from "@/lib/env";
import { resetLoggerForTests } from "@/lib/logger";
import * as credentials from "@/server/local-credentials";
import {
  completePasswordRenewal,
  consumeSetupToken,
  createLocalUser,
  issueSetupToken,
  linkIdentity,
  mintSetupToken,
  persistSetupToken,
  setPassword,
  unlinkLocal,
  verifyCredential,
  verifyCredentialForUser,
} from "@/server/local-credentials";
import { createPasswordResetSender } from "@/server/local-credentials/reset-request";
import { collectSignInApproval, decideSignInApproval, startSignInApproval } from "@/server/sign-in-approvals";
import type { SmtpNotification } from "@/server/notification-worker";
import { useCheapPasswordHashing } from "./support/cheap-password-hashing";
import { deferred } from "./support/concurrency";
import { cleanupIntegrationEnvironment } from "./support/fixtures";
import { createMigrationTestDatabase } from "./support/migration-fixture";

/**
 * A SIGN-IN OR PASSWORD CHANGE ALREADY UNDER WAY MUST NOT OUTLIVE A PASSWORD
 * SAVED IN THE MEANTIME.
 *
 * The version of a credential is `local_credentials.password_changed_at`.
 * Whoever proves the password is handed the version read with the hash that
 * was checked, and whoever mints from that proof (a session, a mailed
 * approval, a second password save) passes it back; the mint compares it again
 * under the per-account lock and refuses when it differs.
 *
 * Order is forced without time: by calling the halves in sequence, by the
 * mint callback of an approval, or by holding the audit table shut from a
 * third connection so the save stops at its audit insert while the rest runs
 * up to the lock it must wait for.
 *
 * Names the change adds are reached through a namespace, so a missing one
 * fails only the tests that need it.
 */

useCheapPasswordHashing();

const OLD_PASSWORD = "the-old-password-of-this-account";
const NEW_PASSWORD = "a-freshly-chosen-password";
const OTHER_PASSWORD = "another-freshly-chosen-password";
const FACTS = { userAgent: null, clientAddress: null };
const DEADLOCK = "40P01";
const AUDIT_INSERT = 'insert into "audit_log"';
const UPDATE_CREDENTIAL = 'update "local_credentials"';
/** Stored with microseconds, as a column default is; a JavaScript Date reads it as .123. */
const MICROSECOND_STAMP = "2026-03-04 05:06:07.123456+00";
const SAME_MILLISECOND = new Date("2026-03-04T05:06:07.123Z");

const created: string[] = [];
const holds: Array<{ abandon(): Promise<unknown> }> = [];
const inFlight: Array<Promise<unknown>> = [];

beforeEach(() => {
  resetLoggerForTests();
});

afterEach(async () => {
  /* A case that stopped while holding the audit table must not shut it for the next. */
  await Promise.all(holds.splice(0).map((hold) => hold.abandon()));
  await Promise.all(inFlight.splice(0));
  vi.useRealTimers();
  vi.restoreAllMocks();
  const db = getDb();
  await db.delete(signInApprovals);
  await db.delete(auditLog);
  if (created.length > 0) await db.delete(users).where(inArray(users.id, created));
  created.length = 0;
});

afterAll(async () => {
  await cleanupIntegrationEnvironment();
});

/* ------------------------------------------------------------ accounts */

interface Account { id: string; email: string }

async function account(password = OLD_PASSWORD, passwordHash?: string): Promise<Account> {
  const email = `version-${crypto.randomUUID()}@example.test`;
  const user = await createLocalUser({ email, displayName: "Version Tester", passwordHash: passwordHash ?? await hashPassword(password) });
  created.push(user.id);
  return { id: user.id, email };
}

/** The stored version as JavaScript reads it. */
async function storedVersion(userId: string): Promise<Date> {
  const [row] = await getDb().select({ at: localCredentials.passwordChangedAt }).from(localCredentials).where(eq(localCredentials.userId, userId));
  return row.at;
}

async function credentialOf(userId: string) {
  const [row] = await getDb().select().from(localCredentials).where(eq(localCredentials.userId, userId));
  return row;
}

async function setStamp(userId: string, stamp: string): Promise<void> {
  await getDb().execute(sql`update local_credentials set password_changed_at = ${stamp}::timestamptz where user_id = ${userId}`);
}

/** The stored version in the database's own precision, as text. */
async function stampText(userId: string): Promise<string> {
  const rows = await getDb().execute(sql`select password_changed_at::text as at from local_credentials where user_id = ${userId}`);
  return String((rows[0] as { at: unknown }).at);
}

async function sessionCount(userId: string): Promise<number> {
  return (await getDb().select({ id: sessions.id }).from(sessions).where(eq(sessions.userId, userId))).length;
}

async function approvalsOf(userId: string) {
  return getDb().select().from(signInApprovals).where(eq(signInApprovals.userId, userId));
}

async function sendReservations(userId: string): Promise<number> {
  return (await getDb().select({ id: signInApprovalSends.id }).from(signInApprovalSends).where(eq(signInApprovalSends.userId, userId))).length;
}

type SessionOptions = NonNullable<Parameters<typeof createSession>[3]>;

/** A session minted with the version a proof handed out, the way every route does. */
const mint = (userId: string, credentialVersion?: Date, extra: SessionOptions = {}) =>
  createSession(userId, getAuthConfig(), null, { ...extra, credentialVersion } as SessionOptions);

/** The version a verdict or a save carries; one that carries none fails the case. */
function versionOf(from: unknown): Date {
  const version = (from as { credentialVersion?: unknown }).credentialVersion;
  expect(version, "no credentialVersion was handed out").toBeInstanceOf(Date);
  return version as Date;
}

/** The version the password check handed out. */
async function proven(email: string, password = OLD_PASSWORD): Promise<{ userId: string; version: Date }> {
  const verdict = await verifyCredential(email, password);
  if (verdict.outcome !== "verified") throw new Error(`the password was not verified: ${verdict.outcome}`);
  return { userId: verdict.userId, version: versionOf(verdict) };
}

/* ------------------------------------------------------------- mail */

function capturedMail() {
  const sent: SmtpNotification[] = [];
  return {
    sent,
    mailer: { async sendEmail(notification: SmtpNotification) { sent.push(notification); } },
    approvalToken(): string {
      const message = sent.at(-1);
      const match = message ? /\/approve\/([^\s"'<>]+)/u.exec(message.text) : null;
      if (!match) throw new Error("no approval link was mailed");
      return decodeURIComponent(match[1]);
    },
  };
}

/* --------------------------------------------------- settling and waiting */

type Settled = { ok: true; value: unknown } | { ok: false; error: unknown; deadlock: boolean };

function causedBy(error: unknown, code: string): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current; depth += 1) {
    if ((current as { code?: unknown }).code === code) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

const settle = (work: Promise<unknown>): Promise<Settled> => work.then(
  (value): Settled => ({ ok: true, value }),
  (error: unknown): Settled => ({ ok: false, error, deadlock: causedBy(error, DEADLOCK) }),
);

/** The mint was refused for a credential that moved on, and nothing else refused it. */
function expectSuperseded(result: Settled, what: string): void {
  expect(result.ok, `${what} was let through although the password had been replaced`).toBe(false);
  if (result.ok) return;
  expect(result.deadlock, "the refusal was a deadlock").toBe(false);
  expect(authErrors.CredentialSupersededError, "CredentialSupersededError is not exported from the auth errors").toBeTypeOf("function");
  expect(result.error).toBeInstanceOf(authErrors.CredentialSupersededError);
}

/** Statements stopped at a lock, by their text. */
async function lockedStatements(): Promise<string[]> {
  const rows = await getDb().execute(sql`
    select query from pg_stat_activity
    where datname = current_database() and wait_event_type = 'Lock' and pid <> pg_backend_pid()
  `);
  return Array.from(rows).map((row) => String((row as { query?: unknown }).query));
}

/** Waiters in this database only: another database on the server has its own locks. */
async function advisoryWaiters(): Promise<number> {
  const rows = await getDb().execute(sql`
    select count(*)::int as waiting from pg_locks
    where locktype = 'advisory' and granted = false
      and database = (select oid from pg_database where datname = current_database())
  `);
  return Number((rows[0] as { waiting: number }).waiting);
}

/** A third connection holds the audit table shut, so a writer stops at its audit insert. */
async function holdAuditTable() {
  const held = deferred<void>();
  const release = deferred<void>();
  const holder = getDb().transaction(async (transaction) => {
    await transaction.execute(sql`lock table audit_log in share row exclusive mode`);
    held.resolve();
    await release.promise;
  });
  await held.promise;
  const handle = {
    async release() {
      release.resolve();
      await holder;
    },
    abandon() {
      release.resolve();
      return holder.catch(() => undefined);
    },
  };
  holds.push(handle);
  return handle;
}

/** Starts `save`, and returns once it waits at its audit insert holding the account's lock. */
async function stopAtAudit(save: () => Promise<unknown>): Promise<{ saving: Promise<Settled> }> {
  const saving = settle(save());
  inFlight.push(saving);
  await until("the save waits at its audit insert", async () => (await lockedStatements()).some((query) => query.includes(AUDIT_INSERT)), { unless: saving });
  /* Boxed: an async function would otherwise wait for the save itself, which waits for the release. */
  return { saving };
}

async function waitForAccountLock(work: Promise<Settled>, who: string): Promise<void> {
  inFlight.push(work);
  await until(`${who} waits for the account lock`, async () => {
    if ((await advisoryWaiters()) >= 1) return true;
    /* Two statements stuck on the table: the other party got past the account lock without waiting.
       One that reached the account lock since the count above is where it should be. */
    if ((await lockedStatements()).filter((query) => !query.includes("pg_advisory_xact_lock")).length >= 2) throw new Error(`${who} did not wait for the account lock`);
    return false;
  }, { unless: work });
}

/* =============================================================== cases */

describe("a session minted after the password was replaced", () => {
  it("1. sequence: verified, replaced, then minted with that version is refused, and no session is written", async () => {
    const { id, email } = await account();
    const { version } = await proven(email);
    await setPassword(id, await hashPassword(NEW_PASSWORD), id);

    const minted = await settle(mint(id, version));

    expectSuperseded(minted, "the session");
    expect(await sessionCount(id)).toBe(0);
  }, 60_000);

  it("2. overlapped: the mint waits for the save's account lock, then is refused, with no deadlock", async () => {
    const { id, email } = await account();
    const { version } = await proven(email);
    const newHash = await hashPassword(NEW_PASSWORD);
    const hold = await holdAuditTable();
    try {
      const { saving } = await stopAtAudit(() => setPassword(id, newHash, id));
      const minting = settle(mint(id, version));
      await waitForAccountLock(minting, "the mint");
      await hold.release();

      const [saved, minted] = await Promise.all([saving, minting]);

      expect(saved.ok, JSON.stringify(saved)).toBe(true);
      expect(saved.ok ? false : saved.deadlock).toBe(false);
      expectSuperseded(minted, "the session");
      expect(await sessionCount(id)).toBe(0);
    } finally {
      await hold.abandon();
    }
  }, 60_000);

  it("5. two saves: the version the first handed out no longer opens a session", async () => {
    const { id } = await account();
    const first = await setPassword(id, await hashPassword(NEW_PASSWORD), id);
    const firstVersion = versionOf(first);
    await setPassword(id, await hashPassword(OTHER_PASSWORD), id);

    const minted = await settle(mint(id, firstVersion));

    expectSuperseded(minted, "the session");
    expect(await sessionCount(id)).toBe(0);
  }, 60_000);

  it("a removed password: the credential row is gone, so the mint is refused", async () => {
    const { id, email } = await account();
    const { version } = await proven(email);
    await getDb().delete(localCredentials).where(eq(localCredentials.userId, id));

    expectSuperseded(await settle(mint(id, version)), "the session");
    expect(await sessionCount(id)).toBe(0);
  }, 60_000);
});

describe("an approval started after the password was replaced", () => {
  it("3. is refused, and writes no row, no mail reservation and no mail", async () => {
    const { id, email } = await account();
    const { version } = await proven(email);
    await setPassword(id, await hashPassword(NEW_PASSWORD), id);
    const mail = capturedMail();

    const started = await settle(startSignInApproval(id, FACTS, { credentialVersion: version, mailer: mail.mailer } as never));

    expectSuperseded(started, "the approval");
    expect(await approvalsOf(id)).toEqual([]);
    expect(await sendReservations(id)).toBe(0);
    expect(mail.sent).toEqual([]);
  }, 60_000);
});

describe("an approved sign-in collected after the password was replaced", () => {
  it("4. answers unknown, mints nothing, and leaves the approval spent", async () => {
    const { id, email } = await account();
    const { version } = await proven(email);
    const mail = capturedMail();
    const pending = await startSignInApproval(id, FACTS, { credentialVersion: version, mailer: mail.mailer } as never);
    expect(await decideSignInApproval(mail.approvalToken(), "approved")).toMatchObject({ recorded: true });
    const newHash = await hashPassword(NEW_PASSWORD);

    const collected = await collectSignInApproval(pending.claim, (async (userId: string, recordMint: never, handed?: Date) => {
      /* The save lands after the spend and before the mint. */
      await setPassword(userId, newHash, userId);
      return mint(userId, handed, { alsoInTransaction: recordMint });
    }) as never);

    expect(collected).toEqual({ state: "unknown" });
    expect(await sessionCount(id)).toBe(0);
    const [row] = await approvalsOf(id);
    expect(row.consumedAt).not.toBeNull();
    expect(row.sessionMintedAt).toBeNull();
  }, 60_000);

  it("overlapped: a save under way when the approval is read ends it before the spend, so nothing is minted", async () => {
    const { id, email } = await account();
    const { version } = await proven(email);
    const mail = capturedMail();
    const pending = await startSignInApproval(id, FACTS, { credentialVersion: version, mailer: mail.mailer });
    expect(await decideSignInApproval(mail.approvalToken(), "approved")).toMatchObject({ recorded: true });
    const newHash = await hashPassword(NEW_PASSWORD);
    let calls = 0;
    const hold = await holdAuditTable();
    try {
      const { saving } = await stopAtAudit(() => setPassword(id, newHash, id));
      const collecting = settle(collectSignInApproval(pending.claim, async (userId, recordMint, handed) => {
        calls += 1;
        return mint(userId, handed, { alsoInTransaction: recordMint });
      }));
      await waitForAccountLock(collecting, "the collection");
      await hold.release();

      const [saved, collected] = await Promise.all([saving, collecting]);

      expect(saved.ok, JSON.stringify(saved)).toBe(true);
      expect(collected).toEqual({ ok: true, value: { state: "unknown" } });
      expect(calls).toBe(0);
      expect(await sessionCount(id)).toBe(0);
    } finally {
      await hold.abandon();
    }
  }, 60_000);
});

describe("versions are exact to the millisecond", () => {
  /** A row stamped with microseconds, then saved in the very millisecond a JavaScript Date reads it as. */
  async function savedInTheSameMillisecond() {
    const { id, email } = await account();
    await setStamp(id, MICROSECOND_STAMP);
    const old = await storedVersion(id);
    expect(old.getTime()).toBe(SAME_MILLISECOND.getTime());
    const newHash = await hashPassword(NEW_PASSWORD);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(SAME_MILLISECOND);
    try {
      await setPassword(id, newHash, id);
    } finally {
      vi.useRealTimers();
    }
    return { id, email, old };
  }

  it("6a. a save in the same millisecond still stamps a later value", async () => {
    const { id } = await savedInTheSameMillisecond();

    const rows = await getDb().execute(sql`
      select (password_changed_at > ${MICROSECOND_STAMP}::timestamptz) as newer from local_credentials where user_id = ${id}
    `);

    expect((rows[0] as { newer: boolean }).newer, "the new stamp is not later than the old one").toBe(true);
  }, 60_000);

  it("6b. the old version no longer opens a session", async () => {
    const { id, old } = await savedInTheSameMillisecond();

    expectSuperseded(await settle(mint(id, old)), "the session");
    expect(await sessionCount(id)).toBe(0);
  }, 60_000);

  it("6c. a reset link written from before the save is refused 409 password_changed, and nothing is written", async () => {
    const { id, old } = await savedInTheSameMillisecond();

    await expect(persistSetupToken(id, mintSetupToken("reset"), null, { passwordChangedAt: old }))
      .rejects.toMatchObject({ code: "password_changed", status: 409 });
    expect(await getDb().select({ id: credentialSetupTokens.id }).from(credentialSetupTokens).where(eq(credentialSetupTokens.userId, id))).toEqual([]);
  }, 60_000);

  it("a save is never earlier than the version before it, even with the clock stepped back", async () => {
    const { id } = await account();
    const before = await storedVersion(id);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2001-01-01T00:00:00.000Z"));
    try {
      await setPassword(id, await hashPassword(NEW_PASSWORD), id);
    } finally {
      vi.useRealTimers();
    }

    expect((await storedVersion(id)).getTime()).toBeGreaterThan(before.getTime());
  }, 60_000);
});

describe("a reset link whose password changed while it was being sent", () => {
  it("7. ends not_eligible: no link row, no mail, and the info line", async () => {
    const { id } = await account();
    const mail = capturedMail();
    const sender = createPasswordResetSender({ mailer: mail.mailer });
    const logged: string[] = [];
    const record = (...args: unknown[]) => { logged.push(args.map((arg) => String(arg)).join(" ")); };
    vi.spyOn(console, "log").mockImplementation(record);
    vi.spyOn(console, "warn").mockImplementation(record);
    vi.spyOn(console, "error").mockImplementation(record);
    const newHash = await hashPassword(NEW_PASSWORD);
    const hold = await holdAuditTable();
    try {
      const { saving } = await stopAtAudit(() => setPassword(id, newHash, id));
      const handling = settle(sender.handle(id));
      await waitForAccountLock(handling, "the reset sender");
      await hold.release();

      const [saved, handled] = await Promise.all([saving, handling]);

      expect(saved.ok, JSON.stringify(saved)).toBe(true);
      expect(handled).toEqual({ ok: true, value: "not_eligible" });
      expect(await getDb().select({ id: credentialSetupTokens.id }).from(credentialSetupTokens).where(eq(credentialSetupTokens.userId, id))).toEqual([]);
      expect(mail.sent).toEqual([]);
      const lines = logged.filter((line) => line.includes("auth.reset"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/completed/u);
      expect(lines[0]).toMatch(/not_eligible/u);
      expect(lines[0]).not.toMatch(/degraded/u);
    } finally {
      await hold.abandon();
    }
  }, 60_000);
});

describe("a right password whose check finishes after a save", () => {
  it("8. stays verified with the old version, and leaves the new password and its failure count alone", async () => {
    const { id, email } = await account();
    const before = await storedVersion(id);
    const newHash = await hashPassword(NEW_PASSWORD);
    const later = new Date(before.getTime() + 60_000);
    const held = deferred<void>();
    const write = deferred<void>();
    const holder = getDb().transaction(async (transaction) => {
      await transaction.execute(sql`select 1 from local_credentials where user_id = ${id} for update`);
      held.resolve();
      await write.promise;
      await transaction.execute(sql`
        update local_credentials set password_hash = ${newHash}, password_changed_at = ${later.toISOString()}::timestamptz, failed_attempt_count = 1
        where user_id = ${id}
      `);
    });
    try {
      await held.promise;
      const verifying = settle(verifyCredential(email, OLD_PASSWORD));
      await until("the check waits at its update", async () => (await lockedStatements()).some((query) => query.includes(UPDATE_CREDENTIAL)), { unless: verifying });
      write.resolve();
      await holder;

      const verdict = await verifying;

      expect(verdict.ok, JSON.stringify(verdict)).toBe(true);
      expect(verdict.ok ? verdict.value : undefined).toMatchObject({ outcome: "verified", userId: id });
      const row = await credentialOf(id);
      expect(row.failedAttemptCount, "the late sign-in cleared the new password's failure count").toBe(1);
      expect(row.passwordHash).toBe(newHash);
      expect((await verifyPassword(row.passwordHash, NEW_PASSWORD)).verified).toBe(true);
      expect((verdict.ok ? verdict.value as { credentialVersion?: Date } : {}).credentialVersion).toEqual(before);

      expect(credentials.recordSupersededSignIn, "recordSupersededSignIn is not exported from local-credentials").toBeTypeOf("function");
      await credentials.recordSupersededSignIn(id);
      expect((await credentialOf(id)).failedAttemptCount).toBe(2);
    } finally {
      write.resolve();
      await holder.catch(() => undefined);
    }
  }, 60_000);

  it("recordSupersededSignIn counts one failure and logs the usual rejected line", async () => {
    const { id } = await account();
    const logged: string[] = [];
    vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => { logged.push(args.map((arg) => String(arg)).join(" ")); });
    expect(credentials.recordSupersededSignIn, "recordSupersededSignIn is not exported from local-credentials").toBeTypeOf("function");

    await credentials.recordSupersededSignIn(id);

    expect((await credentialOf(id)).failedAttemptCount).toBe(1);
    expect(logged.filter((line) => line.includes("credentials_rejected"))).toHaveLength(1);
  }, 60_000);
});

describe("honest sign-ins keep working", () => {
  /** A hash made by an older algorithm, so a right password is also re-hashed. */
  async function weakerHash(password: string): Promise<string> {
    const weaker = await argonHash(password, { memoryCost: 8, timeCost: 1, parallelism: 1, outputLen: 32, algorithm: 0 as Algorithm });
    expect(needsRehash(weaker)).toBe(true);
    return weaker;
  }

  it("9. two sign-ins that both re-hash: both verified with the same version, the version unmoved, both mint", async () => {
    const weaker = await weakerHash(OLD_PASSWORD);
    const { id, email } = await account(OLD_PASSWORD, weaker);
    const stampBefore = await stampText(id);
    const held = deferred<void>();
    const release = deferred<void>();
    const holder = getDb().transaction(async (transaction) => {
      await transaction.execute(sql`select 1 from local_credentials where user_id = ${id} for update`);
      held.resolve();
      await release.promise;
    });
    try {
      await held.promise;
      const first = settle(verifyCredential(email, OLD_PASSWORD));
      const second = settle(verifyCredential(email, OLD_PASSWORD));
      await until("both checks wait at their update", async () => (await lockedStatements()).filter((query) => query.includes(UPDATE_CREDENTIAL)).length >= 2, { unless: Promise.race([first, second]) });
      release.resolve();
      await holder;

      const [one, two] = await Promise.all([first, second]);

      expect(one.ok ? one.value : one).toMatchObject({ outcome: "verified", userId: id });
      expect(two.ok ? two.value : two).toMatchObject({ outcome: "verified", userId: id });
      const versions = [one, two].map((verdict) => versionOf(verdict.ok ? verdict.value : verdict));
      expect(versions[0]).toEqual(versions[1]);
      expect(await stampText(id)).toBe(stampBefore);
      const row = await credentialOf(id);
      expect(row.passwordHash).not.toBe(weaker);
      expect((await verifyPassword(row.passwordHash, OLD_PASSWORD)).verified).toBe(true);
      for (const version of versions) await mint(id, version);
      expect(await sessionCount(id)).toBe(2);
    } finally {
      release.resolve();
      await holder.catch(() => undefined);
    }
  }, 60_000);

  it("9. the twins' shared version is the stored one", async () => {
    const { id, email } = await account();
    const verdict = await verifyCredential(email, OLD_PASSWORD);
    expect((verdict as { credentialVersion?: Date }).credentialVersion).toEqual(await storedVersion(id));
    const again = await verifyCredentialForUser(id, OLD_PASSWORD);
    expect((again as { credentialVersion?: Date }).credentialVersion).toEqual(await storedVersion(id));
  }, 60_000);

  describe.each([
    ["a whole-millisecond stamp", undefined],
    ["a microsecond stamp", MICROSECOND_STAMP],
  ])("10. the ordinary path with %s", (_label, stamp) => {
    async function ready() {
      const made = await account();
      if (stamp) await setStamp(made.id, stamp);
      return made;
    }

    it("verify, then mint, gives a session", async () => {
      const { id, email } = await ready();
      const { version } = await proven(email);
      await mint(id, version);
      expect(await sessionCount(id)).toBe(1);
    }, 60_000);

    it("verify, then start an approval, writes the row and mails", async () => {
      const { id, email } = await ready();
      const { version } = await proven(email);
      const mail = capturedMail();

      await startSignInApproval(id, FACTS, { credentialVersion: version, mailer: mail.mailer } as never);

      expect(await approvalsOf(id)).toHaveLength(1);
      expect(mail.sent).toHaveLength(1);
    }, 60_000);

    it("approve, then collect, mints", async () => {
      const { id, email } = await ready();
      const { version } = await proven(email);
      const mail = capturedMail();
      const pending = await startSignInApproval(id, FACTS, { credentialVersion: version, mailer: mail.mailer } as never);
      await decideSignInApproval(mail.approvalToken(), "approved");

      const collected = await collectSignInApproval(pending.claim, (async (userId: string, recordMint: never, handed?: Date) =>
        mint(userId, handed, { alsoInTransaction: recordMint })) as never);

      expect(collected).toMatchObject({ state: "approved", userId: id });
      expect(await sessionCount(id)).toBe(1);
    }, 60_000);
  });

  it("11. an approval pending before a save is ended by it: collect answers unknown and never mints", async () => {
    const { id, email } = await account();
    const { version } = await proven(email);
    const mail = capturedMail();
    const pending = await startSignInApproval(id, FACTS, { credentialVersion: version, mailer: mail.mailer } as never);
    await decideSignInApproval(mail.approvalToken(), "approved");
    await setPassword(id, await hashPassword(NEW_PASSWORD), id);
    let calls = 0;

    const collected = await collectSignInApproval(pending.claim, (async () => { calls += 1; return { token: "x", expiresAt: new Date() }; }) as never);

    expect(collected).toEqual({ state: "unknown" });
    expect(calls).toBe(0);
    expect(await sessionCount(id)).toBe(0);
  }, 60_000);

  it("an approval whose password was removed answers unknown on collection", async () => {
    const { id, email } = await account();
    const { version } = await proven(email);
    const mail = capturedMail();
    const pending = await startSignInApproval(id, FACTS, { credentialVersion: version, mailer: mail.mailer } as never);
    await decideSignInApproval(mail.approvalToken(), "approved");
    await getDb().delete(localCredentials).where(eq(localCredentials.userId, id));

    const collected = await collectSignInApproval(pending.claim, (async (userId: string, recordMint: never, handed?: Date) =>
      mint(userId, handed, { alsoInTransaction: recordMint })) as never);

    expect(collected).toEqual({ state: "unknown" });
    expect(await sessionCount(id)).toBe(0);
  }, 60_000);
});

describe("saves carry the version they stored", () => {
  it("setPassword, completePasswordRenewal and consumeSetupToken hand back the stored version", async () => {
    const { id } = await account();
    const replaced = await setPassword(id, await hashPassword(NEW_PASSWORD), id);
    expect((replaced as { credentialVersion?: Date }).credentialVersion).toEqual(await storedVersion(id));

    const requiredAt = new Date("2026-03-04T05:00:00.000Z");
    await getDb().update(localCredentials).set({ passwordChangeRequiredAt: requiredAt }).where(eq(localCredentials.userId, id));
    const renewed = await completePasswordRenewal(id, requiredAt, await hashPassword(OTHER_PASSWORD), OTHER_PASSWORD);
    expect((renewed as { credentialVersion?: Date }).credentialVersion).toEqual(await storedVersion(id));

    const { token } = await issueSetupToken(id, "recovery");
    const consumed = await consumeSetupToken(token, await hashPassword(NEW_PASSWORD));
    expect((consumed as { credentialVersion?: Date }).credentialVersion).toEqual(await storedVersion(id));
  }, 60_000);

  it("a first password hands back a version too", async () => {
    const { id } = await account();
    await getDb().delete(localCredentials).where(eq(localCredentials.userId, id));

    const first = await setPassword(id, await hashPassword(NEW_PASSWORD), id);

    expect(first.replaced).toBe(false);
    expect((first as { credentialVersion?: Date }).credentialVersion).toEqual(await storedVersion(id));
  }, 60_000);
});

describe("a password change confirmed with the old password", () => {
  /** Everything a refused change must leave as it found it. */
  async function snapshot(userId: string) {
    const row = await credentialOf(userId);
    return {
      hash: row.passwordHash,
      changedAt: await stampText(userId),
      sessions: (await getDb().select({ id: sessions.id }).from(sessions).where(eq(sessions.userId, userId))).map((session) => session.id).sort(),
      links: (await getDb().select({ id: credentialSetupTokens.id, consumedAt: credentialSetupTokens.consumedAt, expiresAt: credentialSetupTokens.expiresAt })
        .from(credentialSetupTokens).where(eq(credentialSetupTokens.userId, userId))).map((link) => `${link.id}:${link.consumedAt?.toISOString() ?? "live"}:${link.expiresAt.toISOString()}`).sort(),
      audit: await auditIds(userId),
    };
  }

  async function auditIds(userId: string) {
    return (await getDb().select({ id: auditLog.id }).from(auditLog).where(eq(auditLog.entityId, userId))).map((entry) => entry.id).sort();
  }

  /** The owner has saved a new password, and has a live session and a live link made after it. */
  async function ownerSaved() {
    const { id, email } = await account();
    const confirmed = await verifyCredentialForUser(id, OLD_PASSWORD);
    expect(confirmed.outcome).toBe("verified");
    const version = versionOf(confirmed);
    await setPassword(id, await hashPassword(NEW_PASSWORD), id);
    await mint(id);
    await issueSetupToken(id, "recovery");
    return { id, email, version };
  }

  it("15. the second save is refused, and the owner's password, version, sessions, links and audit rows stand", async () => {
    const { id, version } = await ownerSaved();
    const before = await snapshot(id);
    const otherHash = await hashPassword(OTHER_PASSWORD);

    const second = await settle((setPassword as (...args: unknown[]) => Promise<unknown>)(id, otherHash, id, { credentialVersion: version }));

    expectSuperseded(second, "the second password save");
    expect(await snapshot(id)).toEqual(before);
    expect((await verifyPassword((await credentialOf(id)).passwordHash, NEW_PASSWORD)).verified).toBe(true);
  }, 60_000);

  it("16. overlapped: the second save waits for the owner's save, then is refused, with no deadlock", async () => {
    const { id } = await account();
    const confirmed = await verifyCredentialForUser(id, OLD_PASSWORD);
    const version = versionOf(confirmed);
    const ownerHash = await hashPassword(NEW_PASSWORD);
    const otherHash = await hashPassword(OTHER_PASSWORD);
    const hold = await holdAuditTable();
    try {
      const { saving: owner } = await stopAtAudit(() => setPassword(id, ownerHash, id));
      const second = settle((setPassword as (...args: unknown[]) => Promise<unknown>)(id, otherHash, id, { credentialVersion: version }));
      await waitForAccountLock(second, "the second save");
      await hold.release();

      const [saved, refused] = await Promise.all([owner, second]);

      expect(saved.ok, JSON.stringify(saved)).toBe(true);
      expectSuperseded(refused, "the second password save");
      expect((await verifyPassword((await credentialOf(id)).passwordHash, NEW_PASSWORD)).verified).toBe(true);
    } finally {
      await hold.abandon();
    }
  }, 60_000);

  it("17. an ordinary change with the current version saves and revokes", async () => {
    const { id } = await account();
    await mint(id);
    const confirmed = await verifyCredentialForUser(id, OLD_PASSWORD);
    const version = versionOf(confirmed);

    const outcome = await (setPassword as (...args: unknown[]) => Promise<{ replaced: boolean; sessionsRevoked: number }>)(
      id, await hashPassword(NEW_PASSWORD), id, { credentialVersion: version },
    );

    expect(outcome).toMatchObject({ replaced: true, sessionsRevoked: 1 });
    expect(await sessionCount(id)).toBe(0);
    expect((await verifyPassword((await credentialOf(id)).passwordHash, NEW_PASSWORD)).verified).toBe(true);
  }, 60_000);

  it("17. a first password without a version saves", async () => {
    const { id } = await account();
    await getDb().delete(localCredentials).where(eq(localCredentials.userId, id));

    const outcome = await setPassword(id, await hashPassword(NEW_PASSWORD), id);

    expect(outcome).toMatchObject({ replaced: false, sessionsRevoked: 0 });
    expect((await verifyPassword((await credentialOf(id)).passwordHash, NEW_PASSWORD)).verified).toBe(true);
  }, 60_000);

  it("a version given for an account whose password is gone is refused, and nothing is written", async () => {
    const { id, version } = await ownerSaved();
    await getDb().delete(localCredentials).where(eq(localCredentials.userId, id));
    const audits = await auditIds(id);

    const refused = await settle((setPassword as (...args: unknown[]) => Promise<unknown>)(id, await hashPassword(OTHER_PASSWORD), id, { credentialVersion: version }));

    expectSuperseded(refused, "the password save");
    expect(await getDb().select({ id: localCredentials.userId }).from(localCredentials).where(eq(localCredentials.userId, id))).toEqual([]);
    expect(await auditIds(id)).toEqual(audits);
  }, 60_000);
});

/* ------------------------------------------- the review of the build (E) */

describe("an approval ended by the first password after the old one was removed", () => {
  const challenge = (userId: string) => ({ userId, intent: "unlink_method" as const, method: "password" as const });
  let previousOidcKey: string | undefined;

  beforeEach(() => {
    previousOidcKey = process.env.ORBIT_AUTH_OIDC;
    process.env.ORBIT_AUTH_OIDC = "true";
    resetAuthConfigForTests();
  });

  afterEach(() => {
    if (previousOidcKey === undefined) delete process.env.ORBIT_AUTH_OIDC;
    else process.env.ORBIT_AUTH_OIDC = previousOidcKey;
    resetAuthConfigForTests();
  });

  /** A password account that also signs in by the configured provider, with an approval asked for the old password. */
  async function approvalOpened(decided: boolean) {
    const { id, email } = await account();
    await getDb().insert(externalIdentities).values({ userId: id, issuer: getAuthConfig().oidc!.issuer, subject: `subject-${id}` });
    const { version } = await proven(email);
    const mail = capturedMail();
    const pending = await startSignInApproval(id, FACTS, { credentialVersion: version, mailer: mail.mailer });
    if (decided) expect(await decideSignInApproval(mail.approvalToken(), "approved")).toMatchObject({ recorded: true });
    return { id, mail, pending };
  }

  async function expectNothingMinted(id: string, claim: string) {
    let calls = 0;
    const collected = await collectSignInApproval(claim, (async () => { calls += 1; return { token: "x", expiresAt: new Date() }; }) as never);
    expect(collected).toEqual({ state: "unknown" });
    expect(calls).toBe(0);
    expect(await sessionCount(id)).toBe(0);
  }

  describe.each([["still waiting", false], ["already approved", true]])("an approval %s", (_state, decided) => {
    it("19. removing the password and saving a first one ends it: collect answers unknown and never mints", async () => {
      const { id, mail, pending } = await approvalOpened(decided);
      await unlinkLocal(id, challenge(id));
      await setPassword(id, await hashPassword(NEW_PASSWORD), id);

      if (!decided) expect(await decideSignInApproval(mail.approvalToken(), "approved"), "a later Approve press recorded").toEqual({ recorded: false });

      await expectNothingMinted(id, pending.claim);
    }, 60_000);

    it("removing the password alone ends it, before any new one is saved", async () => {
      const { id, mail, pending } = await approvalOpened(decided);
      await unlinkLocal(id, challenge(id));

      const rows = await getDb().execute(sql`select expires_at <= clock_timestamp() as ended from sign_in_approvals where user_id = ${id}`);
      expect(rows.map((row) => row.ended), "the approval outlived the password it was asked for").toEqual([true]);
      expect(await decideSignInApproval(mail.approvalToken(), "approved")).toEqual({ recorded: false });
      await expectNothingMinted(id, pending.claim);
    }, 60_000);

    it("20. the first save alone ends it, with the removal's own ending put back by SQL", async () => {
      const { id, mail, pending } = await approvalOpened(decided);
      await unlinkLocal(id, challenge(id));
      await getDb().execute(sql`update sign_in_approvals set expires_at = now() + interval '10 minutes' where user_id = ${id}`);
      await setPassword(id, await hashPassword(NEW_PASSWORD), id);

      if (!decided) expect(await decideSignInApproval(mail.approvalToken(), "approved"), "a later Approve press recorded").toEqual({ recorded: false });

      await expectNothingMinted(id, pending.claim);
    }, 60_000);
  });
});

describe("a mint that fails after a save undoes nothing the save ended", () => {
  async function approved() {
    const { id, email } = await account();
    const { version } = await proven(email);
    const mail = capturedMail();
    const pending = await startSignInApproval(id, FACTS, { credentialVersion: version, mailer: mail.mailer });
    expect(await decideSignInApproval(mail.approvalToken(), "approved")).toMatchObject({ recorded: true });
    return { id, pending };
  }

  it("21. the callback saves a password, then throws: the next collect answers unknown and mints nothing", async () => {
    const { id, pending } = await approved();
    const newHash = await hashPassword(NEW_PASSWORD);
    const failed = await settle(collectSignInApproval(pending.claim, (async (userId: string) => {
      await setPassword(userId, newHash, userId);
      throw new Error("the database went away");
    }) as never));
    expect(failed.ok).toBe(false);
    let calls = 0;

    const next = await collectSignInApproval(pending.claim, (async (userId: string, recordMint: never, handed?: Date) => {
      calls += 1;
      return mint(userId, handed, { alsoInTransaction: recordMint });
    }) as never);

    expect(next).toEqual({ state: "unknown" });
    expect(calls).toBe(0);
    expect(await sessionCount(id)).toBe(0);
  }, 60_000);

  it("21. twin: the callback only throws, and the next collect mints", async () => {
    const { id, pending } = await approved();
    const failed = await settle(collectSignInApproval(pending.claim, (async () => { throw new Error("the database went away"); }) as never));
    expect(failed.ok).toBe(false);

    const next = await collectSignInApproval(pending.claim, (async (userId: string, recordMint: never, handed?: Date) =>
      mint(userId, handed, { alsoInTransaction: recordMint })) as never);

    expect(next).toMatchObject({ state: "approved", userId: id });
    expect(await sessionCount(id)).toBe(1);
  }, 60_000);
});

describe("linking a provider belongs to the session that began it", () => {
  const ISSUER = "https://oidc.invalid.example/";
  const INVALID_STATE = { code: "invalid_state", status: 400, message: "The sign-in transaction is invalid or has expired" };

  const link = (userId: string, identity: object, options: unknown) =>
    (linkIdentity as unknown as (...args: unknown[]) => Promise<{ identityId: string }>)(userId, identity, options);

  function identityFor(label: string) {
    return { issuer: ISSUER, subject: `${label}-${crypto.randomUUID()}`, email: null, emailVerified: false, displayName: "Linker", avatarUrl: null };
  }

  /** A session of the account, as one that signed in and began a link. */
  async function sessionOf(userId: string): Promise<{ id: string; token: string }> {
    const { token } = await mint(userId);
    const [row] = await getDb().select({ id: sessions.id }).from(sessions).where(eq(sessions.userId, userId));
    return { id: row.id, token };
  }

  async function linkedRows(userId: string) {
    return getDb().select({ id: externalIdentities.id }).from(externalIdentities).where(eq(externalIdentities.userId, userId));
  }

  async function linkAudits(userId: string) {
    return getDb().select({ id: auditLog.id }).from(auditLog).where(sql`${auditLog.entityId} = ${userId} and ${auditLog.action} = 'identity_linked'`);
  }

  async function expectRefusedAndUnlinked(refused: Settled, userId: string) {
    expect(refused.ok, "the link was written").toBe(false);
    if (refused.ok) return;
    expect(refused.deadlock, "the refusal was a deadlock").toBe(false);
    expect(refused.error).toBeInstanceOf(authErrors.AuthError);
    expect(refused.error).toMatchObject(INVALID_STATE);
    expect(await linkedRows(userId)).toEqual([]);
    expect(await linkAudits(userId)).toEqual([]);
  }

  it("22. after a password save, the link is refused: no identity row, no audit row", async () => {
    const { id } = await account();
    const began = await sessionOf(id);
    await setPassword(id, await hashPassword(NEW_PASSWORD), id);

    await expectRefusedAndUnlinked(await settle(link(id, identityFor("saved"), { sessionId: began.id })), id);
  }, 60_000);

  it("22. after sign-out, the link is refused", async () => {
    const { id } = await account();
    const began = await sessionOf(id);
    await deleteSessionToken(began.token);

    await expectRefusedAndUnlinked(await settle(link(id, identityFor("signed-out"), { sessionId: began.id })), id);
  }, 60_000);

  it("22. with an expired session, the link is refused", async () => {
    const { id } = await account();
    const began = await sessionOf(id);
    await getDb().execute(sql`update sessions set expires_at = now() - interval '1 minute' where id = ${began.id}`);

    await expectRefusedAndUnlinked(await settle(link(id, identityFor("expired"), { sessionId: began.id })), id);
  }, 60_000);

  it("22. with another person's session id, the link is refused", async () => {
    const { id } = await account();
    const other = await account();
    const theirs = await sessionOf(other.id);

    await expectRefusedAndUnlinked(await settle(link(id, identityFor("borrowed"), { sessionId: theirs.id })), id);
    expect(await linkedRows(other.id)).toEqual([]);
  }, 60_000);

  it("22. with no session id at all, the link is refused", async () => {
    const { id } = await account();
    await sessionOf(id);

    await expectRefusedAndUnlinked(await settle(link(id, identityFor("none"), {})), id);
  }, 60_000);

  it("22. overlapped: the link waits for the save's lock, then is refused, with no deadlock", async () => {
    const { id } = await account();
    const began = await sessionOf(id);
    const newHash = await hashPassword(NEW_PASSWORD);
    const hold = await holdAuditTable();
    try {
      const { saving } = await stopAtAudit(() => setPassword(id, newHash, id));
      const linking = settle(link(id, identityFor("overlapped"), { sessionId: began.id }));
      await waitForAccountLock(linking, "the link");
      await hold.release();

      const [saved, refused] = await Promise.all([saving, linking]);

      expect(saved.ok, JSON.stringify(saved)).toBe(true);
      await expectRefusedAndUnlinked(refused, id);
    } finally {
      await hold.abandon();
    }
  }, 60_000);

  it("23. an ordinary link with a live session of the account is written and audited", async () => {
    const { id } = await account();
    const began = await sessionOf(id);

    const linked = await link(id, identityFor("ordinary"), { sessionId: began.id });

    expect(linked).toEqual({ identityId: expect.any(String) });
    expect(await linkedRows(id)).toHaveLength(1);
    expect(await linkAudits(id)).toHaveLength(1);
    expect(await sessionCount(id)).toBe(1);
  }, 60_000);
});

describe("an approval started while a save is under way", () => {
  it("25. waits for the save's lock, then is refused with no row, no reservation and no mail", async () => {
    const { id, email } = await account();
    const { version } = await proven(email);
    const mail = capturedMail();
    const newHash = await hashPassword(NEW_PASSWORD);
    const hold = await holdAuditTable();
    try {
      const { saving } = await stopAtAudit(() => setPassword(id, newHash, id));
      const starting = settle(startSignInApproval(id, FACTS, { credentialVersion: version, mailer: mail.mailer }));
      await waitForAccountLock(starting, "the approval");
      await hold.release();

      const [saved, started] = await Promise.all([saving, starting]);

      expect(saved.ok, JSON.stringify(saved)).toBe(true);
      expectSuperseded(started, "the approval");
      expect(await approvalsOf(id)).toEqual([]);
      expect(await sendReservations(id)).toBe(0);
      expect(mail.sent).toEqual([]);
    } finally {
      await hold.abandon();
    }
  }, 60_000);
});

describe("the lock-waiter helper", () => {
  it("26. counts the waiters of this database only, not those of another on the same server", async () => {
    const other = await createMigrationTestDatabase("waiters");
    const holding = deferred<void>();
    const release = deferred<void>();
    const KEY = 726;
    try {
      const holder = other.client.begin(async (transaction) => {
        await transaction`select pg_advisory_xact_lock(${KEY})`;
        holding.resolve();
        await release.promise;
      });
      await holding.promise;
      const waiter = other.client.begin(async (transaction) => { await transaction`select pg_advisory_xact_lock(${KEY})`; });
      await until("a statement waits for an advisory lock in the other database", async () => {
        /* Asked from this database's connection: both of the other's are busy. */
        const rows = await getDb().execute(sql`
          select count(*)::int as waiting from pg_locks
          where locktype = 'advisory' and granted = false
            and database = (select oid from pg_database where datname = ${other.name})
        `);
        return Number((rows[0] as { waiting: number }).waiting) >= 1;
      }, { unless: waiter });

      expect(await advisoryWaiters()).toBe(0);

      release.resolve();
      await Promise.all([holder, waiter]);
    } finally {
      release.resolve();
      await other.cleanup();
    }
  }, 60_000);
});
