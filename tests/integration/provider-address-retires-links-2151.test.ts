import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { until } from "../../scripts/test-wait.mjs";
import { getDb } from "@/db";
import {
  credentialSetupTokens,
  externalIdentities,
  localCredentials,
  sessions,
  signInApprovals,
  users,
} from "@/db/schema";
import { userAddressLockKey } from "@/lib/auth/authority-locks";
import type { VerifiedIdentity } from "@/lib/auth/oidc";
import { hashPassword } from "@/lib/auth/password";
import { provisionIdentity } from "@/lib/auth/provision";
import { createSession } from "@/lib/auth/session";
import { getAuthConfig } from "@/lib/env";
import {
  mintSetupToken,
  persistSetupToken,
} from "@/server/local-credentials";
import { createPasswordResetSender } from "@/server/local-credentials/reset-request";
import { collectSignInApproval, decideSignInApproval } from "@/server/sign-in-approvals";
import type { SmtpNotification } from "@/server/notification-worker";
import { useCheapPasswordHashing } from "./support/cheap-password-hashing";
import { ORIGIN } from "./support/auth";
import { deferred } from "./support/concurrency";
import {
  accountAddressColumns,
  cleanupIntegrationEnvironment,
  createIntegrationFixture,
  damageEnvelope,
  type IntegrationFixture,
} from "./support/fixtures";
import { callRoute, loadRoute } from "./support/request-event";

/**
 * A PROVIDER SIGN-IN THAT CHANGES THE ADDRESS RETIRES WHAT WAS MAILED TO THE
 * OLD ONE (#2151, ADR-0053 §5).
 *
 * Changing an address through `setUserAddress` already expires every live
 * setup, recovery and reset link and every unspent sign-in approval, in the
 * transaction that changes it. A provider sign-in can change the address too
 * and must do the same, in the same way: links expired and never marked
 * consumed, approvals expired and never marked denied.
 *
 * Written from the issue's rules, before the behaviour exists. Each refusal
 * has a twin that must keep working, so a case cannot pass merely because
 * nothing works.
 */

useCheapPasswordHashing();

const { POST: consumeSetup } = await loadRoute("auth/local/setup");

const NEW_PASSWORD = "a-freshly-chosen-password";
const HOUR_MS = 60 * 60 * 1000;

let fixture: IntegrationFixture;

beforeEach(async () => {
  fixture = await createIntegrationFixture("provider-address-2151");
});

afterEach(async () => {
  await fixture.cleanup();
});

afterAll(async () => {
  await cleanupIntegrationEnvironment();
});

type Purpose = "setup" | "recovery" | "reset";

/** The member: a provider account that also has a local password, so a reset can be asked for. */
async function member() {
  const id = fixture.users.member.id;
  await getDb().insert(localCredentials).values({ userId: id, passwordHash: await hashPassword("an-old-password") });
  return { id, address: fixture.users.member.email };
}

async function identityOf(userId: string): Promise<{ issuer: string; subject: string }> {
  const [row] = await getDb().select({ issuer: externalIdentities.issuer, subject: externalIdentities.subject })
    .from(externalIdentities).where(eq(externalIdentities.userId, userId));
  return row;
}

/** The provider sign-in: the same identity, with whatever address the provider now offers. */
async function signIn(
  userId: string,
  offered: { email: string; emailVerified?: boolean; displayName?: string },
) {
  const known = await identityOf(userId);
  const identity: VerifiedIdentity = {
    issuer: known.issuer,
    subject: known.subject,
    email: offered.email,
    emailVerified: offered.emailVerified ?? true,
    displayName: offered.displayName ?? "Integration member",
    avatarUrl: null,
  };
  return provisionIdentity(identity);
}

const digest = (secret: string) => createHash("sha256").update(secret, "utf8").digest("hex");

async function storeLink(userId: string, purpose: Purpose): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  await getDb().insert(credentialSetupTokens).values({
    userId,
    tokenHash: digest(token),
    purpose,
    expiresAt: new Date(Date.now() + HOUR_MS),
    createdByUserId: null,
  });
  return token;
}

async function useLink(token: string): Promise<{ status: number; code: string | undefined }> {
  const response = await callRoute(consumeSetup, {
    url: `${ORIGIN}/api/auth/local/setup`,
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, "sec-fetch-site": "same-origin" },
    body: JSON.stringify({ token, password: NEW_PASSWORD }),
  });
  const body = (await response.clone().json()) as { error?: { code?: string } };
  return { status: response.status, code: body.error?.code };
}

