import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db";
import { credentialSetupTokens, localCredentials, users } from "@/db/schema";
import { hashPassword } from "@/lib/auth/password";
import { consumeSetupToken, createLocalUser } from "@/server/local-credentials";
import { passwordResetQueue, createPasswordResetQueue } from "@/server/local-credentials/reset-queue";
import { createPasswordResetWorker, type PasswordResetOutcome } from "@/server/local-credentials/reset-request";
import type { SmtpNotification } from "@/server/notification-worker";
import { nextTurn, until } from "../../scripts/test-wait.mjs";
import { ORIGIN } from "./support/auth";
import { useCheapPasswordHashing } from "./support/cheap-password-hashing";
import { cleanupIntegrationEnvironment, createIntegrationFixture } from "./support/fixtures";
import { callRoute, loadRoute } from "./support/request-event";

/**
 * THE FORGOTTEN-PASSWORD ROUTE AND ITS QUEUE (#2172, ADR-0053 §2, §10, build
 * step 4).
 *
 * `POST /api/auth/local/reset` puts what was typed on the queue and answers
 * `202 {"accepted":true}`, the same for every input, before anything that
 * depends on the address happens. These tests read the answers side by side,
 * and they hold the worker (or the mail) still to show the answer does not
 * wait for it.
 *
 * The route's own worker is the real one, with its mailer swapped for the
 * test's, and a test may also stand a stub in for its `handle`; a worker the
 * test builds itself, with options, is left exactly as built.
 *
 * Whether an administrator may use this form is open with the owner, so every
 * account below is an ordinary member.
 */

useCheapPasswordHashing();

const harness = vi.hoisted(() => ({
  /** When set, stands in for the route's worker. */
  override: null as null | ((typed: string) => Promise<PasswordResetOutcome>),
  /** What the route's own worker sends through. */
  mailer: null as null | { sendEmail(notification: SmtpNotification): Promise<void> },
  /** While true, the database is a stub whose every call waits for ever. */
  databaseHangs: false,
}));

vi.mock("@/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/db")>();
  /* Anything asked of it, however chained, returns the same thing, and awaiting that never ends. */
  const hang: object = new Proxy(function stuck() {}, {
    get: (_target, property) => (property === "then" ? () => {} : hang),
    apply: () => hang,
  });
  return { ...actual, getDb: (...args: Parameters<typeof actual.getDb>) => (harness.databaseHangs ? hang : actual.getDb(...args)) };
});

vi.mock("@/server/local-credentials/reset-request", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/local-credentials/reset-request")>();
  return {
    ...actual,
    createPasswordResetWorker(options?: Parameters<typeof actual.createPasswordResetWorker>[0]) {
      if (options !== undefined) return actual.createPasswordResetWorker(options);
      const real = actual.createPasswordResetWorker({
        mailer: { sendEmail: (notification) => harness.mailer!.sendEmail(notification) },
      });
      return { handle: (typed: string) => (harness.override ? harness.override(typed) : real.handle(typed)) };
    },
  };
});

const { POST: reset } = await loadRoute("auth/local/reset");

const OLD_PASSWORD = "a-password-set-earlier";
const NEW_PASSWORD = "a-freshly-chosen-password";
const WAITING_LIMIT = 64;
const CLOCK_START = 1_800_000_000_000;

let adminId: string;
let cleanupFixture: () => Promise<void>;

beforeAll(async () => {
  const fixture = await createIntegrationFixture("reset-route");
  adminId = (await fixture.session("admin")).userId;
  cleanupFixture = () => fixture.cleanup();
});

afterAll(async () => {
  await cleanupFixture();
  await cleanupIntegrationEnvironment();
});

/* ---------------------------------------------------------------- stubs */

let handled: string[] = [];
let holds: Array<() => void> = [];
let sent: SmtpNotification[] = [];

/** Answers every typed address at once and notes it. */
function answerAtOnce(): void {
  harness.override = async (typed) => { handled.push(typed); return "not_eligible"; };
}

/** Takes every typed address and does not answer until `releaseAll`. */
function holdEverything(): void {
  harness.override = (typed) => {
    handled.push(typed);
    return new Promise<PasswordResetOutcome>((resolve) => { holds.push(() => resolve("not_eligible")); });
  };
}

async function releaseAll(): Promise<void> {
  answerAtOnce();
  holds.splice(0).forEach((release) => release());
  await until("the queue is empty", () => passwordResetQueue.size === 0);
}

beforeEach(() => {
  handled = [];
  holds = [];
  sent = [];
  harness.mailer = { async sendEmail(notification) { sent.push(notification); } };
  answerAtOnce();
});

afterEach(async () => {
  await releaseAll();
  harness.override = null;
});

