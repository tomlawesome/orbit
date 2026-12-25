import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db";
import { auditLog, credentialSetupTokens, externalIdentities, localCredentials, users } from "@/db/schema";
import { hashPassword } from "@/lib/auth/password";
import { resetLoggerForTests } from "@/lib/logger";
import {
  consumeSetupToken,
  createLocalUser,
  mintSetupToken,
  persistSetupToken,
} from "@/server/local-credentials";
import { createPasswordResetWorker, type PasswordResetOutcome } from "@/server/local-credentials/reset-request";
import type { SmtpNotification } from "@/server/notification-worker";
import { useCheapPasswordHashing } from "./support/cheap-password-hashing";
import { cleanupIntegrationEnvironment, createIntegrationFixture } from "./support/fixtures";

/**
 * THE WORKER BEHIND THE FORGOTTEN-PASSWORD FORM (#2172, ADR-0053 §2, §3, §4,
 * §7 and §9, build step 3).
 *
 * `handle(typedAddress)` is what the route's queue calls with one typed
 * address. It looks the account up, decides whether to mail, sends first and
 * writes the `reset` row second, and says what it did in one bounded word,
 * which it also logs as `auth.reset` with nothing else.
 *
 * Every link used here is read out of the mail, because that is the only
 * place a link exists. A row's age is moved in the database; nothing here
 * waits and no clock is faked, apart from the `now` the worker is handed for
 * its 60-second pause after a failed send.
 *
 * Whether an administrator may use this form is open with the owner, so every
 * account below is an ordinary member.
 */

useCheapPasswordHashing();

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const OLD_PASSWORD = "a-password-set-earlier";
const NEW_PASSWORD = "a-freshly-chosen-password";
const CLOCK_START = 1_800_000_000_000;
/** When this file began: seeded rows are placed back from here, never from a clock read per row. */
const FILE_START = Date.now();

let adminId: string;
let cleanupFixture: () => Promise<void>;