async function liveLinks(userId: string) {
  return getDb().select({ id: credentialSetupTokens.id, purpose: credentialSetupTokens.purpose })
    .from(credentialSetupTokens)
    .where(and(
      eq(credentialSetupTokens.userId, userId),
      isNull(credentialSetupTokens.consumedAt),
      gt(credentialSetupTokens.expiresAt, new Date()),
    ));
}

async function linkRows(userId: string) {
  return getDb().select({
    purpose: credentialSetupTokens.purpose,
    consumedAt: credentialSetupTokens.consumedAt,
    expiresAt: credentialSetupTokens.expiresAt,
  }).from(credentialSetupTokens).where(eq(credentialSetupTokens.userId, userId));
}

/** An approval as the application writes one: `open` has no outcome yet, `approved` is pressed but not collected. */
async function storeApproval(userId: string, state: "open" | "approved") {
  const token = randomBytes(16).toString("base64url");
  const claim = randomBytes(16).toString("base64url");
  const [row] = await getDb().insert(signInApprovals).values({
    userId,
    tokenHash: digest(token),
    claimHash: digest(claim),
    expiresAt: new Date(Date.now() + HOUR_MS),
    ...(state === "approved" ? { outcome: "approved", decidedAt: new Date() } : {}),
  }).returning({ id: signInApprovals.id });
  return { id: row.id, token, claim };
}

async function approvalRow(id: string) {
  const [row] = await getDb().select({
    outcome: signInApprovals.outcome,
    consumedAt: signInApprovals.consumedAt,
    expiresAt: signInApprovals.expiresAt,
  }).from(signInApprovals).where(eq(signInApprovals.id, id));
  return row;
}

async function storedUser(userId: string) {
  const [row] = await getDb().select({
    enc: users.emailEnc,
    index: users.emailIndex,
    verified: users.emailVerified,
    name: users.displayName,
  }).from(users).where(eq(users.id, userId));
  return row;
}

async function indexOf(address: string): Promise<string | null> {
  return (await accountAddressColumns(fixture.users.admin.id, address)).emailIndex;
}

/** Every kind of thing a sign-in to the old mailbox could still use. */
async function mailedToTheOldAddress(userId: string) {
  const tokens = {
    setup: await storeLink(userId, "setup"),
    recovery: await storeLink(userId, "recovery"),
  };
  const open = await storeApproval(userId, "open");
  const approved = await storeApproval(userId, "approved");
  return { tokens, open, approved };
}

function expectRetired(rows: Awaited<ReturnType<typeof linkRows>>) {
  for (const row of rows) {
    expect(row.consumedAt).toBeNull();
    expect(row.expiresAt.getTime()).toBeLessThanOrEqual(Date.now());
  }
}