/* ------------------------------------------------------------- the route */

const SAME_ORIGIN = { "content-type": "application/json", origin: ORIGIN, "sec-fetch-site": "same-origin" };

async function post(body: BodyInit | undefined, headers: Record<string, string> = SAME_ORIGIN) {
  const response = await callRoute(reset, { url: `${ORIGIN}/api/auth/local/reset`, method: "POST", headers, body });
  return { status: response.status, text: await response.clone().text(), response };
}

const asJson = (value: unknown) => JSON.stringify(value);

/** Every header, but the ones that differ by the moment. */
function stableHeaders(response: Response): Array<[string, string]> {
  return [...response.headers.entries()]
    .filter(([name]) => !["date", "x-request-id"].includes(name.toLowerCase()))
    .sort(([a], [b]) => a.localeCompare(b));
}

/* -------------------------------------------------------------- accounts */

async function member(options: { disabled?: boolean } = {}): Promise<{ id: string; email: string }> {
  const email = `reset-${randomUUID().slice(0, 8)}@example.org`;
  const user = await createLocalUser({ email, displayName: "Reset Tester" }, { createdByUserId: adminId });
  await getDb().insert(localCredentials).values({ userId: user.id, passwordHash: await hashPassword(OLD_PASSWORD) });
  if (options.disabled) await getDb().update(users).set({ disabledAt: new Date() }).where(eq(users.id, user.id));
  return { id: user.id, email };
}

