import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db";
import {
  auditLog,
  credentialSetupTokens,
  externalIdentities,
  instanceAuthority,
  localCredentials,
  users,
} from "@/db/schema";
import { userAddressLockKey } from "@/lib/auth/authority-locks";
import { hashPassword } from "@/lib/auth/password";
import { resetLoggerForTests } from "@/lib/logger";
import {
  consumeSetupToken,
  createLocalUser,
  mintSetupToken,
  persistSetupToken,
  setupTokenOwner,
} from "@/server/local-credentials";
import { setUserAddress } from "@/server/local-credentials/address";
import { createPasswordResetSender, type PasswordResetOutcome, type ResetClock } from "@/server/local-credentials/reset-request";
import type { SmtpNotification } from "@/server/notification-worker";
import { nextTurn, until } from "../../scripts/test-wait.mjs";
import { useCheapPasswordHashing } from "./support/cheap-password-hashing";
import { cleanupIntegrationEnvironment, createIntegrationFixture } from "./support/fixtures";

/**
 * THE SEND STAGE OF THE FORGOTTEN-PASSWORD FORM (#2172, ADR-0055 §2 stage 2,
 * §3, §4, §7 and §9, build step 3, as revised 2026-12-26).
 *
 * `handle(accountId)` is one account's turn in the send stage. It decides
 * whether to mail, writes the `reset` row FIRST as unconfirmed (20 minutes),
 * sends, and then either confirms the row (expiry set to the lifetime the mail
 * states) or deletes it (a send that provably did not go). When neither is
 * known (a timeout Orbit cannot place, the 60-second cut-off) the row stays as
 * written and the word is `send_unconfirmed`. Each turn says what it did in
 * one bounded word, which it also logs as `auth.reset` with nothing else.
 * Looking an address up is the intake's work, tried in `reset-pipeline.test.ts`
 * and `password-reset-pipeline-2172.test.ts`.
 *
 * Every link used here is read out of the mail, because that is the only
 * place a link exists. A row's age is moved in the database; nothing here
 * waits. The only clock is the one handed to the sender, which the test moves
 * by hand: it runs the 60-second pause after a failed send, the 60-second
 * limit on a send and the 5-second limit on a database step.
 *
 * The mailer is handed a second argument, `{ signal }`, which the 60-second
 * cut-off fires. The ADR says "a signal" and not what shape it takes; this is
 * the shape these tests use, and the builder may change it in `captureMailer`
 * and the stubs below.
 *
 * `send_confirmed` has no column in the schema file until it is built, so it
 * is read with plain SQL.
 */

useCheapPasswordHashing();

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const SEND_LIMIT_MS = 60_000;
const DATABASE_STEP_LIMIT_MS = 5_000;
const OLD_PASSWORD = "a-password-set-earlier";
const NEW_PASSWORD = "a-freshly-chosen-password";
/** When this file began: seeded rows are placed back from here, never from a clock read per row. */
const FILE_START = Date.now();

let adminId: string;
let householdOwner: { id: string; email: string };
let cleanupFixture: () => Promise<void>;

beforeAll(async () => {
  const fixture = await createIntegrationFixture("reset-sender");
  adminId = (await fixture.session("admin")).userId;
  householdOwner = fixture.users.owner;
  cleanupFixture = () => fixture.cleanup();
});

afterAll(async () => {
  await cleanupFixture();
  await cleanupIntegrationEnvironment();
});

/* ------------------------------------------------------------------ log */

let logged: string[] = [];
let spies: Array<ReturnType<typeof vi.spyOn>> = [];

beforeEach(() => {
  logged = [];
  const record = (...args: unknown[]) => { logged.push(args.map((arg) => String(arg)).join(" ")); };
  spies = [
    vi.spyOn(console, "log").mockImplementation(record),
    vi.spyOn(console, "warn").mockImplementation(record),
    vi.spyOn(console, "error").mockImplementation(record),
  ];
});

afterEach(async () => {
  spies.forEach((spy) => spy.mockRestore());
  await getDb().delete(instanceAuthority);
});

function word(outcome: string): RegExp {
  return new RegExp(`(?<![\\w])${outcome}(?![\\w])`, "u");
}

/**
 * One request, with the logger's repeat suppression cleared first so that the
 * line a call writes is its own and not a quiet repeat of the call before.
 */
async function ask(
  sender: { handle(accountId: string): Promise<PasswordResetOutcome> },
  accountId: string,
): Promise<{ outcome: PasswordResetOutcome; lines: string[] }> {
  resetLoggerForTests();
  const before = logged.length;
  const outcome = await sender.handle(accountId);
  return { outcome, lines: logged.slice(before).filter((line) => line.includes("auth.reset")) };
}

/** A clock that only moves when the test moves it. */
class ManualClock implements ResetClock {
  private time = 1_000_000;
  private readonly timers = new Set<{ at: number; run: () => void }>();

  now(): number {
    return this.time;
  }

  after(milliseconds: number, run: () => void): () => void {
    const timer = { at: this.time + milliseconds, run };
    this.timers.add(timer);
    return () => { this.timers.delete(timer); };
  }

  /** How many limits are running now. */
  get running(): number {
    return this.timers.size;
  }

  /** Milliseconds until the first limit is due; undefined when none is running. */
  get nextDueIn(): number | undefined {
    const due = Math.min(...[...this.timers].map((timer) => timer.at));
    return Number.isFinite(due) ? due - this.time : undefined;
  }

  advance(milliseconds: number): void {
    const target = this.time + milliseconds;
    for (;;) {
      const due = [...this.timers].filter((timer) => timer.at <= target).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.timers.delete(due);
      this.time = Math.max(this.time, due.at);
      due.run();
    }
    this.time = target;
  }
}

/* ----------------------------------------------------------------- mail */

/** What the sender's mailer is called with: the mail, and the signal its 60-second cut-off fires. */
type Send = (notification: SmtpNotification, options?: { signal?: AbortSignal }) => Promise<void>;

/** Captures every mail instead of sending it; the link exists in the mail and nowhere else. */
function captureMailer() {
  const sent: SmtpNotification[] = [];
  const signals: Array<AbortSignal | undefined> = [];
  const sendEmail: Send = async (notification, options) => {
    sent.push(notification);
    signals.push(options?.signal);
  };
  return {
    sent,
    signals,
    mailer: { sendEmail },
    lastToken(): string {
      return tokenIn(sent.at(-1));
    },
  };
}