describe("a provider sign-in that brings a different address", () => {
  it("retires a setup, a recovery and a reset link: each is refused, none is marked used", async () => {
    const { id } = await member();
    /* A link is superseded by the next one for the account, so each is
       written straight to the table and the three live side by side. */
    const setup = await storeLink(id, "setup");
    const recovery = await storeLink(id, "recovery");
    const reset = await storeLink(id, "reset");
    expect(await liveLinks(id)).toHaveLength(3);

    const signedIn = await signIn(id, { email: "provider-moved@example.invalid" });

    expect(signedIn.email).toBe("provider-moved@example.invalid");
    expect((await storedUser(id)).index).toBe(await indexOf("provider-moved@example.invalid"));
    expect(await liveLinks(id)).toEqual([]);
    expectRetired(await linkRows(id));
    for (const token of [setup, recovery, reset]) {
      expect(await useLink(token)).toEqual({ status: 400, code: "setup_token_invalid" });
    }
  }, 120_000);

  it("expires the open and the approved-but-uncollected sign-in approvals without denying them", async () => {
    const { id } = await member();
    const { open, approved } = await mailedToTheOldAddress(id);

    await signIn(id, { email: "provider-moved-approvals@example.invalid" });

    const openRow = await approvalRow(open.id);
    expect(openRow.consumedAt).not.toBeNull();
    expect(openRow.expiresAt.getTime()).toBeLessThanOrEqual(Date.now());
    expect(openRow.outcome).not.toBe("denied");
    const approvedRow = await approvalRow(approved.id);
    expect(approvedRow.consumedAt).not.toBeNull();
    expect(approvedRow.outcome).toBe("approved");
    expect(await collectSignInApproval(approved.claim)).toEqual({ state: "unknown" });
  }, 120_000);

  it("leaves an approval pressed from the old mailbox unable to be collected", async () => {
    const { id } = await member();
    const { open } = await mailedToTheOldAddress(id);

    await signIn(id, { email: "provider-moved-press@example.invalid" });
    await decideSignInApproval(open.token, "approved");

    expect(await collectSignInApproval(open.claim)).toEqual({ state: "unknown" });
    expect(await getDb().select({ id: sessions.id }).from(sessions).where(eq(sessions.userId, id))).toEqual([]);
  }, 120_000);

  it("succeeds as before and does not touch the session it makes or one that already exists", async () => {
    const { id } = await member();
    const existing = await createSession(id, getAuthConfig());
    const before = await getDb().select({ id: sessions.id, expiresAt: sessions.expiresAt, rotatedAt: sessions.rotatedAt })
      .from(sessions).where(eq(sessions.userId, id));
    expect(before.length).toBeGreaterThan(0);
    expect(existing).toBeDefined();

    const signedIn = await signIn(id, { email: "provider-moved-session@example.invalid", displayName: "A new name" });

    expect(signedIn).toMatchObject({ id, email: "provider-moved-session@example.invalid", displayName: "A new name" });
    const after = await getDb().select({ id: sessions.id, expiresAt: sessions.expiresAt, rotatedAt: sessions.rotatedAt })
      .from(sessions).where(eq(sessions.userId, id));
    expect(after).toEqual(before);
  }, 120_000);

  it("retires a reset mail that is in flight across the change: it ends not_eligible and its link is refused", async () => {
    const { id } = await member();
    const mailed: string[] = [];
    let link = "";
    const sender = createPasswordResetSender({
      mailer: {
        async sendEmail(notification: SmtpNotification) {
          mailed.push(notification.to);
          link = /\/setup\/(\S+)/u.exec(notification.text ?? "")?.[1] ?? "";
          await signIn(id, { email: "provider-moved-inflight@example.invalid" });
        },
      },
    });

    expect(await sender.handle(id)).toBe("not_eligible");

    expect(mailed).toHaveLength(1);
    expect(link).not.toBe("");
    expect(await liveLinks(id)).toEqual([]);
    expect(await useLink(decodeURIComponent(link))).toEqual({ status: 400, code: "setup_token_invalid" });
  }, 120_000);

  it("retires the links and approvals of an account whose stored address could not be read and is replaced", async () => {
    const { id } = await member();
    const [row] = await getDb().select({ enc: users.emailEnc }).from(users).where(eq(users.id, id));
    await getDb().update(users).set({ emailEnc: damageEnvelope(row.enc as string) }).where(eq(users.id, id));
    const reset = await storeLink(id, "reset");
    const { open } = await mailedToTheOldAddress(id);

    const signedIn = await signIn(id, { email: "provider-repaired@example.invalid" });

    expect(signedIn.email).toBe("provider-repaired@example.invalid");
    expect(await liveLinks(id)).toEqual([]);
    expect((await approvalRow(open.id)).consumedAt).not.toBeNull();
    expect(await useLink(reset)).toEqual({ status: 400, code: "setup_token_invalid" });
  }, 120_000);
});

describe("a provider sign-in that changes no address", () => {
  const unchanged = [
    ["the same address", (address: string) => ({ email: address })],
    ["the same address in other case", (address: string) => ({ email: address.toUpperCase() })],
    ["only the verified flag", (address: string) => ({ email: address, emailVerified: false })],
    ["only the name", (address: string) => ({ email: address, displayName: "Someone Else Entirely" })],
  ] as const;

  it.each(unchanged)("retires nothing when it brings %s", async (_label, offer) => {
    const { id, address } = await member();
    const reset = await storeLink(id, "reset");
    const { open, approved } = await mailedToTheOldAddress(id);
    const before = await storedUser(id);

    await signIn(id, offer(address));

    expect(await liveLinks(id)).toHaveLength(3);
    expect((await approvalRow(open.id)).consumedAt).toBeNull();
    expect((await approvalRow(approved.id)).consumedAt).toBeNull();
    expect((await storedUser(id)).index).toBe(before.index);
    /* The twin of every refusal above: the link still works. */
    expect(await useLink(reset)).toMatchObject({ status: 200 });
  }, 120_000);

  it("retires nothing when the address is refused because another account holds it, and changes nothing", async () => {
    const { id } = await member();
    const reset = await storeLink(id, "reset");
    const { open } = await mailedToTheOldAddress(id);
    const before = await storedUser(id);

    const signedIn = await signIn(id, { email: fixture.users.owner.email });

    expect(signedIn.email).toBe(fixture.users.member.email);
    expect((await storedUser(id)).index).toBe(before.index);
    expect(await liveLinks(id)).toHaveLength(3);
    expect((await approvalRow(open.id)).consumedAt).toBeNull();
    expect(await useLink(reset)).toMatchObject({ status: 200 });
  }, 120_000);
});