function tokenIn(mail: SmtpNotification): string {
  const link = /https?:\/\/\S*\/setup\/([^\s<>"]+)/u.exec(mail.text);
  if (!link) throw new Error("The mail carried no link");
  return decodeURIComponent(link[1]);
}

describe("the forgotten-password route", () => {
  it("answers every input with the same 202, the same headers, no cookie and no store", async () => {
    const known = await member();
    const disabled = await member({ disabled: true });
    const bodies: Array<[string, BodyInit | undefined]> = [
      ["a known address", asJson({ email: known.email })],
      ["an address nobody has", asJson({ email: `nobody-${randomUUID().slice(0, 8)}@example.org` })],
      ["malformed text", asJson({ email: "not an address" })],
      ["a missing address", asJson({})],
      ["a non-string address", asJson({ email: 42 })],
      ["a disabled account's address", asJson({ email: disabled.email })],
      ["a body that is not JSON", "this is not json"],
      ["no body at all", undefined],
    ];

    const answers = [];
    for (const [label, body] of bodies) answers.push({ label, ...(await post(body)) });

    for (const answer of answers) {
      expect(answer.status, answer.label).toBe(202);
      expect(JSON.parse(answer.text), answer.label).toEqual({ accepted: true });
      expect(answer.response.headers.get("cache-control"), answer.label).toMatch(/no-store/u);
      expect(answer.response.headers.get("set-cookie"), answer.label).toBeNull();
    }
    const [first, ...rest] = answers;
    for (const answer of rest) {
      expect(answer.text, answer.label).toBe(first.text);
      expect(stableHeaders(answer.response), answer.label).toEqual(stableHeaders(first.response));
    }
  }, 30_000);

  it("needs no session cookie and no token of any kind beyond the same-origin headers", async () => {
    const answer = await post(asJson({ email: "someone@example.org" }), SAME_ORIGIN);

    expect(Object.keys(SAME_ORIGIN).sort()).toEqual(["content-type", "origin", "sec-fetch-site"]);
    expect(answer.status).toBe(202);
  }, 30_000);

  it("answers 202 while the worker has not finished with anything, so nothing waits on the address", async () => {
    holdEverything();

    const unknown = await post(asJson({ email: "nobody@example.org" }));
    const another = await post(asJson({ email: "another@example.org" }));

    expect(unknown.status).toBe(202);
    expect(JSON.parse(unknown.text)).toEqual({ accepted: true });
    expect(another.status).toBe(202);
    await until("the worker was handed the first address", () => handled.length === 1);
  }, 30_000);

  it("answers 202 for a known and an unknown address while the database never answers", async () => {
    const known = await member();
    harness.databaseHangs = true;
    try {
      const withAccount = await post(asJson({ email: known.email }));
      const withoutAccount = await post(asJson({ email: `nobody-${randomUUID().slice(0, 8)}@example.org` }));

      for (const answer of [withAccount, withoutAccount]) {
        expect(answer.status).toBe(202);
        expect(JSON.parse(answer.text)).toEqual({ accepted: true });
      }
      expect(stableHeaders(withoutAccount.response)).toEqual(stableHeaders(withAccount.response));
    } finally {
      harness.databaseHangs = false;
    }
  }, 30_000);

  it("answers 202 for a known address while the database work and the mail are stuck", async () => {
    // The route's own worker, with a mailer that never answers: the real lookups run, then the send hangs.
    harness.override = null;
    let freeMail: () => void = () => {};
    harness.mailer = {
      async sendEmail(notification) {
        sent.push(notification);
        await new Promise<void>((resolve) => { freeMail = resolve; });
      },
    };
    const who = await member();

    const answer = await post(asJson({ email: who.email }));

    expect(answer.status).toBe(202);
    expect(JSON.parse(answer.text)).toEqual({ accepted: true });
    await until("the send has started and is stuck", () => sent.length === 1);
    expect(passwordResetQueue.size).toBe(1);
    freeMail();
    await until("the queue is empty", () => passwordResetQueue.size === 0);
  }, 30_000);

  it("refuses a cross-origin request with 403 and queues nothing", async () => {
    const answer = await post(asJson({ email: "someone@example.org" }), {
      "content-type": "application/json",
      origin: "https://elsewhere.example.org",
      "sec-fetch-site": "cross-site",
    });

    expect(answer.status).toBe(403);
    await nextTurn();
    expect(passwordResetQueue.size).toBe(0);
    expect(handled).toEqual([]);
  }, 30_000);

  it("answers the same 202 when 64 are waiting, and puts nothing more on the queue", async () => {
    holdEverything();
    const first = await post(asJson({ email: "first@example.org" }));
    await until("the first is being worked on", () => handled.length === 1);
    for (let index = 0; index < WAITING_LIMIT; index += 1) {
      expect((await post(asJson({ email: `waiting-${index}@example.org` }))).status).toBe(202);
    }
    expect(passwordResetQueue.size).toBe(WAITING_LIMIT + 1);

    const dropped = await post(asJson({ email: "one-too-many@example.org" }));

    expect(dropped.status).toBe(202);
    expect(dropped.text).toBe(first.text);
    expect(stableHeaders(dropped.response)).toEqual(stableHeaders(first.response));
    expect(passwordResetQueue.size).toBe(WAITING_LIMIT + 1);
    await releaseAll();
    expect(handled).not.toContain("one-too-many@example.org");
  }, 30_000);

  it("shares one place between A@Example.org and a@example.org typed at the route", async () => {
    holdEverything();

    await post(asJson({ email: "A@Example.org " }));
    await post(asJson({ email: "a@example.org" }));

    expect(passwordResetQueue.size).toBe(1);
  }, 30_000);

  it("sends a member one mail after the 202, and its link works", async () => {
    harness.override = null;
    const who = await member();

    const answer = await post(asJson({ email: who.email.toUpperCase() }));

    expect(answer.status).toBe(202);
    await until("one mail arrived", () => sent.length === 1);
    await until("the queue is empty", () => passwordResetQueue.size === 0);
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe(who.email);
    const rows = await getDb().select({ purpose: credentialSetupTokens.purpose })
      .from(credentialSetupTokens).where(eq(credentialSetupTokens.userId, who.id));
    expect(rows).toEqual([{ purpose: "reset" }]);
    await expect(consumeSetupToken(tokenIn(sent[0]), await hashPassword(NEW_PASSWORD)))
      .resolves.toMatchObject({ userId: who.id });
  }, 30_000);
});

describe("one address asked for again and again, with the mail down", () => {
  it("reaches the mailer for that address at most 4 times in 3 minutes, and still mails the next member", async () => {
    // The pause after a failed send is the real worker's, so this runs the real one on an injected clock.
    const a = await member();
    const b = await member();
    let clock = CLOCK_START;
    const reached: string[] = [];
    const mailer = {
      async sendEmail(notification: SmtpNotification) {
        reached.push(notification.to);
        if (notification.to === a.email) {
          throw Object.assign(new Error("mailbox unavailable"), { responseCode: 550, code: "EENVELOPE" });
        }
      },
    };
    const queue = createPasswordResetQueue(createPasswordResetWorker({ mailer, now: () => clock }));

    for (let step = 0; step <= 36; step += 1) {
      clock = CLOCK_START + step * 5_000;
      queue.add(a.email);
      if (step === 18) queue.add(b.email);
      await until(`step ${step} is worked through`, () => queue.size === 0);
    }

    expect(reached.filter((to) => to === a.email).length).toBeLessThanOrEqual(4);
    expect(reached.filter((to) => to === a.email).length).toBeGreaterThan(0);
    expect(reached.filter((to) => to === b.email)).toHaveLength(1);
    const rows = await getDb().select({ id: credentialSetupTokens.id })
      .from(credentialSetupTokens).where(eq(credentialSetupTokens.userId, b.id));
    expect(rows).toHaveLength(1);
  }, 30_000);
});
