import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db";
import { credentialSetupTokens, instanceAuthority, localCredentials, users } from "@/db/schema";
import { hashPassword } from "@/lib/auth/password";
import { consumeSetupToken, createLocalUser } from "@/server/local-credentials";
import { passwordResetPipeline } from "@/server/local-credentials/reset-pipeline";
import type { ResetClock } from "@/server/local-credentials/reset-request";
import type { SmtpNotification } from "@/server/notification-worker";
import { nextTurn, until } from "../../scripts/test-wait.mjs";
import { ORIGIN } from "./support/auth";
import { useCheapPasswordHashing } from "./support/cheap-password-hashing";
import { cleanupIntegrationEnvironment, createIntegrationFixture } from "./support/fixtures";
import { callRoute, loadRoute, type MinimalRequestEvent } from "./support/request-event";

/**
 * THE FORGOTTEN-PASSWORD ROUTE AND ITS PIPELINE (#2172, ADR-0053 section 2,
 * section 10, build step 4, as revised 2026-12-26).
 *
 * `POST /api/auth/local/reset` offers what was typed to the pipeline and
 * answers `202 {"accepted":true}`, the same for every input, before anything
 * that depends on the address happens. A body over 1 MiB gets 413, the same
 * for a known and an unknown address. These tests read the answers side by
 * side, and they hold the lookup or the mail still to show the answer does
 * not wait for them.
 *
 * The route's pipeline is the real one, built here with the test's mailer, a
 * clock the test moves by hand, and a lookup and send stage the test may
 * stand stubs in for. The test harness gives the route no client address, so
 * what a source's share of eight does is tried on the pipeline itself, in
 * `reset-pipeline.test.ts` and `password-reset-pipeline-2172.test.ts`.
 *
 * An administrator's address (the flag, or the named primary) gets the same
 * 202 as every other and no mail (§7); the equal-answer and no-mail cases below
 * say so.
 */

useCheapPasswordHashing();

const harness = vi.hoisted(() => {
  const timers = new Set<{ at: number; run: () => void }>();
  let time = 1_000_000;
  return {
    /** When set, stands in for the pipeline's lookup. */
    lookUp: null as null | ((typed: string) => Promise<{ userId: string } | null>),
    /** When set, stands in for the pipeline's send stage. */
    sender: null as null | ((accountId: string) => Promise<unknown>),
    /** What the pipeline's own send stage sends through. */
    mailer: null as null | { sendEmail(notification: SmtpNotification): Promise<void> },
    /** While true, the database is a stub whose every call waits for ever. */
    databaseHangs: false,
    /** Every text the route offered, with its source. */
    offered: [] as Array<{ typed: string; source: string | null }>,
    clock: {
      now: () => time,
      after(milliseconds: number, run: () => void) {
        const timer = { at: time + milliseconds, run };
        timers.add(timer);
        return () => { timers.delete(timer); };
      },
      advance(milliseconds: number) {
        const target = time + milliseconds;
        for (;;) {
          const due = [...timers].filter((timer) => timer.at <= target).sort((a, b) => a.at - b.at)[0];
          if (!due) break;
          timers.delete(due);
          time = Math.max(time, due.at);
          due.run();
        }
        time = target;
      },
    },
  };
});

vi.mock("@/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/db")>();
  /* Anything asked of it, however chained, returns the same thing, and awaiting that never ends. */
  const hang: object = new Proxy(function stuck() {}, {
    get: (_target, property) => (property === "then" ? () => {} : hang),
    apply: () => hang,
  });
  return { ...actual, getDb: (...args: Parameters<typeof actual.getDb>) => (harness.databaseHangs ? hang : actual.getDb(...args)) };
});

