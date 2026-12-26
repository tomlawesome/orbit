import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db";
import { credentialSetupTokens, localCredentials } from "@/db/schema";
import { hashPassword } from "@/lib/auth/password";
import { resetLoggerForTests } from "@/lib/logger";
import { consumeSetupToken, createLocalUser, findAccountByEmail } from "@/server/local-credentials";
import { createPasswordResetPipeline } from "@/server/local-credentials/reset-pipeline";
import type { ResetClock } from "@/server/local-credentials/reset-request";
import type { SmtpNotification } from "@/server/notification-worker";
import { nextTurn, until } from "../../scripts/test-wait.mjs";
import { useCheapPasswordHashing } from "./support/cheap-password-hashing";
import { cleanupIntegrationEnvironment, createIntegrationFixture } from "./support/fixtures";

/**
 * THE PIPELINE ON A REAL DATABASE, WITHOUT THE ROUTE (#2172, ADR-0053 section
 * 2, section 4, section 9, build steps 3 and 4, as revised 2026-12-25).
 *
 * The unit file `reset-pipeline.test.ts` tries the intake, the share and the
 * order with stubs. What needs the real lookup and the real send stage lives
 * here: a flood of made-up addresses next to a real one, how an address is
 * typed, two sends at a time and their cut-offs, a mail that keeps failing,
 * and shutdown with a send in progress. The mailer is the test's and the only
 * clock is the one the test moves by hand.
 *
 * Whether an administrator may use this form is open with the owner, so every
 * account below is an ordinary member.
 */

useCheapPasswordHashing();

const SHARE = 8;
const SEND_LIMIT_MS = 60_000;
const OLD_PASSWORD = "a-password-set-earlier";
const NEW_PASSWORD = "a-freshly-chosen-password";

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

let adminId: string;
let cleanupFixture: () => Promise<void>;

beforeAll(async () => {
  const fixture = await createIntegrationFixture("reset-pipeline");
  adminId = (await fixture.session("admin")).userId;
  cleanupFixture = () => fixture.cleanup();
});

afterAll(async () => {
  await cleanupFixture();
  await cleanupIntegrationEnvironment();
});

let logged: string[] = [];
let spies: Array<ReturnType<typeof vi.spyOn>> = [];
let clock: ManualClock;
let started: Array<{ readonly intake: number; readonly sends: number; stop(): Promise<void> }> = [];

beforeEach(() => {
  resetLoggerForTests();
  logged = [];
  clock = new ManualClock();
  started = [];
  const record = (...args: unknown[]) => { logged.push(args.map((arg) => String(arg)).join(" ")); };
  spies = [
    vi.spyOn(console, "log").mockImplementation(record),
    vi.spyOn(console, "warn").mockImplementation(record),
    vi.spyOn(console, "error").mockImplementation(record),
  ];
});

afterEach(async () => {
  /* A send is not waited for when a pipeline stops, so let each one finish, by moving the clock past its limit, before the next test reads the log. */
  for (const pipeline of started) {
    await until("the sends have finished", () => {
      clock.advance(SEND_LIMIT_MS);
      return pipeline.sends === 0;
    });
  }
  for (const pipeline of started) await pipeline.stop();
  spies.forEach((spy) => spy.mockRestore());
});

type Options = NonNullable<Parameters<typeof createPasswordResetPipeline>[0]>;

function pipelineOf(options: Options) {
  const pipeline = createPasswordResetPipeline({ clock, ...options });
  started.push(pipeline);
  return pipeline;
}

const linesWith = (word: string) =>
  logged.filter((line) => line.includes("auth.reset") && new RegExp(`(?<![\\w])${word}(?![\\w])`, "u").test(line));

const idle = (pipeline: { intake: number; sends: number }) => pipeline.intake === 0 && pipeline.sends === 0;

/* ----------------------------------------------------------------- mail */

/**
 * Captures every mail. `behaviour` says what a send then does: answer at once,
 * go silent after the data (the cut-off comes from the clock), or refuse.
 */