/**
 * The two orders against a link being written. Each is driven, not hoped for:
 * the test takes the locks itself in real transactions, and waits until
 * PostgreSQL shows the other side queued behind an advisory lock before it
 * lets go. Neither may deadlock: both sides finish, and PostgreSQL's own
 * deadlock detector (error 40P01) never fires.
 */
async function advisoryWaiters(): Promise<number> {
  const rows = await getDb().execute(sql`
    select count(*)::int as waiting from pg_locks where locktype = 'advisory' and not granted
  `);
  return Number((rows[0] as { waiting: number } | undefined)?.waiting ?? 0);
}

async function anyWaiters(): Promise<number> {
  const rows = await getDb().execute(sql`select count(*)::int as waiting from pg_locks where not granted`);
  return Number((rows[0] as { waiting: number } | undefined)?.waiting ?? 0);
}

type Transaction = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];

async function holdOpen(first: (transaction: Transaction) => Promise<void>) {
  const ready = deferred<void>();
  const gate = deferred<void>();
  const done = getDb().transaction(async (transaction) => {
    await first(transaction);
    ready.resolve();
    await gate.promise;
  });
  done.catch(() => ready.resolve());
  await ready.promise;
  return { release: async () => { gate.resolve(); await done; } };
}

/** `queued` when the work waited behind an advisory lock, `finished` when it ran through without waiting. */
async function queuedOrFinished(work: Promise<unknown>): Promise<"queued" | "finished"> {
  let finished = false;
  work.then(() => { finished = true; }, () => { finished = true; });
  await until("the work queued behind an advisory lock or finished", async () => finished || await advisoryWaiters() >= 1);
  return finished ? "finished" : "queued";
}

describe("a provider sign-in against a link being written (lock order)", () => {
  it("waits for a link being written under the address lock, then retires it", async () => {
    const { id } = await member();
    /* The link is already written; the test holds the lock a link writer
       holds while it writes. (A row inserted inside this transaction would
       hold the account's row too, which would hide whether the sign-in waits
       for the address lock itself.) */
    await storeLink(id, "recovery");
    const held = await holdOpen(async (transaction) => {
      await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${userAddressLockKey(id)}, 0))`);
    });

    const signingIn = signIn(id, { email: "provider-lock-a@example.invalid" });
    signingIn.catch(() => {});
    try {
      expect(await queuedOrFinished(signingIn)).toBe("queued");
    } finally {
      await held.release();
    }
    await signingIn;

    expect(await liveLinks(id)).toEqual([]);
    expect((await storedUser(id)).index).toBe(await indexOf("provider-lock-a@example.invalid"));
  }, 120_000);

  it("holds the address lock while it writes: a link mailed to the old address is refused as address_changed", async () => {
    const { id } = await member();
    const oldIndex = (await storedUser(id)).index;
    /* Park the sign-in at its write by holding the account's row, so it is
       past every lock it takes when the link writer arrives. */
    const row = await holdOpen(async (transaction) => {
      await transaction.execute(sql`select 1 from users where id = ${id} for update`);
    });
    const signingIn = signIn(id, { email: "provider-lock-b@example.invalid" });
    signingIn.catch(() => {});
    await until("the sign-in waiting on the account's row", async () => await anyWaiters() >= 1);
    expect(await advisoryWaiters()).toBe(0);

    const minted = mintSetupToken("reset", undefined, HOUR_MS);
    const writing = persistSetupToken(id, minted, null, { sentToAddressIndex: oldIndex, sendConfirmed: false });
    writing.catch(() => {});
    try {
      /* The sign-in's wait on the row is one waiter; the writer queued behind
         it is the second, and it must be queued on the address lock. */
      let finished = false;
      writing.then(() => { finished = true; }, () => { finished = true; });
      await until("the link writer queued or finished", async () => finished || await anyWaiters() >= 2);
      expect(finished).toBe(false);
      expect(await advisoryWaiters()).toBe(1);
    } finally {
      await row.release();
    }
    await signingIn;

    await expect(writing).rejects.toMatchObject({ code: "address_changed", status: 409 });
    expect(await liveLinks(id)).toEqual([]);
  }, 120_000);
});