vi.mock("@/server/local-credentials/reset-pipeline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/local-credentials/reset-pipeline")>();
  const { createPasswordResetSender: makeSender } = await import("@/server/local-credentials/reset-request");
  const { findAccountByEmail: find } = await import("@/server/local-credentials");
  const clock: ResetClock = harness.clock;
  const real = makeSender({ mailer: { sendEmail: (notification) => harness.mailer!.sendEmail(notification) }, clock });
  const pipeline = actual.createPasswordResetPipeline({
    mailer: { sendEmail: (notification) => harness.mailer!.sendEmail(notification) },
    clock,
    lookUp: async (typed) => {
      if (harness.lookUp) return harness.lookUp(typed);
      const account = await find(typed);
      return account ? { userId: account.userId } : null;
    },
    sender: { handle: (accountId) => (harness.sender ? harness.sender(accountId) : real.handle(accountId)) },
  });
  return {
    ...actual,
    passwordResetPipeline: {
      offer(typed: string, source: string | null) {
        harness.offered.push({ typed, source });
        pipeline.offer(typed, source);
      },
      get intake() { return pipeline.intake; },
      get sends() { return pipeline.sends; },
      stop: () => pipeline.stop(),
    },
  };
});

const { POST: reset } = await loadRoute("auth/local/reset");

const OLD_PASSWORD = "a-password-set-earlier";
const NEW_PASSWORD = "a-freshly-chosen-password";
const WAITING_LIMIT = 64;
const BODY_LIMIT = 1024 * 1024;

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

let looked: string[] = [];
let holds: Array<() => void> = [];
let sent: SmtpNotification[] = [];

/** Answers every lookup at once: nobody is found, and the text is noted. */
function answerAtOnce(): void {
  harness.lookUp = async (typed) => { looked.push(typed); return null; };
  harness.sender = null;
}

/** Takes every text for a lookup and does not answer until `releaseAll`. */
function holdEverything(): void {
  harness.lookUp = (typed) => {
    looked.push(typed);
    return new Promise<null>((resolve) => { holds.push(() => resolve(null)); });
  };
}

async function releaseAll(): Promise<void> {
  harness.databaseHangs = false;
  answerAtOnce();
  holds.splice(0).forEach((release) => release());
  /* Whatever never settled is let go by the clock: the lookup's and the send's limits. */
  harness.clock.advance(60_000);
  await until("the pipeline is empty", () => passwordResetPipeline.intake === 0 && passwordResetPipeline.sends === 0);
}

beforeEach(() => {
  looked = [];
  holds = [];
  sent = [];
  harness.offered = [];
  harness.mailer = { async sendEmail(notification) { sent.push(notification); } };
  answerAtOnce();
});

afterEach(async () => {
  await releaseAll();
  harness.lookUp = null;
  harness.sender = null;
  await getDb().delete(instanceAuthority);
});

/* ------------------------------------------------------------- the route */

const SAME_ORIGIN = { "content-type": "application/json", origin: ORIGIN, "sec-fetch-site": "same-origin" };

async function post(body: BodyInit | undefined, headers: Record<string, string> = SAME_ORIGIN) {
  const response = await callRoute(reset, { url: `${ORIGIN}/api/auth/local/reset`, method: "POST", headers, body });
  return { status: response.status, text: await response.clone().text(), response };
}

const asJson = (value: unknown) => JSON.stringify(value);

/** A post whose request the shell says comes from `address`, or whose address lookup throws. */
async function postFrom(address: string | Error, body: BodyInit) {
  const response = await callRoute(
    (event: MinimalRequestEvent) => reset(Object.assign(event, {
      getClientAddress: () => { if (address instanceof Error) throw address; return address; },
    })),
    { url: `${ORIGIN}/api/auth/local/reset`, method: "POST", headers: SAME_ORIGIN, body },
  );
  return { status: response.status, text: await response.clone().text() };
}

/** Every header, but the ones that differ by the moment. */
function stableHeaders(response: Response): Array<[string, string]> {
  return [...response.headers.entries()]
    .filter(([name]) => !["date", "x-request-id"].includes(name.toLowerCase()))
    .sort(([a], [b]) => a.localeCompare(b));
}

/* -------------------------------------------------------------- accounts */