function captureMailer(behaviour: (to: string) => "answer" | "silent" | "refuse" = () => "answer") {
  const sent: SmtpNotification[] = [];
  return {
    sent,
    mailer: {
      async sendEmail(notification: SmtpNotification) {
        sent.push(notification);
        const what = behaviour(notification.to);
        if (what === "silent") await new Promise<never>(() => {});
        if (what === "refuse") {
          throw Object.assign(new Error("mailbox unavailable"), { responseCode: 550, code: "EENVELOPE" });
        }
      },
    },
    tokenFor(to: string): string {
      const mail = sent.find((one) => one.to === to);
      if (!mail) throw new Error("No mail was sent to that address");
      const link = /https?:\/\/\S*\/setup\/([^\s<>"]+)/u.exec(mail.text);
      if (!link) throw new Error("The mail carried no link");
      return decodeURIComponent(link[1]);
    },
  };
}

async function member(): Promise<{ id: string; email: string }> {
  const email = `reset-${randomUUID().slice(0, 8)}@example.org`;
  const user = await createLocalUser({ email, displayName: "Reset Tester" }, { createdByUserId: adminId });
  await getDb().insert(localCredentials).values({ userId: user.id, passwordHash: await hashPassword(OLD_PASSWORD) });
  return { id: user.id, email };
}

async function rowCount(userId: string): Promise<number> {
  return (await getDb().select({ id: credentialSetupTokens.id }).from(credentialSetupTokens)
    .where(eq(credentialSetupTokens.userId, userId))).length;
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

const madeUp = () => `nobody-${randomUUID().slice(0, 12)}@example.org`;

/* ---------------------------------------------------------------- cases */

describe("made-up addresses while the mail is slow", () => {
  it("are looked up and finished with while two sends hang, and a third member's text is looked up behind them", async () => {
    const [x, y, z] = [await member(), await member(), await member()];
    const mail = captureMailer(() => "silent");
    const pipeline = pipelineOf({ mailer: mail.mailer });
    pipeline.offer(x.email, "source-s");
    pipeline.offer(y.email, "source-s");
    await until("both sends are stuck in the mail", () => mail.sent.length === 2);

    pipeline.offer(z.email, "source-t");
    for (let index = 0; index < SHARE; index += 1) pipeline.offer(madeUp(), "source-t");

    await until("every text is looked up although the mail has not answered", () => pipeline.intake === 0);
    expect(pipeline.sends).toBe(3);
    expect(mail.sent).toHaveLength(2);
    expect(linesWith("not_eligible").length).toBeGreaterThan(0);
  }, 30_000);

  it("log not_eligible and no address", async () => {
    const mail = captureMailer();
    const pipeline = pipelineOf({ mailer: mail.mailer });
    const typed = madeUp();
    resetLoggerForTests();

    pipeline.offer(typed, "source-s");
    await until("the text is looked up", () => idle(pipeline));

    expect(linesWith("not_eligible")).toHaveLength(1);
    expect(logged.join("\n").toLowerCase()).not.toContain(typed.toLowerCase());
    expect(mail.sent).toEqual([]);
  }, 30_000);
});

describe("a flood from one source", () => {
  it("takes at most 8 of 1,000 made-up addresses, and a member from another source is still mailed", async () => {
    const who = await member();
    const mail = captureMailer();
    const pipeline = pipelineOf({ mailer: mail.mailer });

    for (let index = 0; index < 1000; index += 1) pipeline.offer(madeUp(), "source-s");
    expect(pipeline.intake).toBeLessThanOrEqual(SHARE);
    pipeline.offer(who.email, "source-t");

    await until("the member's mail has gone", () => mail.sent.some((one) => one.to === who.email));
    await until("everything is looked up", () => idle(pipeline));
    expect(await rowCount(who.id)).toBe(1);
    expect(await linkWorks(mail.tokenFor(who.email))).toBe(true);
    expect(linesWith("queue_full").length).toBeGreaterThan(0);
  }, 60_000);
});

describe("however an address is typed", () => {
  it("one account gets one send place and one mail for upper case, spaces and a full-width local part", async () => {
    const who = await member();
    const [local, domain] = who.email.split("@");
    const fullWidth = [...local].map((character) =>
      /[a-z0-9]/u.test(character) ? String.fromCodePoint(character.codePointAt(0)! + 0xfee0) : character).join("");
    const variants = [who.email, who.email.toUpperCase(), `  ${who.email}  `, `${fullWidth}@${domain}`];
    expect(await findAccountByEmail(variants[3])).toMatchObject({ userId: who.id });
    const mail = captureMailer();
    const pipeline = pipelineOf({ mailer: mail.mailer });

    for (const typed of variants) pipeline.offer(typed, null);
    await until("everything is looked up and sent", () => idle(pipeline));

    expect(mail.sent).toHaveLength(1);
    expect(await rowCount(who.id)).toBe(1);
  }, 30_000);
});

describe("one address asked for again and again, with the mail down", () => {
  it("reaches the mailer for that address at most 4 times in 3 minutes, and still mails the next member", async () => {
    const a = await member();
    const b = await member();
    const mail = captureMailer((to) => (to === a.email ? "refuse" : "answer"));
    const pipeline = pipelineOf({ mailer: mail.mailer });

    for (let step = 0; step <= 36; step += 1) {
      clock.advance(5_000);
      pipeline.offer(a.email, "source-s");
      if (step === 18) pipeline.offer(b.email, "source-t");
      await until(`step ${step} is worked through`, () => idle(pipeline));
    }

    const toA = mail.sent.filter((one) => one.to === a.email).length;
    expect(toA).toBeGreaterThan(0);
    expect(toA).toBeLessThanOrEqual(4);
    expect(mail.sent.filter((one) => one.to === b.email)).toHaveLength(1);
    expect(await rowCount(b.id)).toBe(1);
  }, 60_000);
});

describe("two sends at a time", () => {
  it("works the two oldest accounts first, cuts each off at 60 seconds, and then takes the third", async () => {
    const [x, y, z] = [await member(), await member(), await member()];
    const mail = captureMailer(() => "silent");
    const pipeline = pipelineOf({ mailer: mail.mailer });

    pipeline.offer(x.email, "source-s");
    pipeline.offer(y.email, "source-s");
    pipeline.offer(z.email, "source-s");
    await until("two mails have gone", () => mail.sent.length === 2);
    await until("all three texts are looked up", () => pipeline.intake === 0);
    await nextTurn();

    expect(mail.sent.map((one) => one.to)).toEqual([x.email, y.email]);
    expect(pipeline.sends).toBe(3);

    clock.advance(SEND_LIMIT_MS);
    await until("the third mail has gone", () => mail.sent.length === 3);
    expect(mail.sent[2].to).toBe(z.email);
    expect(await rowCount(x.id)).toBe(1);
    expect(await rowCount(y.id)).toBe(1);

    clock.advance(SEND_LIMIT_MS);
    await until("the send stage is empty", () => idle(pipeline));
    expect(await rowCount(z.id)).toBe(1);
    for (const who of [x, y, z]) expect(await linkWorks(mail.tokenFor(who.email))).toBe(true);
  }, 60_000);
});

describe("without a mailer", () => {
  it("stops at the lookup: nothing is looked up, nothing is mailed, one mail_not_configured line", async () => {
    const who = await member();
    const looked: string[] = [];
    const pipeline = pipelineOf({
      mailer: null,
      lookUp: async (typed) => {
        looked.push(typed);
        const account = await findAccountByEmail(typed);
        return account ? { userId: account.userId } : null;
      },
    });

    pipeline.offer(who.email, "source-s");
    pipeline.offer(madeUp(), "source-s");
    await until("the texts are finished with", () => pipeline.intake === 0);

    expect(looked).toEqual([]);
    expect(linesWith("mail_not_configured")).toHaveLength(1);
    expect(await rowCount(who.id)).toBe(0);
  }, 30_000);
});

describe("stopping while a send is in progress", () => {
  it("writes the rows at once, drops the rest with one dropped_at_shutdown line, and discards a later text", async () => {
    const [x, y, z] = [await member(), await member(), await member()];
    const mail = captureMailer(() => "silent");
    let holdLookup = false;
    const looked: string[] = [];
    const pipeline = pipelineOf({
      mailer: mail.mailer,
      lookUp: async (typed) => {
        looked.push(typed);
        if (holdLookup) await new Promise<never>(() => {});
        const account = await findAccountByEmail(typed);
        return account ? { userId: account.userId } : null;
      },
    });
    pipeline.offer(x.email, "source-s");
    pipeline.offer(y.email, "source-s");
    pipeline.offer(z.email, "source-s");
    await until("two sends are in progress", () => mail.sent.length === 2);
    await until("the third account waits for a send", () => pipeline.intake === 0 && pipeline.sends === 3);
    holdLookup = true;
    pipeline.offer(madeUp(), "source-t");
    pipeline.offer(madeUp(), "source-t");
    await until("a lookup is in progress", () => looked.length === 4);
    resetLoggerForTests();
    logged = [];

    // The lookup in progress is cut off at once; stop() does not wait for it, or for a send.
    await pipeline.stop();

    expect(await rowCount(x.id)).toBe(1);
    expect(await rowCount(y.id)).toBe(1);
    expect(await rowCount(z.id)).toBe(0);
    expect(await linkWorks(mail.tokenFor(x.email))).toBe(true);
    expect(await linkWorks(mail.tokenFor(y.email))).toBe(true);
    expect(mail.sent).toHaveLength(2);
    expect(linesWith("dropped_at_shutdown")).toHaveLength(1);
    expect(linesWith("mail_not_configured")).toEqual([]);

    const lookedBefore = looked.length;
    pipeline.offer(madeUp(), "source-u");
    await nextTurn();
    expect(looked).toHaveLength(lookedBefore);
    expect(pipeline.intake).toBe(0);
  }, 60_000);
});