/** The token in a mail's link. */
function tokenIn(notification: SmtpNotification | undefined): string {
  if (!notification) throw new Error("No mail was sent");
  const link = /https?:\/\/\S*\/setup\/([^\s<>"]+)/u.exec(notification.text);
  if (!link) throw new Error("The mail carried no link");
  return decodeURIComponent(link[1]);
}

/** A send the provider answered with a number: provably not delivered. */
function provablyFailed(): Error {
  return Object.assign(new Error("mailbox unavailable"), { responseCode: 550, code: "EENVELOPE" });
}

/** A send that went silent after the data: it may well have arrived. */
function maybeDelivered(): Error {
  return Object.assign(new Error("socket timed out"), { code: "ETIMEDOUT", command: "DATA" });
}

/** A server that never greets: nodemailer rejects with ETIMEDOUT and command CONN, and Orbit cannot place it. */
function neverGreets(): Error {
  return Object.assign(new Error("Greeting never received"), { code: "ETIMEDOUT", command: "CONN" });
}

/* ------------------------------------------------------------- accounts */

interface Member { id: string; email: string }

async function member(options: { password?: boolean } = {}): Promise<Member> {
  const email = `reset-${randomUUID().slice(0, 8)}@example.org`;
  const user = await createLocalUser({ email, displayName: "Reset Tester" }, { createdByUserId: adminId });
  if (options.password !== false) {
    await getDb().insert(localCredentials).values({ userId: user.id, passwordHash: await hashPassword(OLD_PASSWORD) });
  }
  return { id: user.id, email };
}

async function resetRows(userId: string) {
  return getDb().select({
    id: credentialSetupTokens.id,
    purpose: credentialSetupTokens.purpose,
    createdAt: credentialSetupTokens.createdAt,
    expiresAt: credentialSetupTokens.expiresAt,
    createdByUserId: credentialSetupTokens.createdByUserId,
  }).from(credentialSetupTokens)
    .where(and(eq(credentialSetupTokens.userId, userId), eq(credentialSetupTokens.purpose, "reset")))
    .orderBy(asc(credentialSetupTokens.createdAt));
}

/** `send_confirmed` of each of the account's rows of one purpose, oldest first. Fails until the column exists. */
async function confirmedFlags(userId: string, purpose: "reset" | "recovery" = "reset"): Promise<boolean[]> {
  const rows = await getDb().execute(sql`
    select send_confirmed from credential_setup_tokens
    where user_id = ${userId} and purpose = ${purpose} order by created_at, id`);
  return rows.map((row) => Boolean((row as { send_confirmed: boolean }).send_confirmed));
}

/** How far ahead the last of the account's unspent links ends, in milliseconds; 0 when it has none. */
async function farthestAheadMs(userId: string): Promise<number> {
  const rows = await getDb().select({ expiresAt: credentialSetupTokens.expiresAt, consumedAt: credentialSetupTokens.consumedAt })
    .from(credentialSetupTokens).where(eq(credentialSetupTokens.userId, userId));
  const ends = rows.filter((row) => !row.consumedAt).map((row) => row.expiresAt.getTime() - Date.now());
  return Math.max(0, ...ends);
}

async function allRows(userId: string) {
  return getDb().select({ id: credentialSetupTokens.id }).from(credentialSetupTokens)
    .where(eq(credentialSetupTokens.userId, userId));
}

async function linkAudit(userId: string) {
  return getDb().select({ action: auditLog.action, actorUserId: auditLog.actorUserId, changes: auditLog.changes })
    .from(auditLog)
    .where(and(eq(auditLog.entityId, userId), inArray(auditLog.action, ["setup_link_issued", "setup_link_sent"])));
}

/** Writes a row straight to the table: a link of some purpose made `createdAgoMs` ago that lasts `lifetimeMs`. */
async function seedRow(
  userId: string,
  purpose: "reset" | "recovery",
  createdAgoMs: number,
  lifetimeMs: number,
  options: { confirmed?: boolean } = {},
): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  const createdAt = new Date(FILE_START - createdAgoMs);
  await getDb().insert(credentialSetupTokens).values({
    userId,
    tokenHash: createHash("sha256").update(token, "utf8").digest("hex"),
    purpose,
    createdAt,
    expiresAt: new Date(createdAt.getTime() + lifetimeMs),
    createdByUserId: null,
  });
  if (options.confirmed === false) {
    await getDb().execute(sql`
      update credential_setup_tokens set send_confirmed = false
      where token_hash = ${createHash("sha256").update(token, "utf8").digest("hex")}`);
  }
  return token;
}

/** Makes every unspent link of this account `byMs` older, as if that long had passed. */
async function ageLinks(userId: string, byMs: number): Promise<void> {
  for (const row of await resetRows(userId)) {
    await getDb().update(credentialSetupTokens).set({
      createdAt: new Date(row.createdAt.getTime() - byMs),
      expiresAt: new Date(row.expiresAt.getTime() - byMs),
    }).where(eq(credentialSetupTokens.id, row.id));
  }
}

async function linkWorks(token: string): Promise<boolean> {
  try {
    await consumeSetupToken(token, await hashPassword(NEW_PASSWORD));
    return true;
  } catch (error) {
    if ((error as { code?: string }).code === "setup_token_invalid") return false;
    throw error;
  }
}

/** An account that may not be mailed because it administers the instance, in either of the two ways. */
async function makeAdministrator(userId: string, how: "flag" | "primary"): Promise<void> {
  if (how === "flag") {
    await getDb().update(users).set({ isInstanceAdmin: true }).where(eq(users.id, userId));
    return;
  }
  await getDb().delete(instanceAuthority);
  await getDb().insert(instanceAuthority).values({ primaryUserId: userId });
}

/* ------------------------------------------------- holding the database */

/** Sessions of this database that are queued behind a lock. */
async function lockWaiters(): Promise<number> {
  const rows = await getDb().execute(sql`
    select count(*)::int as waiting from pg_stat_activity
    where wait_event_type = 'Lock' and datname = current_database()`);
  return Number((rows[0] as { waiting: number }).waiting);
}

/** Holds one lock in another connection until `release()`; `taken` settles once it is held. */
function holdLock(take: (transaction: Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0]) => Promise<unknown>) {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let taken!: () => void;
  const lockTaken = new Promise<void>((resolve) => { taken = resolve; });
  const done = getDb().transaction(async (transaction) => {
    await take(transaction);
    taken();
    await held;
  });
  return { taken: lockTaken, release, done };
}