async function member(
  options: { disabled?: boolean; administrator?: "flag" | "primary" } = {},
): Promise<{ id: string; email: string }> {
  const email = `reset-${randomUUID().slice(0, 8)}@example.org`;
  const user = await createLocalUser({ email, displayName: "Reset Tester" }, { createdByUserId: adminId });
  await getDb().insert(localCredentials).values({ userId: user.id, passwordHash: await hashPassword(OLD_PASSWORD) });
  if (options.disabled) await getDb().update(users).set({ disabledAt: new Date() }).where(eq(users.id, user.id));
  if (options.administrator === "flag") {
    await getDb().update(users).set({ isInstanceAdmin: true }).where(eq(users.id, user.id));
  }
  if (options.administrator === "primary") {
    await getDb().delete(instanceAuthority);
    await getDb().insert(instanceAuthority).values({ primaryUserId: user.id });
  }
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
    const flagged = await member({ administrator: "flag" });
    const primary = await member({ administrator: "primary" });
    const bodies: Array<[string, BodyInit | undefined]> = [
      ["a known address", asJson({ email: known.email })],
      ["an address nobody has", asJson({ email: `nobody-${randomUUID().slice(0, 8)}@example.org` })],
      ["malformed text", asJson({ email: "not an address" })],
      ["a missing address", asJson({})],
      ["a non-string address", asJson({ email: 42 })],
      ["a disabled account's address", asJson({ email: disabled.email })],
      ["an instance administrator's address", asJson({ email: flagged.email })],
      ["the primary administrator's address", asJson({ email: primary.email })],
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

  it("answers 202 while no lookup has finished, so nothing waits on the address", async () => {
    holdEverything();

    const unknown = await post(asJson({ email: "nobody@example.org" }));
    const another = await post(asJson({ email: "another@example.org" }));

    expect(unknown.status).toBe(202);
    expect(JSON.parse(unknown.text)).toEqual({ accepted: true });
    expect(another.status).toBe(202);
    await until("the lookup was handed the first text", () => looked.length === 1);
  }, 30_000);

  it("answers 202 for a known and an unknown address while the database never answers", async () => {
    harness.lookUp = null;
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

  it("answers 202 for a known address while the mail is stuck, and holds that account's one send place", async () => {
    // The pipeline's own lookup and send stage, with a mailer that never answers.
    harness.lookUp = null;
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
    expect(passwordResetPipeline.sends).toBe(1);
    await until("the lookup has finished with the text", () => passwordResetPipeline.intake === 0);
    freeMail();
    await until("the send stage is empty", () => passwordResetPipeline.sends === 0);
  }, 30_000);

  it("refuses a cross-origin request with 403 and offers nothing to the pipeline", async () => {
    const answer = await post(asJson({ email: "someone@example.org" }), {
      "content-type": "application/json",
      origin: "https://elsewhere.example.org",
      "sec-fetch-site": "cross-site",
    });

    expect(answer.status).toBe(403);
    await nextTurn();
    expect(harness.offered).toEqual([]);
    expect(passwordResetPipeline.intake).toBe(0);
    expect(looked).toEqual([]);
  }, 30_000);

  it("answers 413 to a body over 1 MiB, the same for a known and an unknown address, and offers nothing", async () => {
    const known = await member();
    const padding = "x".repeat(BODY_LIMIT + 1);
    const bodies = [
      asJson({ email: known.email, padding }),
      asJson({ email: `nobody-${randomUUID().slice(0, 8)}@example.org`, padding }),
    ];

    const answers = [];
    for (const body of bodies) answers.push(await post(body));

    for (const answer of answers) expect(answer.status).toBe(413);
    expect(answers[1].text).toBe(answers[0].text);
    expect(stableHeaders(answers[1].response)).toEqual(stableHeaders(answers[0].response));
    await nextTurn();
    expect(harness.offered).toEqual([]);
    expect(passwordResetPipeline.intake).toBe(0);
  }, 30_000);

  it("answers 202 for a body of exactly 1 MiB or less", async () => {
    const head = asJson({ email: "someone@example.org", padding: "" });
    const body = asJson({ email: "someone@example.org", padding: "x".repeat(BODY_LIMIT - head.length) });
    expect(Buffer.byteLength(body)).toBe(BODY_LIMIT);

    expect((await post(body)).status).toBe(202);
  }, 30_000);

  it("answers the same 202 when 64 are waiting, and takes nothing more into the intake", async () => {
    holdEverything();
    const first = await post(asJson({ email: "first@example.org" }));
    await until("the first is being looked up", () => looked.length === 1);
    for (let index = 0; index < WAITING_LIMIT; index += 1) {
      expect((await post(asJson({ email: `waiting-${index}@example.org` }))).status).toBe(202);
    }
    expect(passwordResetPipeline.intake).toBe(WAITING_LIMIT + 1);

    const dropped = await post(asJson({ email: "one-too-many@example.org" }));

    expect(dropped.status).toBe(202);
    expect(dropped.text).toBe(first.text);
    expect(stableHeaders(dropped.response)).toEqual(stableHeaders(first.response));
    expect(passwordResetPipeline.intake).toBe(WAITING_LIMIT + 1);
    await releaseAll();
    expect(looked).not.toContain("one-too-many@example.org");
  }, 30_000);

  it("shares one place between A@Example.org and a@example.org typed at the route", async () => {
    holdEverything();

    await post(asJson({ email: "A@Example.org " }));
    await post(asJson({ email: "a@example.org" }));

    expect(passwordResetPipeline.intake).toBe(1);
  }, 30_000);

  it("sends a member one mail after the 202, and its link works", async () => {
    harness.lookUp = null;
    const who = await member();

    const answer = await post(asJson({ email: who.email.toUpperCase() }));

    expect(answer.status).toBe(202);
    await until("one mail arrived", () => sent.length === 1);
    await until("the pipeline is empty", () => passwordResetPipeline.intake === 0 && passwordResetPipeline.sends === 0);
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe(who.email);
    const rows = await getDb().select({ purpose: credentialSetupTokens.purpose })
      .from(credentialSetupTokens).where(eq(credentialSetupTokens.userId, who.id));
    expect(rows).toEqual([{ purpose: "reset" }]);
    await expect(consumeSetupToken(tokenIn(sent[0]), await hashPassword(NEW_PASSWORD)))
      .resolves.toMatchObject({ userId: who.id });
  }, 30_000);

  it.each(["flag", "primary"] as const)(
    "sends an administrator (%s) no mail and writes no row, and the answer is the one a member gets",
    async (how) => {
      harness.lookUp = null;
      const administrator = await member({ administrator: how });
      const ordinary = await member();

      const forAdministrator = await post(asJson({ email: administrator.email }));
      const forOrdinary = await post(asJson({ email: ordinary.email }));

      expect(forAdministrator.status).toBe(202);
      expect(forAdministrator.text).toBe(forOrdinary.text);
      expect(stableHeaders(forAdministrator.response)).toEqual(stableHeaders(forOrdinary.response));
      await until("the pipeline is empty", () => passwordResetPipeline.intake === 0 && passwordResetPipeline.sends === 0);
      expect(sent.map((mail) => mail.to)).toEqual([ordinary.email]);
      const rows = await getDb().select({ id: credentialSetupTokens.id })
        .from(credentialSetupTokens).where(eq(credentialSetupTokens.userId, administrator.id));
      expect(rows).toEqual([]);
    },
    30_000,
  );

  it("passes the visitor's address as the source: the 9th different address from one is dropped, one from another is taken", async () => {
    holdEverything();
    const first = "192.0.2.10";
    const second = "198.51.100.7";
    const answers = [];
    for (let index = 0; index < 8; index += 1) answers.push(await postFrom(first, asJson({ email: `from-first-${index}@example.org` })));
    expect(passwordResetPipeline.intake).toBe(8);

    answers.push(await postFrom(first, asJson({ email: "ninth-from-first@example.org" })));
    expect(passwordResetPipeline.intake).toBe(8);
    answers.push(await postFrom(second, asJson({ email: "from-second@example.org" })));

    expect(passwordResetPipeline.intake).toBe(9);
    for (const answer of answers) {
      expect(answer.status).toBe(202);
      expect(JSON.parse(answer.text)).toEqual({ accepted: true });
    }
    expect(harness.offered.at(-1)).toEqual({ typed: "from-second@example.org", source: second });
    expect(harness.offered[0].source).toBe(first);
  }, 30_000);

  it("answers 202 when the shell cannot say where the request came from", async () => {
    holdEverything();

    const answer = await postFrom(new Error("no address"), asJson({ email: "someone@example.org" }));

    expect(answer.status).toBe(202);
    expect(JSON.parse(answer.text)).toEqual({ accepted: true });
    expect(harness.offered).toEqual([{ typed: "someone@example.org", source: null }]);
  }, 30_000);
});