beforeAll(async () => {
  const fixture = await createIntegrationFixture("reset-worker");
  adminId = (await fixture.session("admin")).userId;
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

afterEach(() => {
  spies.forEach((spy) => spy.mockRestore());
});

function word(outcome: string): RegExp {
  return new RegExp(`(?<![\\w])${outcome}(?![\\w])`, "u");
}

/**
 * One request, with the logger's repeat suppression cleared first so that the
 * line a call writes is its own and not a quiet repeat of the call before.
 */
async function ask(
  worker: { handle(typed: string): Promise<PasswordResetOutcome> },
  typed: string,
): Promise<{ outcome: PasswordResetOutcome; lines: string[] }> {
  resetLoggerForTests();
  const before = logged.length;
  const outcome = await worker.handle(typed);
  return { outcome, lines: logged.slice(before).filter((line) => line.includes("auth.reset")) };
}

/* ----------------------------------------------------------------- mail */

/** Captures every mail instead of sending it; the link exists in the mail and nowhere else. */
function captureMailer() {
  const sent: SmtpNotification[] = [];
  return {
    sent,
    mailer: { async sendEmail(notification: SmtpNotification) { sent.push(notification); } },
    lastToken(): string {
      const last = sent.at(-1);
      if (!last) throw new Error("No mail was sent");
      const link = /https?:\/\/\S*\/setup\/([^\s<>"]+)/u.exec(last.text);
      if (!link) throw new Error("The mail carried no link");
      return decodeURIComponent(link[1]);
    },
  };
}

/** A send the provider answered with a number: provably not delivered. */
function provablyFailed(): Error {
  return Object.assign(new Error("mailbox unavailable"), { responseCode: 550, code: "EENVELOPE" });
}

/** A send that went silent after the data: it may well have arrived. */
function maybeDelivered(): Error {
  return Object.assign(new Error("socket timed out"), { code: "ETIMEDOUT", command: "CONN" });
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
    .where(and(eq(credentialSetupTokens.userId, userId), eq(credentialSetupTokens.purpose, "reset")));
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

/* ---------------------------------------------------------------- cases */

describe("an eligible account asking to reset a forgotten password", () => {
  it("is mailed exactly one link, and one 20-minute reset row with no creator is written", async () => {
    const who = await member();
    const mail = captureMailer();
    const worker = createPasswordResetWorker({ mailer: mail.mailer });

    const { outcome, lines } = await ask(worker, who.email);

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
    expect(await linkWorks(mail.lastToken())).toBe(true);
  }, 30_000);

  it("is found by an address typed with capitals and spaces round it", async () => {
    const who = await member();
    const mail = captureMailer();
    const worker = createPasswordResetWorker({ mailer: mail.mailer });

    const { outcome } = await ask(worker, `   ${who.email.toUpperCase()}  `);

    expect(outcome).toBe("sent");
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0].to).toBe(who.email);
    expect(await resetRows(who.id)).toHaveLength(1);
  }, 30_000);

  it("records the link as issued for the reset purpose, with no actor, and nothing else in the audit log", async () => {
    const who = await member();
    const mail = captureMailer();
    const worker = createPasswordResetWorker({ mailer: mail.mailer });

    await ask(worker, who.email);

    const issued = (await linkAudit(who.id)).filter((row) => row.action === "setup_link_issued");
    expect(issued).toHaveLength(1);
    expect(issued[0].actorUserId).toBeNull();
    expect(issued[0].changes).toEqual({ userId: who.id, purpose: "reset" });
    expect(JSON.stringify(await linkAudit(who.id))).not.toContain(mail.lastToken());
  }, 30_000);

  it("is sent nothing more while the first link is live, and the first link still works", async () => {
    const who = await member();
    const mail = captureMailer();
    const worker = createPasswordResetWorker({ mailer: mail.mailer });
    await ask(worker, who.email);
    const first = mail.lastToken();

    const again = await ask(worker, who.email);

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
    const worker = createPasswordResetWorker({ mailer: mail.mailer });
    await ask(worker, who.email);
    const first = mail.lastToken();
    await ageLinks(who.id, 21 * MINUTE_MS);

    const again = await ask(worker, who.email);

    expect(again.outcome).toBe("sent");
    expect(mail.sent).toHaveLength(2);
    expect(await resetRows(who.id)).toHaveLength(2);
    expect(mail.lastToken()).not.toBe(first);
  }, 30_000);

  it("gets 20 minutes for each of the first 3 links in a day, then 4 hours from the 4th, in the row and in the mail", async () => {
    const who = await member();
    const mail = captureMailer();
    const worker = createPasswordResetWorker({ mailer: mail.mailer });
    for (let round = 1; round <= 3; round += 1) {
      expect((await ask(worker, who.email)).outcome).toBe("sent");
      await ageLinks(who.id, 21 * MINUTE_MS);
    }
    expect(mail.sent.every((sent) => /20 minutes/u.test(sent.text))).toBe(true);

    expect((await ask(worker, who.email)).outcome).toBe("sent");

    expect(mail.sent).toHaveLength(4);
    expect(mail.sent[3].text).toMatch(/4 hours/u);
    expect(mail.sent[3].text).not.toMatch(/20 minutes/u);
    const rows = [...(await resetRows(who.id))].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    expect(rows).toHaveLength(4);
    const fourth = rows[3];
    expect(Math.abs(fourth.expiresAt.getTime() - fourth.createdAt.getTime() - 4 * HOUR_MS)).toBeLessThan(MINUTE_MS);
  }, 30_000);

  it("is sent nothing for a 10th request in the day while the 9th link is live", async () => {
    const who = await member();
    // Eight earlier links in the last day, all spent or expired: 3 short ones and 5 long ones.
    for (let index = 0; index < 3; index += 1) await seedRow(who.id, "reset", (3 + index) * HOUR_MS, 20 * MINUTE_MS);
    for (let index = 0; index < 5; index += 1) await seedRow(who.id, "reset", (8 + index * 2) * HOUR_MS, 4 * HOUR_MS);
    const mail = captureMailer();
    const worker = createPasswordResetWorker({ mailer: mail.mailer });

    expect((await ask(worker, who.email)).outcome).toBe("sent");
    expect(mail.sent[0].text).toMatch(/4 hours/u);
    const tenth = await ask(worker, who.email);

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
    const worker = createPasswordResetWorker({ mailer: mail.mailer });

    expect((await ask(worker, who.email)).outcome).toBe("sent");

    expect(mail.sent[0].text).toMatch(/20 minutes/u);
    const rows = (await resetRows(who.id)).filter((row) => row.createdAt.getTime() > Date.now() - HOUR_MS);
    expect(rows).toHaveLength(1);
    expect(Math.abs(rows[0].expiresAt.getTime() - rows[0].createdAt.getTime() - 20 * MINUTE_MS)).toBeLessThan(MINUTE_MS);
  }, 30_000);

  it("counts three reset rows from the last 24 hours, so the next link lasts 4 hours", async () => {
    const who = await member();
    for (let index = 0; index < 3; index += 1) await seedRow(who.id, "reset", (2 + index * 5) * HOUR_MS, 20 * MINUTE_MS);
    const mail = captureMailer();
    const worker = createPasswordResetWorker({ mailer: mail.mailer });

    expect((await ask(worker, who.email)).outcome).toBe("sent");

    expect(mail.sent[0].text).toMatch(/4 hours/u);
  }, 30_000);
});

describe("an address that is not to be mailed", () => {
  type Setup = () => Promise<{ typed: string; userId: string | null }>;

  const cases: Array<[string, Setup]> = [
    ["an address no account has", async () => ({ typed: `nobody-${randomUUID().slice(0, 8)}@example.org`, userId: null })],
    ["a disabled account", async () => {
      const who = await member();
      await getDb().update(users).set({ disabledAt: new Date() }).where(eq(users.id, who.id));
      return { typed: who.email, userId: who.id };
    }],
    ["a provider-only account", async () => {
      const who = await member({ password: false });
      await getDb().insert(externalIdentities).values({
        userId: who.id,
        issuer: "https://idp.example.org",
        subject: randomUUID(),
      });
      return { typed: who.email, userId: who.id };
    }],
    ["an account that has never had a password", async () => {
      const who = await member({ password: false });
      return { typed: who.email, userId: who.id };
    }],
    ["an account whose password was removed", async () => {
      const who = await member();
      await getDb().delete(localCredentials).where(eq(localCredentials.userId, who.id));
      return { typed: who.email, userId: who.id };
    }],
  ];

  it.each(cases)("%s: no mail, no row, no audit row, and one shared log word without the address or an id", async (_label, setup) => {
    const { typed, userId } = await setup();
    const mail = captureMailer();
    const worker = createPasswordResetWorker({ mailer: mail.mailer });
    const rowsBefore = userId ? (await allRows(userId)).length : 0;
    const auditBefore = userId ? (await linkAudit(userId)).length : 0;

    const { outcome, lines } = await ask(worker, typed);

    expect(outcome).toBe("not_eligible");
    expect(mail.sent).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(word("not_eligible"));
    if (userId) {
      expect((await allRows(userId)).length).toBe(rowsBefore);
      expect((await linkAudit(userId)).length).toBe(auditBefore);
      expect(logged.join("\n")).not.toContain(userId);
    }
    expect(logged.join("\n").toLowerCase()).not.toContain(typed.toLowerCase());
    expect(logged.join("\n").toLowerCase()).not.toContain(typed.split("@")[0].toLowerCase());
  }, 30_000);

  it.each(["", "   ", "not an address", "a@", "@example.org", `${"x".repeat(400)}@example.org`])(
    "is stopped without rejecting for the malformed text %j, with no mail and one log line",
    async (typed) => {
      const mail = captureMailer();
      const worker = createPasswordResetWorker({ mailer: mail.mailer });

      const { outcome, lines } = await ask(worker, typed);

      expect(outcome).not.toBe("sent");
      expect(mail.sent).toEqual([]);
      expect(lines).toHaveLength(1);
      if (typed.trim()) expect(logged.join("\n")).not.toContain(typed.trim());
    },
    30_000,
  );

  it("is stopped when this Orbit has no mail, with its own word, no row and no audit row", async () => {
    const who = await member();
    const worker = createPasswordResetWorker({ mailer: null });

    const { outcome, lines } = await ask(worker, who.email);

    expect(outcome).toBe("mail_not_configured");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(word("mail_not_configured"));
    expect(await allRows(who.id)).toEqual([]);
    expect(await linkAudit(who.id)).toEqual([]);
    expect(logged.join("\n")).not.toContain(who.id);
    expect(logged.join("\n").toLowerCase()).not.toContain(who.email);
  }, 30_000);
});

describe("a link an administrator already issued", () => {
  it("is left alone: no reset mail and the recovery link still works", async () => {
    const who = await member();
    const recovery = mintSetupToken("recovery");
    await persistSetupToken(who.id, recovery, adminId);
    const mail = captureMailer();
    const worker = createPasswordResetWorker({ mailer: mail.mailer });
    const auditBefore = (await linkAudit(who.id)).length;

    const { outcome, lines } = await ask(worker, who.email);

    expect(outcome).toBe("link_live");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(word("link_live"));
    expect(mail.sent).toEqual([]);
    expect(await resetRows(who.id)).toEqual([]);
    expect((await linkAudit(who.id)).length).toBe(auditBefore);
    expect(await linkWorks(recovery.token)).toBe(true);
  }, 30_000);

  it("written while the reset mail is being sent stays live, and the reset link in that mail does not work", async () => {
    const who = await member();
    const adminLink = mintSetupToken("recovery");
    const sent: SmtpNotification[] = [];
    const worker = createPasswordResetWorker({
      mailer: {
        async sendEmail(notification) {
          sent.push(notification);
          await persistSetupToken(who.id, adminLink, adminId);
        },
      },
    });

    await ask(worker, who.email);

    const link = /https?:\/\/\S*\/setup\/([^\s<>"]+)/u.exec(sent[0].text);
    expect(link).not.toBeNull();
    expect(await linkWorks(decodeURIComponent(link![1]))).toBe(false);
    expect(await linkWorks(adminLink.token)).toBe(true);
  }, 30_000);
});

describe("an address changed while the reset mail is being sent", () => {
  it("makes the link in that mail useless, and handle() does not reject", async () => {
    const who = await member();
    const sent: SmtpNotification[] = [];
    const worker = createPasswordResetWorker({
      mailer: {
        async sendEmail(notification) {
          sent.push(notification);
          await getDb().update(users).set({ emailIndex: `changed-${randomUUID()}` }).where(eq(users.id, who.id));
        },
      },
    });

    await expect(worker.handle(who.email)).resolves.toBeTypeOf("string");

    const link = /https?:\/\/\S*\/setup\/([^\s<>"]+)/u.exec(sent[0].text);
    expect(link).not.toBeNull();
    expect(await linkWorks(decodeURIComponent(link![1]))).toBe(false);
  }, 30_000);
});

describe("a send that fails", () => {
  it("writes no row and no audit row when it provably failed, and holds the account for 60 seconds", async () => {
    const who = await member();
    let calls = 0;
    const mailer = { async sendEmail() { calls += 1; throw provablyFailed(); } };
    let now = CLOCK_START;
    const worker = createPasswordResetWorker({ mailer, now: () => now });

    const failed = await ask(worker, who.email);

    expect(failed.outcome).toBe("send_failed");
    expect(failed.lines).toHaveLength(1);
    expect(failed.lines[0]).toMatch(word("send_failed"));
    expect(calls).toBe(1);
    expect(await allRows(who.id)).toEqual([]);
    expect(await linkAudit(who.id)).toEqual([]);

    now += 10_000;
    const paused = await ask(worker, who.email);
    expect(paused.outcome).toBe("send_paused");
    expect(paused.lines).toHaveLength(1);
    expect(paused.lines[0]).toMatch(word("send_paused"));
    expect(calls).toBe(1);
    expect(await allRows(who.id)).toEqual([]);
    expect(await linkAudit(who.id)).toEqual([]);

    now += 51_000;
    const retried = await ask(worker, who.email);
    expect(retried.outcome).toBe("send_failed");
    expect(calls).toBe(2);
    expect(logged.join("\n")).not.toContain(who.id);
    expect(logged.join("\n").toLowerCase()).not.toContain(who.email);
  }, 30_000);

  it("sends again after the pause when the mailer works by then, and writes the row", async () => {
    const who = await member();
    let failing = true;
    let now = CLOCK_START;
    const mail = captureMailer();
    const worker = createPasswordResetWorker({
      mailer: { async sendEmail(notification) { if (failing) throw provablyFailed(); await mail.mailer.sendEmail(notification); } },
      now: () => now,
    });
    expect((await ask(worker, who.email)).outcome).toBe("send_failed");
    failing = false;
    now += 61_000;

    expect((await ask(worker, who.email)).outcome).toBe("sent");

    expect(mail.sent).toHaveLength(1);
    expect(await resetRows(who.id)).toHaveLength(1);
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
    let now = CLOCK_START;
    const worker = createPasswordResetWorker({ mailer, now: () => now });

    expect((await ask(worker, a.email)).outcome).toBe("send_failed");
    expect((await ask(worker, b.email)).outcome).toBe("sent");
    expect(reached).toEqual([a.email, b.email]);

    now += 61_000;
    expect((await ask(worker, a.email)).outcome).toBe("send_failed");
    expect(reached.filter((to) => to === a.email)).toHaveLength(2);
    now += 10_000;
    expect((await ask(worker, a.email)).outcome).toBe("send_paused");
    expect(reached.filter((to) => to === a.email)).toHaveLength(2);
    now += 51_000;
    expect((await ask(worker, a.email)).outcome).toBe("send_failed");
    expect(reached.filter((to) => to === a.email)).toHaveLength(3);
  }, 30_000);

  it("writes the row when the send may have been delivered, so the link in that mail works", async () => {
    const who = await member();
    const mail = captureMailer();
    const worker = createPasswordResetWorker({
      mailer: {
        async sendEmail(notification) {
          await mail.mailer.sendEmail(notification);
          throw maybeDelivered();
        },
      },
    });

    await expect(worker.handle(who.email)).resolves.toBeTypeOf("string");

    expect(mail.sent).toHaveLength(1);
    expect(await resetRows(who.id)).toHaveLength(1);
    expect(await linkWorks(mail.lastToken())).toBe(true);
  }, 30_000);
});

describe("what a request leaves behind, and what a failed write does", () => {
  it("answers sent for a send that may have been delivered, starts no pause, and mails again at once after the link is spent", async () => {
    const who = await member();
    const mail = captureMailer();
    let failing = true;
    const now = CLOCK_START;
    const worker = createPasswordResetWorker({
      mailer: {
        async sendEmail(notification) {
          await mail.mailer.sendEmail(notification);
          if (failing) throw maybeDelivered();
        },
      },
      now: () => now,
    });

    const first = await ask(worker, who.email);

    expect(first.outcome).toBe("sent");
    expect(first.lines).toHaveLength(1);
    expect(first.lines[0]).toMatch(word("sent"));
    expect(await linkWorks(mail.lastToken())).toBe(true);
    failing = false;

    const second = await ask(worker, who.email);

    expect(second.outcome).toBe("sent");
    expect(mail.sent).toHaveLength(2);
  }, 30_000);

  it("keeps the address, its local part, the account id and the link out of the log for sent and link_live", async () => {
    const who = await member();
    const mail = captureMailer();
    const worker = createPasswordResetWorker({ mailer: mail.mailer });

    const sentAnswer = await ask(worker, who.email);
    const liveAnswer = await ask(worker, who.email);

    expect(sentAnswer.outcome).toBe("sent");
    expect(liveAnswer.outcome).toBe("link_live");
    const everything = logged.join("\n").toLowerCase();
    for (const secret of [who.email, who.email.split("@")[0], who.id, mail.lastToken()]) {
      expect(everything).not.toContain(secret.toLowerCase());
    }
  }, 30_000);

  it("writes one auth.reset line in all for 20 calls that alternate sent, link_live and not_eligible", async () => {
    const who = await member();
    const mail = captureMailer();
    const worker = createPasswordResetWorker({ mailer: mail.mailer });
    const outcomes: PasswordResetOutcome[] = [];
    resetLoggerForTests();
    const before = logged.length;

    for (let call = 0; call < 20; call += 1) {
      if (call % 3 === 0) await ageLinks(who.id, 5 * HOUR_MS);
      const typed = call % 3 === 2 ? `nobody-${randomUUID().slice(0, 8)}@example.org` : who.email;
      outcomes.push(await worker.handle(typed));
    }

    expect(new Set(outcomes)).toEqual(new Set(["sent", "link_live", "not_eligible"]));
    expect(logged.slice(before).filter((line) => line.includes("auth.reset"))).toHaveLength(1);
  }, 30_000);

  it("answers send_failed and starts the pause when the mail went out but its row cannot be written", async () => {
    const who = await member();
    const mail = captureMailer();
    let now = CLOCK_START;
    const worker = createPasswordResetWorker({ mailer: mail.mailer, now: () => now });
    // A trigger that refuses a new link row for this one account, and for no other.
    const refuse = `reset_refuse_${who.id.replaceAll("-", "")}`;
    await getDb().execute(sql.raw(`
      CREATE FUNCTION ${refuse}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'the link row cannot be written (test)'; END $$`));
    await getDb().execute(sql.raw(`
      CREATE TRIGGER ${refuse} BEFORE INSERT ON credential_setup_tokens
      FOR EACH ROW WHEN (NEW.user_id = '${who.id}') EXECUTE FUNCTION ${refuse}()`));
    const undo = async () => {
      await getDb().execute(sql.raw(`DROP TRIGGER IF EXISTS ${refuse} ON credential_setup_tokens`));
      await getDb().execute(sql.raw(`DROP FUNCTION IF EXISTS ${refuse}()`));
    };
    try {
      const failed = await ask(worker, who.email);
      expect(failed.outcome).toBe("send_failed");
      expect(failed.lines).toHaveLength(1);
      expect(failed.lines[0]).toMatch(word("send_failed"));
      expect(mail.sent).toHaveLength(1);
      expect(await allRows(who.id)).toEqual([]);

      const paused = await ask(worker, who.email);
      expect(paused.outcome).toBe("send_paused");
      expect(mail.sent).toHaveLength(1);
    } finally {
      await undo();
    }

    now += 61_000;
    const later = await ask(worker, who.email);

    expect(later.outcome).toBe("sent");
    expect(mail.sent).toHaveLength(2);
    expect(await resetRows(who.id)).toHaveLength(1);
  }, 30_000);
});