/** The per-user lock the write of a link waits for. */
function holdUserLock(userId: string) {
  return holdLock((transaction) =>
    transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${userAddressLockKey(userId)}, 0))`));
}

/** The account's link rows, locked for update: whatever changes one waits. */
function holdRowLock(userId: string) {
  return holdLock((transaction) =>
    transaction.execute(sql`select id from credential_setup_tokens where user_id = ${userId} for update`));
}

/** The users table, closed to everybody: every first read of an account waits. */
function holdUsersTable() {
  return holdLock((transaction) => transaction.execute(sql`lock table users in access exclusive mode`));
}

/**
 * Moves the sender's clock from one limit to the next until the turn has ended
 * or `limitMs` has been passed, and says how much injected time that took. The
 * turn gets a few turns of the event loop to answer after each move, so that a
 * database step that is only quick in real time is never cut off. Callers wait
 * until the turn's slow step is under way first.
 */
async function injectedTimeUntilEnded(
  clock: ManualClock,
  turn: Promise<unknown>,
  limitMs: number,
): Promise<number> {
  let ended = false;
  void turn.then(() => { ended = true; }, () => { ended = true; });
  let elapsed = 0;
  while (!ended && elapsed < limitMs) {
    const step = clock.nextDueIn;
    if (step !== undefined) {
      clock.advance(step);
      elapsed += step;
    }
    for (let looked = 0; looked < 50 && !ended; looked += 1) await nextTurn();
  }
  await turn;
  return elapsed;
}

/* ---------------------------------------------------------------- cases */

describe("an eligible account asking to reset a forgotten password", () => {
  it("is mailed exactly one link, and one confirmed 20-minute reset row with no creator is left", async () => {
    const who = await member();
    const mail = captureMailer();
    const sender = createPasswordResetSender({ mailer: mail.mailer });

    const { outcome, lines } = await ask(sender, who.id);

    expect(outcome).toBe("sent");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(word("sent"));
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0].to).toBe(who.email);
    const rows = await resetRows(who.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].createdByUserId).toBeNull();
    const lifetime = rows[0].expiresAt.getTime() - rows[0].createdAt.getTime();
    expect(Math.abs(lifetime - 20 * MINUTE_MS)).toBeLessThan(MINUTE_MS);
    // The mail states the lifetime the row has, and its link opens the account's reset.
    expect(mail.sent[0].text).toMatch(/20 minutes/u);
    expect(await confirmedFlags(who.id)).toEqual([true]);
    expect(await linkWorks(mail.lastToken())).toBe(true);
  }, 30_000);

  it("records the link as issued for the reset purpose, with no actor, and nothing else in the audit log", async () => {
    const who = await member();
    const mail = captureMailer();
    const sender = createPasswordResetSender({ mailer: mail.mailer });

    await ask(sender, who.id);

    const issued = (await linkAudit(who.id)).filter((row) => row.action === "setup_link_issued");
    expect(issued).toHaveLength(1);
    expect(issued[0].actorUserId).toBeNull();
    expect(issued[0].changes).toEqual({ userId: who.id, purpose: "reset" });
    expect(JSON.stringify(await linkAudit(who.id))).not.toContain(mail.lastToken());
  }, 30_000);

  it("is sent nothing more while the first link is live, and the first link still works", async () => {
    const who = await member();
    const mail = captureMailer();
    const sender = createPasswordResetSender({ mailer: mail.mailer });
    await ask(sender, who.id);
    const first = mail.lastToken();

    const again = await ask(sender, who.id);

    expect(again.outcome).toBe("link_live");
    expect(again.lines).toHaveLength(1);
    expect(again.lines[0]).toMatch(word("link_live"));
    expect(mail.sent).toHaveLength(1);
    expect(await resetRows(who.id)).toHaveLength(1);
    expect(await linkAudit(who.id).then((rows) => rows.filter((row) => row.action === "setup_link_issued"))).toHaveLength(1);
    expect(await linkWorks(first)).toBe(true);
  }, 30_000);

  it("is sent a new link once the first has expired", async () => {
    const who = await member();
    const mail = captureMailer();
    const sender = createPasswordResetSender({ mailer: mail.mailer });
    await ask(sender, who.id);
    const first = mail.lastToken();
    await ageLinks(who.id, 21 * MINUTE_MS);

    const again = await ask(sender, who.id);

    expect(again.outcome).toBe("sent");
    expect(mail.sent).toHaveLength(2);
    expect(await resetRows(who.id)).toHaveLength(2);
    expect(mail.lastToken()).not.toBe(first);
  }, 30_000);

  it("gets 20 minutes for each of the first 3 confirmed links in a day, then 4 hours from the 4th, in the row and in the mail", async () => {
    const who = await member();
    const mail = captureMailer();
    const sender = createPasswordResetSender({ mailer: mail.mailer });
    for (let round = 1; round <= 3; round += 1) {
      expect((await ask(sender, who.id)).outcome).toBe("sent");
      await ageLinks(who.id, 21 * MINUTE_MS);
    }
    expect(mail.sent.every((sent) => /20 minutes/u.test(sent.text))).toBe(true);

    expect((await ask(sender, who.id)).outcome).toBe("sent");

    expect(mail.sent).toHaveLength(4);
    expect(mail.sent[3].text).toMatch(/4 hours/u);
    expect(mail.sent[3].text).not.toMatch(/20 minutes/u);
    const rows = await resetRows(who.id);
    expect(rows).toHaveLength(4);
    const fourth = rows[3];
    expect(Math.abs(fourth.expiresAt.getTime() - fourth.createdAt.getTime() - 4 * HOUR_MS)).toBeLessThan(MINUTE_MS);
    expect(await confirmedFlags(who.id)).toEqual([true, true, true, true]);
  }, 30_000);

  it("is sent nothing for a 10th request in the day while the 9th link is live", async () => {
    const who = await member();
    // Eight earlier links in the last day, all spent or expired: 3 short ones and 5 long ones.
    for (let index = 0; index < 3; index += 1) await seedRow(who.id, "reset", (3 + index) * HOUR_MS, 20 * MINUTE_MS);
    for (let index = 0; index < 5; index += 1) await seedRow(who.id, "reset", (8 + index * 2) * HOUR_MS, 4 * HOUR_MS);
    const mail = captureMailer();
    const sender = createPasswordResetSender({ mailer: mail.mailer });

    expect((await ask(sender, who.id)).outcome).toBe("sent");
    expect(mail.sent[0].text).toMatch(/4 hours/u);
    const tenth = await ask(sender, who.id);

    expect(tenth.outcome).toBe("link_live");
    expect(mail.sent).toHaveLength(1);
    expect(await resetRows(who.id)).toHaveLength(9);
  }, 30_000);

  it("counts only this account's reset rows from the last 24 hours towards the 4-hour lifetime", async () => {
    const who = await member();
    const other = await member();
    // None of these count: three of another account's, three recovery rows of this one,
    // and three reset rows of this one that are more than 24 hours old.
    for (let index = 0; index < 3; index += 1) {
      await seedRow(other.id, "reset", (2 + index) * HOUR_MS, 20 * MINUTE_MS);
      await seedRow(who.id, "recovery", (2 + index) * HOUR_MS, 5 * MINUTE_MS);
      await seedRow(who.id, "reset", (25 + index) * HOUR_MS, 20 * MINUTE_MS);
    }
    const mail = captureMailer();
    const sender = createPasswordResetSender({ mailer: mail.mailer });

    expect((await ask(sender, who.id)).outcome).toBe("sent");

    expect(mail.sent[0].text).toMatch(/20 minutes/u);
    const rows = (await resetRows(who.id)).filter((row) => row.createdAt.getTime() > Date.now() - HOUR_MS);
    expect(rows).toHaveLength(1);
    expect(Math.abs(rows[0].expiresAt.getTime() - rows[0].createdAt.getTime() - 20 * MINUTE_MS)).toBeLessThan(MINUTE_MS);
  }, 30_000);

  it("counts three confirmed reset rows from the last 24 hours, so the next link lasts 4 hours", async () => {
    const who = await member();
    for (let index = 0; index < 3; index += 1) await seedRow(who.id, "reset", (2 + index * 5) * HOUR_MS, 20 * MINUTE_MS);
    const mail = captureMailer();
    const sender = createPasswordResetSender({ mailer: mail.mailer });

    expect((await ask(sender, who.id)).outcome).toBe("sent");

    expect(mail.sent[0].text).toMatch(/4 hours/u);
  }, 30_000);

  it("does not count unconfirmed rows towards the 4-hour step, however many there are (ADR-0055 §4)", async () => {
    const who = await member();
    // Five unconfirmed rows in the last day, all expired, and two confirmed ones: two counted, not seven.
    for (let index = 0; index < 5; index += 1) {
      await seedRow(who.id, "reset", (2 + index * 3) * HOUR_MS, 20 * MINUTE_MS, { confirmed: false });
    }
    for (let index = 0; index < 2; index += 1) await seedRow(who.id, "reset", (3 + index * 3) * HOUR_MS, 20 * MINUTE_MS);
    const mail = captureMailer();
    const sender = createPasswordResetSender({ mailer: mail.mailer });

    expect((await ask(sender, who.id)).outcome).toBe("sent");

    expect(mail.sent[0].text).toMatch(/20 minutes/u);
    expect(mail.sent[0].text).not.toMatch(/4 hours/u);
  }, 30_000);

  it("counts the third confirmed row even when unconfirmed rows sit between them", async () => {
    const who = await member();
    await seedRow(who.id, "reset", 2 * HOUR_MS, 20 * MINUTE_MS);
    await seedRow(who.id, "reset", 3 * HOUR_MS, 20 * MINUTE_MS, { confirmed: false });
    await seedRow(who.id, "reset", 5 * HOUR_MS, 20 * MINUTE_MS);
    await seedRow(who.id, "reset", 6 * HOUR_MS, 20 * MINUTE_MS, { confirmed: false });
    await seedRow(who.id, "reset", 8 * HOUR_MS, 20 * MINUTE_MS);
    const mail = captureMailer();
    const sender = createPasswordResetSender({ mailer: mail.mailer });

    expect((await ask(sender, who.id)).outcome).toBe("sent");

    expect(mail.sent[0].text).toMatch(/4 hours/u);
  }, 30_000);
});

describe("the row is written before the mail leaves (ADR-0055 §2, write first)", () => {
  it("is already stored when the mailer is called: unconfirmed, expiring 20 minutes after it was made, with no creator", async () => {
    const who = await member();
    const seen: { rows?: Awaited<ReturnType<typeof resetRows>>; flags?: boolean[] | string; at?: number } = {};
    const sender = createPasswordResetSender({
      mailer: {
        async sendEmail() {
          seen.at = Date.now();
          seen.rows = await resetRows(who.id);
          seen.flags = await confirmedFlags(who.id).catch((error: unknown) => String(error));
        },
      },
    });

    await ask(sender, who.id);

    expect(seen.rows).toHaveLength(1);
    expect(seen.rows?.[0].createdByUserId).toBeNull();
    const lifetime = (seen.rows?.[0].expiresAt.getTime() ?? 0) - (seen.rows?.[0].createdAt.getTime() ?? 0);
    expect(Math.abs(lifetime - 20 * MINUTE_MS)).toBeLessThan(MINUTE_MS);
    expect(seen.flags).toEqual([false]);
  }, 30_000);

  it("is already stored for the 4-hour mail too, and then only for 20 minutes", async () => {
    const who = await member();
    for (let index = 0; index < 3; index += 1) await seedRow(who.id, "reset", (2 + index * 5) * HOUR_MS, 20 * MINUTE_MS);
    const seen: { rows?: Awaited<ReturnType<typeof resetRows>>; text?: string } = {};
    const sender = createPasswordResetSender({
      mailer: {
        async sendEmail(notification) {
          seen.text = notification.text;
          seen.rows = (await resetRows(who.id)).filter((row) => row.createdAt.getTime() > Date.now() - HOUR_MS);
        },
      },
    });

    await ask(sender, who.id);

    expect(seen.text).toMatch(/4 hours/u);
    expect(seen.rows).toHaveLength(1);
    const lifetime = (seen.rows?.[0].expiresAt.getTime() ?? 0) - (seen.rows?.[0].createdAt.getTime() ?? 0);
    expect(Math.abs(lifetime - 20 * MINUTE_MS)).toBeLessThan(MINUTE_MS);
  }, 30_000);

  it("leaves a working link when the process ends mid-send: a fresh sender, with no stop() before it, finds the mailed token live", async () => {
    const who = await member();
    const mail = captureMailer();
    const first = createPasswordResetSender({
      clock: new ManualClock(),
      mailer: {
        async sendEmail(notification) {
          mail.sent.push(notification);
          await new Promise<never>(() => {});
        },
      },
    });
    // The first sender is thrown away with its send still in progress.
    const abandoned = first.handle(who.id);
    void abandoned;
    await until("the mail has left", () => mail.sent.length === 1);

    const second = captureMailer();
    const fresh = createPasswordResetSender({ mailer: second.mailer });
    const again = await ask(fresh, who.id);

    expect(again.outcome).toBe("link_live");
    expect(second.sent).toEqual([]);
    expect(await linkWorks(tokenIn(mail.sent[0]))).toBe(true);
  }, 30_000);

  it("sends no mail at all when the write fails, leaves no row, and mails once the failure has passed", async () => {
    const who = await member();
    const mail = captureMailer();
    const clock = new ManualClock();
    const sender = createPasswordResetSender({ mailer: mail.mailer, clock });
    // A trigger that refuses a new link row for this one account, and for no other.
    const refuse = `reset_refuse_${who.id.replaceAll("-", "")}`;
    await getDb().execute(sql.raw(`
      CREATE FUNCTION ${refuse}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'the link row cannot be written (test)'; END $$`));
    await getDb().execute(sql.raw(`
      CREATE TRIGGER ${refuse} BEFORE INSERT ON credential_setup_tokens
      FOR EACH ROW WHEN (NEW.user_id = '${who.id}') EXECUTE FUNCTION ${refuse}()`));
    try {
      const failed = await ask(sender, who.id);
      expect(failed.outcome).toMatch(/^[a-z_]+$/u);
      expect(failed.lines).toHaveLength(1);
      expect(mail.sent).toEqual([]);
      expect(await allRows(who.id)).toEqual([]);
      expect(await linkAudit(who.id)).toEqual([]);
    } finally {
      await getDb().execute(sql.raw(`DROP TRIGGER IF EXISTS ${refuse} ON credential_setup_tokens`));
      await getDb().execute(sql.raw(`DROP FUNCTION IF EXISTS ${refuse}()`));
    }

    clock.advance(61_000);
    const later = await ask(sender, who.id);

    expect(later.outcome).toBe("sent");
    expect(mail.sent).toHaveLength(1);
    expect(await resetRows(who.id)).toHaveLength(1);
  }, 30_000);
});

describe("an account that is not to be mailed", () => {
  type Setup = () => Promise<Member>;

  const cases: Array<[string, Setup]> = [
    ["a disabled account", async () => {
      const who = await member();
      await getDb().update(users).set({ disabledAt: new Date() }).where(eq(users.id, who.id));
      return who;
    }],
    ["a provider-only account", async () => {
      const who = await member({ password: false });
      await getDb().insert(externalIdentities).values({
        userId: who.id,
        issuer: "https://idp.example.org",
        subject: randomUUID(),
      });
      return who;
    }],
    ["an account that has never had a password", async () => member({ password: false })],
    ["an account whose password was removed", async () => {
      const who = await member();
      await getDb().delete(localCredentials).where(eq(localCredentials.userId, who.id));
      return who;
    }],
    ["an instance administrator (users.is_instance_admin)", async () => {
      const who = await member();
      await makeAdministrator(who.id, "flag");
      return who;
    }],
    ["the primary administrator, named only in instance_authority", async () => {
      const who = await member();
      await makeAdministrator(who.id, "primary");
      return who;
    }],
  ];

  it.each(cases)("%s: no mail, no row, no audit row, and one shared log word without the address or an id", async (_label, setup) => {
    const who = await setup();
    const mail = captureMailer();
    const sender = createPasswordResetSender({ mailer: mail.mailer });
    const rowsBefore = (await allRows(who.id)).length;
    const auditBefore = (await linkAudit(who.id)).length;

    const { outcome, lines } = await ask(sender, who.id);

    expect(outcome).toBe("not_eligible");
    expect(mail.sent).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(word("not_eligible"));
    expect((await allRows(who.id)).length).toBe(rowsBefore);
    expect((await linkAudit(who.id)).length).toBe(auditBefore);
    expect(logged.join("\n")).not.toContain(who.id);
    expect(logged.join("\n").toLowerCase()).not.toContain(who.email.toLowerCase());
    expect(logged.join("\n").toLowerCase()).not.toContain(who.email.split("@")[0].toLowerCase());
  }, 30_000);
});

describe("who counts as an administrator for the mail (ADR-0055 §7)", () => {
  it("mails the owner of a household who is not an administrator, and writes one confirmed row", async () => {
    const [flags] = await getDb().select({ admin: users.isInstanceAdmin }).from(users).where(eq(users.id, householdOwner.id));
    expect(flags.admin).toBe(false);
    await getDb().insert(localCredentials).values({ userId: householdOwner.id, passwordHash: await hashPassword(OLD_PASSWORD) });
    const mail = captureMailer();
    const sender = createPasswordResetSender({ mailer: mail.mailer });

    const { outcome } = await ask(sender, householdOwner.id);

    expect(outcome).toBe("sent");
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0].to).toBe(householdOwner.email);
    expect(await resetRows(householdOwner.id)).toHaveLength(1);
  }, 30_000);

  it("mails an account again once administration is taken away, flag or primary", async () => {
    for (const how of ["flag", "primary"] as const) {
      const who = await member();
      const mail = captureMailer();
      const sender = createPasswordResetSender({ mailer: mail.mailer });
      await makeAdministrator(who.id, how);
      expect((await ask(sender, who.id)).outcome).toBe("not_eligible");

      if (how === "flag") await getDb().update(users).set({ isInstanceAdmin: false }).where(eq(users.id, who.id));
      else await getDb().delete(instanceAuthority);
      const again = await ask(sender, who.id);

      expect(again.outcome).toBe("sent");
      expect(mail.sent).toHaveLength(1);
    }
  }, 30_000);

  it("mails an ordinary account while another one is the primary administrator", async () => {
    const primary = await member();
    const ordinary = await member();
    await makeAdministrator(primary.id, "primary");
    const mail = captureMailer();
    const sender = createPasswordResetSender({ mailer: mail.mailer });

    expect((await ask(sender, primary.id)).outcome).toBe("not_eligible");
    expect((await ask(sender, ordinary.id)).outcome).toBe("sent");

    expect(mail.sent.map((sent) => sent.to)).toEqual([ordinary.email]);
  }, 30_000);
});

describe("a link an administrator already issued", () => {
  it("is left alone: no reset mail and the recovery link still works", async () => {
    const who = await member();
    const recovery = mintSetupToken("recovery");
    await persistSetupToken(who.id, recovery, adminId);
    const mail = captureMailer();
    const sender = createPasswordResetSender({ mailer: mail.mailer });
    const auditBefore = (await linkAudit(who.id)).length;

    const { outcome, lines } = await ask(sender, who.id);

    expect(outcome).toBe("link_live");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(word("link_live"));
    expect(mail.sent).toEqual([]);
    expect(await resetRows(who.id)).toEqual([]);
    expect((await linkAudit(who.id)).length).toBe(auditBefore);
    expect(await confirmedFlags(who.id, "recovery")).toEqual([true]);
    expect(await linkWorks(recovery.token)).toBe(true);
  }, 30_000);

  it("written while the reset mail is being sent stays live, and the reset link in that mail does not work", async () => {
    const who = await member();
    const adminLink = mintSetupToken("recovery");
    const sent: SmtpNotification[] = [];
    const sender = createPasswordResetSender({
      mailer: {
        async sendEmail(notification) {
          sent.push(notification);
          await persistSetupToken(who.id, adminLink, adminId);
        },
      },
    });

    await expect(sender.handle(who.id)).resolves.toBeTypeOf("string");

    expect(await linkWorks(tokenIn(sent[0]))).toBe(false);
    expect(await linkWorks(adminLink.token)).toBe(true);
  }, 30_000);
});

describe("an address changed while the reset mail is being sent", () => {
  it("is not_eligible, as for an unknown account, and handle() does not reject", async () => {
    const who = await member();
    const sender = createPasswordResetSender({
      mailer: {
        async sendEmail() {
          await getDb().update(users).set({ emailIndex: `changed-${randomUUID()}` }).where(eq(users.id, who.id));
        },
      },
    });

    const { outcome, lines } = await ask(sender, who.id);

    expect(outcome).toBe("not_eligible");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(word("not_eligible"));
  }, 30_000);
});

describe("a link retired while its mail is on its way is not brought back by the mark (ADR-0055 §2 step 4)", () => {
  const retired = (row: { expiresAt: Date; consumedAt?: Date | null }) => row.expiresAt.getTime() <= Date.now();

  it("changing the address mid-send, then the server accepts: not_eligible, the row stays expired, the token is refused, and no reset audit row", async () => {
    const who = await member();
    let token = "";
    const sender = createPasswordResetSender({
      mailer: {
        async sendEmail(notification: SmtpNotification) {
          token = tokenIn(notification);
          await setUserAddress(adminId, who.id, `moved-${randomUUID().slice(0, 8)}@example.org`, { mailer: null });
        },
      },
    });

    const { outcome, lines } = await ask(sender, who.id);

    expect(outcome).toBe("not_eligible");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(word("not_eligible"));
    const rows = await resetRows(who.id);
    expect(rows).toHaveLength(1);
    expect(retired(rows[0])).toBe(true);
    expect(await confirmedFlags(who.id)).toEqual([false]);
    await expect(setupTokenOwner(token)).rejects.toMatchObject({ code: "setup_token_invalid" });
    expect(await linkWorks(token)).toBe(false);
    expect((await linkAudit(who.id)).filter((row) => row.action === "setup_link_issued")).toEqual([]);
  }, 30_000);

  it("an administrator's recovery link written mid-send, then the server accepts: link_live, the recovery link works, the reset token does not, no reset audit row", async () => {
    const who = await member();
    const recovery = mintSetupToken("recovery");
    let token = "";
    const sender = createPasswordResetSender({
      mailer: {
        async sendEmail(notification: SmtpNotification) {
          token = tokenIn(notification);
          await persistSetupToken(who.id, recovery, adminId);
        },
      },
    });

    const { outcome } = await ask(sender, who.id);

    expect(outcome).toBe("link_live");
    const rows = await resetRows(who.id);
    expect(rows.every(retired)).toBe(true);
    expect(await confirmedFlags(who.id)).toEqual([false]);
    const issued = (await linkAudit(who.id)).filter((row) => row.action === "setup_link_issued");
    expect(issued.filter((row) => (row.changes as { purpose?: string }).purpose === "reset")).toEqual([]);
    expect(await linkWorks(token)).toBe(false);
    expect(await linkWorks(recovery.token)).toBe(true);
  }, 30_000);

  it("the reset link used mid-send, then the server accepts: the row stays consumed and a second use is refused", async () => {
    const who = await member();
    let token = "";
    const sender = createPasswordResetSender({
      mailer: {
        async sendEmail(notification: SmtpNotification) {
          token = tokenIn(notification);
          await consumeSetupToken(token, await hashPassword(NEW_PASSWORD));
        },
      },
    });

    await expect(sender.handle(who.id)).resolves.toBeTypeOf("string");

    const [row] = await getDb().select({ consumedAt: credentialSetupTokens.consumedAt })
      .from(credentialSetupTokens).where(eq(credentialSetupTokens.userId, who.id));
    expect(row.consumedAt).not.toBeNull();
    expect(await linkWorks(token)).toBe(false);
    expect(await confirmedFlags(who.id)).toEqual([false]);
  }, 30_000);
});

describe("a send that provably did not go", () => {
  it("leaves no row and no audit row, and holds the account for 60 seconds", async () => {
    const who = await member();
    let calls = 0;
    const mailer = { async sendEmail() { calls += 1; throw provablyFailed(); } };
    const clock = new ManualClock();
    const sender = createPasswordResetSender({ mailer, clock });

    const failed = await ask(sender, who.id);

    expect(failed.outcome).toBe("send_failed");
    expect(failed.lines).toHaveLength(1);
    expect(failed.lines[0]).toMatch(word("send_failed"));
    expect(failed.lines[0]).toMatch(/setting=mail\b/u);
    expect(calls).toBe(1);
    expect(await allRows(who.id)).toEqual([]);
    expect(await linkAudit(who.id)).toEqual([]);

    clock.advance(10_000);
    const paused = await ask(sender, who.id);
    expect(paused.outcome).toBe("send_paused");
    expect(paused.lines).toHaveLength(1);
    expect(paused.lines[0]).toMatch(word("send_paused"));
    expect(calls).toBe(1);
    expect(await allRows(who.id)).toEqual([]);
    expect(await linkAudit(who.id)).toEqual([]);

    clock.advance(51_000);
    const retried = await ask(sender, who.id);
    expect(retried.outcome).toBe("send_failed");
    expect(calls).toBe(2);
    expect(logged.join("\n")).not.toContain(who.id);
    expect(logged.join("\n").toLowerCase()).not.toContain(who.email);
  }, 30_000);

  it("had the row stored while the send was being tried, and deletes it afterwards", async () => {
    const who = await member();
    let during = -1;
    const sender = createPasswordResetSender({
      mailer: {
        async sendEmail() {
          during = (await resetRows(who.id)).length;
          throw provablyFailed();
        },
      },
      clock: new ManualClock(),
    });

    expect((await ask(sender, who.id)).outcome).toBe("send_failed");

    expect(during).toBe(1);
    expect(await allRows(who.id)).toEqual([]);
  }, 30_000);

  it("sends again after the pause when the mailer works by then, and leaves a confirmed row", async () => {
    const who = await member();
    let failing = true;
    const clock = new ManualClock();
    const mail = captureMailer();
    const sender = createPasswordResetSender({
      mailer: { async sendEmail(notification: SmtpNotification, options?: { signal?: AbortSignal }) { if (failing) throw provablyFailed(); await mail.mailer.sendEmail(notification, options); } },
      clock,
    });
    expect((await ask(sender, who.id)).outcome).toBe("send_failed");
    failing = false;
    clock.advance(61_000);

    expect((await ask(sender, who.id)).outcome).toBe("sent");

    expect(mail.sent).toHaveLength(1);
    expect(await resetRows(who.id)).toHaveLength(1);
    expect(await confirmedFlags(who.id)).toEqual([true]);
  }, 30_000);

  it("holds back only the account whose send failed, and starts the pause again after a second failure", async () => {
    const a = await member();
    const b = await member();
    const reached: string[] = [];
    const mailer = {
      async sendEmail(notification: SmtpNotification) {
        reached.push(notification.to);
        if (notification.to === a.email) throw provablyFailed();
      },
    };
    const clock = new ManualClock();
    const sender = createPasswordResetSender({ mailer, clock });

    expect((await ask(sender, a.id)).outcome).toBe("send_failed");
    expect((await ask(sender, b.id)).outcome).toBe("sent");
    expect(reached).toEqual([a.email, b.email]);

    clock.advance(61_000);
    expect((await ask(sender, a.id)).outcome).toBe("send_failed");
    expect(reached.filter((to) => to === a.email)).toHaveLength(2);
    clock.advance(10_000);
    expect((await ask(sender, a.id)).outcome).toBe("send_paused");
    expect(reached.filter((to) => to === a.email)).toHaveLength(2);
    clock.advance(51_000);
    expect((await ask(sender, a.id)).outcome).toBe("send_failed");
    expect(reached.filter((to) => to === a.email)).toHaveLength(3);
  }, 30_000);
});

describe("a send nobody can place: neither known to have gone nor to have failed", () => {
  it("keeps the row as written when the server never greets: unconfirmed, 20 minutes, send_unconfirmed, no pause", async () => {
    const who = await member();
    let calls = 0;
    const clock = new ManualClock();
    const sender = createPasswordResetSender({ mailer: { async sendEmail() { calls += 1; throw neverGreets(); } }, clock });

    const first = await ask(sender, who.id);

    expect(first.outcome).toBe("send_unconfirmed");
    expect(first.lines).toHaveLength(1);
    expect(first.lines[0]).toMatch(word("send_unconfirmed"));
    expect(first.lines[0]).toMatch(/setting=mail\b/u);
    const rows = await resetRows(who.id);
    expect(rows).toHaveLength(1);
    expect(Math.abs(rows[0].expiresAt.getTime() - rows[0].createdAt.getTime() - 20 * MINUTE_MS)).toBeLessThan(MINUTE_MS);
    expect(await confirmedFlags(who.id)).toEqual([false]);
    // Not a failure that is known: no 60-second pause, but the live row holds the account.
    const second = await ask(sender, who.id);
    expect(second.outcome).toBe("link_live");
    expect(calls).toBe(1);
  }, 30_000);

  it("keeps the row too when a send fell silent after the data, and the link in that mail works", async () => {
    const who = await member();
    const mail = captureMailer();
    const sender = createPasswordResetSender({
      mailer: {
        async sendEmail(notification: SmtpNotification, options?: { signal?: AbortSignal }) {
          await mail.mailer.sendEmail(notification, options);
          throw maybeDelivered();
        },
      },
    });

    const { outcome } = await ask(sender, who.id);

    expect(outcome).toBe("send_unconfirmed");
    expect(await resetRows(who.id)).toHaveLength(1);
    expect(await confirmedFlags(who.id)).toEqual([false]);
    expect(await linkWorks(mail.lastToken())).toBe(true);
  }, 30_000);

  it("writes one audit row for an unconfirmed send, as for an accepted one, and none for a failed one", async () => {
    const unconfirmed = await member();
    const accepted = await member();
    const failed = await member();
    const clock = new ManualClock();
    const mailer = {
      async sendEmail(notification: SmtpNotification) {
        if (notification.to === unconfirmed.email) throw neverGreets();
        if (notification.to === failed.email) throw provablyFailed();
      },
    };
    const sender = createPasswordResetSender({ mailer, clock });

    await ask(sender, unconfirmed.id);
    await ask(sender, accepted.id);
    await ask(sender, failed.id);

    for (const [who, count] of [[unconfirmed, 1], [accepted, 1], [failed, 0]] as const) {
      const issued = (await linkAudit(who.id)).filter((row) => row.action === "setup_link_issued");
      expect(issued).toHaveLength(count);
      if (count) {
        expect(issued[0].actorUserId).toBeNull();
        expect(issued[0].changes).toEqual({ userId: who.id, purpose: "reset" });
      }
    }
  }, 30_000);

  it("leaves a link of 20 minutes at most when the mail stated 4 hours, and does not count it", async () => {
    const who = await member();
    for (let index = 0; index < 3; index += 1) await seedRow(who.id, "reset", (2 + index * 5) * HOUR_MS, 20 * MINUTE_MS);
    const stated: string[] = [];
    const sender = createPasswordResetSender({
      mailer: { async sendEmail(notification) { stated.push(notification.text); throw neverGreets(); } },
    });

    const { outcome } = await ask(sender, who.id);

    expect(outcome).toBe("send_unconfirmed");
    expect(stated[0]).toMatch(/4 hours/u);
    const fresh = (await resetRows(who.id)).filter((row) => row.createdAt.getTime() > Date.now() - HOUR_MS);
    expect(fresh).toHaveLength(1);
    expect(Math.abs(fresh[0].expiresAt.getTime() - fresh[0].createdAt.getTime() - 20 * MINUTE_MS)).toBeLessThan(MINUTE_MS);
    expect(await farthestAheadMs(who.id)).toBeLessThanOrEqual(20 * MINUTE_MS + 2_000);
  }, 30_000);

  it("mails again at once after an unconfirmed link is spent, and that mail states 20 minutes", async () => {
    const who = await member();
    const mail = captureMailer();
    let failing = true;
    const sender = createPasswordResetSender({
      mailer: {
        async sendEmail(notification: SmtpNotification, options?: { signal?: AbortSignal }) {
          await mail.mailer.sendEmail(notification, options);
          if (failing) throw maybeDelivered();
        },
      },
    });
    const first = await ask(sender, who.id);
    expect(first.outcome).toBe("send_unconfirmed");
    expect(await linkWorks(mail.lastToken())).toBe(true);
    failing = false;

    const second = await ask(sender, who.id);

    expect(second.outcome).toBe("sent");
    expect(mail.sent).toHaveLength(2);
    expect(mail.sent[1].text).toMatch(/20 minutes/u);
  }, 30_000);

  it("holds the account, whoever asks and however often, for 20 minutes at most after the mail server comes back", async () => {
    const who = await member();
    const mail = captureMailer();
    let down = true;
    let calls = 0;
    const sender = createPasswordResetSender({
      mailer: {
        async sendEmail(notification: SmtpNotification, options?: { signal?: AbortSignal }) {
          calls += 1;
          if (down) throw neverGreets();
          await mail.mailer.sendEmail(notification, options);
        },
      },
    });

    for (let round = 1; round <= 4; round += 1) {
      const outage = await ask(sender, who.id);
      expect(outage.outcome).toBe("send_unconfirmed");
      expect(await farthestAheadMs(who.id)).toBeLessThanOrEqual(20 * MINUTE_MS + 2_000);
      // Asked again while that row lives: nothing is sent and nothing is added.
      for (let extra = 0; extra < 3; extra += 1) expect((await ask(sender, who.id)).outcome).toBe("link_live");
      expect(await resetRows(who.id)).toHaveLength(round);
      expect(await farthestAheadMs(who.id)).toBeLessThanOrEqual(20 * MINUTE_MS + 2_000);
      await ageLinks(who.id, 21 * MINUTE_MS);
    }
    expect(calls).toBe(4);
    expect(await confirmedFlags(who.id)).toEqual([false, false, false, false]);
    expect(await farthestAheadMs(who.id)).toBe(0);

    // The mail server recovers. The next ask, with the last row expired, sends at once, for 20 minutes.
    down = false;
    const recovered = await ask(sender, who.id);

    expect(recovered.outcome).toBe("sent");
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0].text).toMatch(/20 minutes/u);
    expect(mail.sent[0].text).not.toMatch(/4 hours/u);
    expect(await farthestAheadMs(who.id)).toBeLessThanOrEqual(20 * MINUTE_MS + 2_000);
    expect(await confirmedFlags(who.id)).toEqual([false, false, false, false, true]);
    const rows = await resetRows(who.id);
    const newest = rows[rows.length - 1];
    expect(Math.abs(newest.expiresAt.getTime() - newest.createdAt.getTime() - 20 * MINUTE_MS)).toBeLessThan(MINUTE_MS);
    expect(await linkWorks(mail.lastToken())).toBe(true);
  }, 60_000);

  it("keeps the address, its local part, the account id, the link and any network address out of the log", async () => {
    const who = await member();
    const stated: SmtpNotification[] = [];
    const sender = createPasswordResetSender({
      mailer: { async sendEmail(notification) { stated.push(notification); throw neverGreets(); } },
    });

    const answer = await ask(sender, who.id);

    expect(answer.outcome).toBe("send_unconfirmed");
    const everything = logged.join("\n").toLowerCase();
    for (const secret of [who.email, who.email.split("@")[0], who.id, tokenIn(stated[0])]) {
      expect(everything).not.toContain(secret.toLowerCase());
    }
    expect(everything).not.toMatch(/\b\d{1,3}(\.\d{1,3}){3}\b/u);
    /* An IPv6 address has at least seven colons, or "::"; the log's own time (20:41:14) has two. */
    expect(everything).not.toMatch(/(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,7}::?[0-9a-f]{0,4}(?![0-9a-z:])/u);
  }, 30_000);
});

describe("what a request leaves behind", () => {
  it("keeps the address, its local part, the account id and the link out of the log for sent and link_live", async () => {
    const who = await member();
    const mail = captureMailer();
    const sender = createPasswordResetSender({ mailer: mail.mailer });

    const sentAnswer = await ask(sender, who.id);
    const liveAnswer = await ask(sender, who.id);

    expect(sentAnswer.outcome).toBe("sent");
    expect(liveAnswer.outcome).toBe("link_live");
    const everything = logged.join("\n").toLowerCase();
    for (const secret of [who.email, who.email.split("@")[0], who.id, mail.lastToken()]) {
      expect(everything).not.toContain(secret.toLowerCase());
    }
  }, 30_000);

  it("writes one auth.reset line in all for 20 calls that alternate sent, link_live and not_eligible", async () => {
    const who = await member();
    const gone = await member();
    await getDb().update(users).set({ disabledAt: new Date() }).where(eq(users.id, gone.id));
    const mail = captureMailer();
    const sender = createPasswordResetSender({ mailer: mail.mailer });
    const outcomes: PasswordResetOutcome[] = [];
    resetLoggerForTests();
    const before = logged.length;

    for (let call = 0; call < 20; call += 1) {
      if (call % 3 === 0) await ageLinks(who.id, 5 * HOUR_MS);
      outcomes.push(await sender.handle(call % 3 === 2 ? gone.id : who.id));
    }

    expect(new Set(outcomes)).toEqual(new Set(["sent", "link_live", "not_eligible"]));
    expect(logged.slice(before).filter((line) => line.includes("auth.reset"))).toHaveLength(1);
  }, 30_000);
});

describe("the limits on one turn, run on the sender's own clock", () => {
  it("cuts a send off at 60 seconds and fires the signal it gave the mailer; the row stays unconfirmed and its token works", async () => {
    const who = await member();
    const mail = captureMailer();
    const clock = new ManualClock();
    const sender = createPasswordResetSender({
      mailer: {
        async sendEmail(notification: SmtpNotification, options?: { signal?: AbortSignal }) {
          await mail.mailer.sendEmail(notification, options);
          await new Promise<never>(() => {});
        },
      },
      clock,
    });

    const turn = ask(sender, who.id);
    await until("the mail has gone and the send is silent", () => mail.sent.length === 1);
    const signal = mail.signals[0];
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal?.aborted).toBe(false);
    clock.advance(SEND_LIMIT_MS - 1);
    expect(signal?.aborted).toBe(false);
    expect(await confirmedFlags(who.id)).toEqual([false]);
    clock.advance(1);
    const answer = await turn;

    expect(signal?.aborted).toBe(true);
    expect(answer.outcome).toBe("send_unconfirmed");
    expect(answer.lines).toHaveLength(1);
    expect(answer.lines[0]).toMatch(word("send_unconfirmed"));
    expect(await resetRows(who.id)).toHaveLength(1);
    expect(await confirmedFlags(who.id)).toEqual([false]);
    expect(await linkWorks(mail.lastToken())).toBe(true);
  }, 30_000);

  it("starts no pause after a cut-off send: the account is held only by its live row, and asked again after it expires it is mailed", async () => {
    const who = await member();
    const mail = captureMailer();
    const clock = new ManualClock();
    let hang = true;
    const sender = createPasswordResetSender({
      mailer: {
        async sendEmail(notification: SmtpNotification, options?: { signal?: AbortSignal }) {
          await mail.mailer.sendEmail(notification, options);
          if (hang) await new Promise<never>(() => {});
        },
      },
      clock,
    });
    const turn = ask(sender, who.id);
    await until("the mail has gone", () => mail.sent.length === 1);
    clock.advance(SEND_LIMIT_MS);
    expect((await turn).outcome).toBe("send_unconfirmed");
    hang = false;
    await ageLinks(who.id, 21 * MINUTE_MS);

    const next = await ask(sender, who.id);

    expect(next.outcome).toBe("sent");
    expect(mail.sent).toHaveLength(2);
  }, 30_000);

  it("takes back the limit when a send ends before it: the clock holds no timer afterwards", async () => {
    const who = await member();
    const mail = captureMailer();
    const clock = new ManualClock();
    const sender = createPasswordResetSender({ mailer: mail.mailer, clock });

    expect((await ask(sender, who.id)).outcome).toBe("sent");

    expect(clock.running).toBe(0);
    expect(mail.signals[0]?.aborted).toBe(false);
  }, 30_000);

  it("ends the turn with database_slow when the write waits 5 seconds, sends no mail and leaves no row", async () => {
    const who = await member();
    const mail = captureMailer();
    const clock = new ManualClock();
    const sender = createPasswordResetSender({ mailer: mail.mailer, clock });
    const lock = holdUserLock(who.id);
    try {
      await lock.taken;
      const turn = ask(sender, who.id);
      await until("the write is waiting on the lock", async () => (await lockWaiters()) > 0);
      clock.advance(DATABASE_STEP_LIMIT_MS);
      const answer = await turn;

      expect(answer.outcome).toBe("database_slow");
      expect(answer.lines).toHaveLength(1);
      expect(answer.lines[0]).toMatch(word("database_slow"));
      expect(mail.sent).toEqual([]);
      expect(await allRows(who.id)).toEqual([]);
    } finally {
      lock.release();
      await lock.done;
    }
  }, 30_000);

  it("ends the turn with database_slow when the first read waits 5 seconds, and sends no mail", async () => {
    const who = await member();
    const mail = captureMailer();
    const clock = new ManualClock();
    const sender = createPasswordResetSender({ mailer: mail.mailer, clock });
    const lock = holdUsersTable();
    try {
      await lock.taken;
      const turn = ask(sender, who.id);
      await until("the read is waiting on the table", async () => (await lockWaiters()) > 0);
      clock.advance(DATABASE_STEP_LIMIT_MS);
      const answer = await turn;

      expect(answer.outcome).toBe("database_slow");
      expect(answer.lines[0]).toMatch(word("database_slow"));
      expect(mail.sent).toEqual([]);
      expect(await allRows(who.id)).toEqual([]);
    } finally {
      lock.release();
      await lock.done;
    }
  }, 30_000);

  it("ends the turn with database_slow when the mark after an accepted send waits 5 seconds, and the row stays unconfirmed", async () => {
    const who = await member();
    const mail = captureMailer();
    const clock = new ManualClock();
    let lock: ReturnType<typeof holdRowLock> | undefined;
    const sender = createPasswordResetSender({
      mailer: {
        async sendEmail(notification: SmtpNotification, options?: { signal?: AbortSignal }) {
          await mail.mailer.sendEmail(notification, options);
          // The row is written by now: hold it, so that marking it waits.
          lock = holdRowLock(who.id);
          await lock.taken;
        },
      },
      clock,
    });
    try {
      const turn = ask(sender, who.id);
      await until("the mark is waiting on the row", async () => (await lockWaiters()) > 0, { unless: turn });
      clock.advance(DATABASE_STEP_LIMIT_MS);
      const answer = await turn;

      expect(answer.outcome).toBe("database_slow");
      expect(answer.lines).toHaveLength(1);
      expect(answer.lines[0]).toMatch(word("database_slow"));
      expect(mail.sent).toHaveLength(1);
      expect(await resetRows(who.id)).toHaveLength(1);
      expect(await confirmedFlags(who.id)).toEqual([false]);
    } finally {
      lock?.release();
      await lock?.done;
    }
  }, 30_000);

  it("never lets a turn outlast 80 seconds of the sender's clock: a send that never answers", async () => {
    const who = await member();
    const mail = captureMailer();
    const clock = new ManualClock();
    const sender = createPasswordResetSender({
      mailer: {
        async sendEmail(notification: SmtpNotification, options?: { signal?: AbortSignal }) {
          await mail.mailer.sendEmail(notification, options);
          await new Promise<never>(() => {});
        },
      },
      clock,
    });
    const turn = ask(sender, who.id);
    await until("the send is silent", () => mail.sent.length === 1);

    const elapsed = await injectedTimeUntilEnded(clock, turn, 90_000);

    expect(elapsed).toBeLessThanOrEqual(80_000);
    expect((await turn).outcome).toBe("send_unconfirmed");
  }, 30_000);

  it("never lets a turn outlast 80 seconds of the sender's clock: an accepted send whose mark never answers", async () => {
    const who = await member();
    const mail = captureMailer();
    const clock = new ManualClock();
    let lock: ReturnType<typeof holdRowLock> | undefined;
    const sender = createPasswordResetSender({
      mailer: {
        async sendEmail(notification: SmtpNotification, options?: { signal?: AbortSignal }) {
          await mail.mailer.sendEmail(notification, options);
          lock = holdRowLock(who.id);
          await lock.taken;
        },
      },
      clock,
    });
    try {
      const turn = ask(sender, who.id);
      await until("the mark is waiting on the row", async () => (await lockWaiters()) > 0, { unless: turn });

      const elapsed = await injectedTimeUntilEnded(clock, turn, 90_000);

      expect(elapsed).toBeLessThanOrEqual(80_000);
      expect((await turn).outcome).toBe("database_slow");
    } finally {
      lock?.release();
      await lock?.done;
    }
  }, 30_000);

  it("logs no address, no user id and no network address for a slow database", async () => {
    const who = await member();
    const mail = captureMailer();
    const clock = new ManualClock();
    const sender = createPasswordResetSender({ mailer: mail.mailer, clock });
    const lock = holdUserLock(who.id);
    try {
      await lock.taken;
      const turn = ask(sender, who.id);
      await until("the write is waiting on the lock", async () => (await lockWaiters()) > 0);
      clock.advance(DATABASE_STEP_LIMIT_MS);
      await turn;
    } finally {
      lock.release();
      await lock.done;
    }
    const everything = logged.join("\n").toLowerCase();
    for (const secret of [who.email, who.email.split("@")[0], who.id]) {
      expect(everything).not.toContain(secret.toLowerCase());
    }
    expect(everything).not.toMatch(/\b\d{1,3}(\.\d{1,3}){3}\b/u);
  }, 30_000);
});
