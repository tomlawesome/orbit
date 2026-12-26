import { eq } from "drizzle-orm";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { getDb } from "@/db";
import { auditLog, instanceContact, localCredentials } from "@/db/schema";
import { hashPassword } from "@/lib/auth/password";
import { getAuthConfig } from "@/lib/env";
import {
  cleanupIntegrationEnvironment,
  createIntegrationFixture,
  type IntegrationSession,
} from "./support/fixtures";
import { clearMailState, clearSending, fakeTransporter, setUpSending } from "./support/mail-sending-1629";
import { callRoute, callRouteForSession, loadRoute } from "./support/request-event";

const mocks = vi.hoisted(() => ({ createTransport: vi.fn() }));
vi.mock("nodemailer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("nodemailer")>();
  const replaced = { ...actual, createTransport: mocks.createTransport };
  return { ...replaced, default: { ...actual.default, createTransport: mocks.createTransport } };
});

/**
 * The instance's one public contact address against PostgreSQL (#860): what
 * only a real database and a real, unauthenticated public route can show —
 * that the signed-out door reads exactly what an administrator set, never
 * any account's own email, and that a rejected value never reaches the row.
 *
 * #788's own state machine is pinned in tests/unit/door-state.test.mjs
 * without a database; this file exists to prove the one thing that needs
 * one: `/api/auth/availability` — the public endpoint the door reads — is
 * wired to the same row `/api/admin/contact` writes.
 */
const CONTACT_URL = "http://127.0.0.1:3000/api/admin/contact";
const AVAILABILITY_URL = "http://127.0.0.1:3000/api/auth/availability";

const { GET: readContact, POST: writeContact } = await loadRoute("admin/contact");
const { GET: readAvailability } = await loadRoute("auth/availability");

afterAll(async () => {
  await cleanupIntegrationEnvironment();
});

type Contact = { address: string | null; version: number; updatedAt: string };

async function read(session: IntegrationSession): Promise<{ status: number; contact: Contact | null }> {
  const response = await callRouteForSession(readContact, session, { url: CONTACT_URL });
  const body = await response.json() as { contact?: Contact | null };
  return { status: response.status, contact: body.contact ?? null };
}

async function write(session: IntegrationSession, body: unknown) {
  const response = await callRouteForSession(writeContact, session, {
    url: CONTACT_URL,
    method: "POST",
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as { contact?: Contact; error?: { code: string } } };
}

async function signedOutRead(): Promise<{ configured: boolean; contactAddress: string | null }> {
  const response = await callRoute(readAvailability, { url: AVAILABILITY_URL });
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return response.json();
}

describe("PostgreSQL public-contact-address contracts (#860)", () => {
  it("sets, changes and clears the address, each read back from the signed-out door", async () => {
    const fixture = await createIntegrationFixture("contact-journeys");
    const admin = await fixture.session("admin");

    // The singleton row is shared with the rest of this file (it is a
    // real, unconditionally-seeded singleton, the same shape as
    // instance_maintenance, not a per-fixture row); starting from a clean
    // slate here rather than assuming one is what keeps this test order-
    // independent. Migration-time "an upgrade leaves it unset" is proven
    // where it belongs, against a fresh database, in migrations.test.ts.
    const initial = await read(admin);
    expect(initial.status).toBe(200);
    const clean = initial.contact!.address === null
      ? initial.contact!
      : (await write(admin, { action: "clear", expectedVersion: initial.contact!.version })).body.contact!;
    expect(clean.address).toBeNull();
    expect((await signedOutRead()).contactAddress).toBeNull();

    const set = await write(admin, { action: "set", expectedVersion: clean.version, address: "Ops@Example.com" });
    expect(set.status).toBe(200);
    expect(set.body.contact?.address).toBe("ops@example.com");
    expect((await signedOutRead()).contactAddress).toBe("ops@example.com");

    const changed = await write(admin, { action: "set", expectedVersion: set.body.contact!.version, address: "help@example.org" });
    expect(changed.status).toBe(200);
    expect(changed.body.contact?.address).toBe("help@example.org");
    expect((await signedOutRead()).contactAddress).toBe("help@example.org");

    const cleared = await write(admin, { action: "clear", expectedVersion: changed.body.contact!.version });
    expect(cleared.status).toBe(200);
    expect(cleared.body.contact?.address).toBeNull();
    expect((await signedOutRead()).contactAddress).toBeNull();
  });

  it("never lets any account's own email reach the signed-out surface", async () => {
    const fixture = await createIntegrationFixture("contact-no-account-email");
    const admin = await fixture.session("admin");

    // The published address is deliberately unrelated to any account's own
    // email, so a bug that defaulted from (or fell back to) one would be
    // caught below by the values simply not matching.
    const current = await read(admin);
    await write(admin, {
      action: "set",
      expectedVersion: current.contact!.version,
      address: "public-contact@example.invalid",
    });

    const signedOut = await signedOutRead();
    expect(signedOut.contactAddress).toBe("public-contact@example.invalid");
    expect(signedOut.contactAddress).not.toBe(fixture.users.admin.email);
    expect(signedOut.contactAddress).not.toBe(fixture.users.owner.email);
    // The whole body is bounded to these five fields (door-state.js's
    // availabilityOf reads only some of them, but the route itself is
    // asserted here too): nothing about any account rides along on this
    // read. `phase` joined them in #869 and is deliberately inside the bound
    // rather than outside it — it is one of two words, "starting" or
    // "running", and names neither a subsystem nor an error, so it tells a
    // signed-out visitor when the door is worth polling and nothing else.
    // `claimed` and `methods` joined them in M7 by ADR-0023 §1: whether the
    // instance has a primary administrator, and which methods it can offer
    // at all. Neither says whether any account exists or which one, and
    // `claimed` never carries anything about the claim code, which lives
    // only in the container's own log. `encryptionKey` joined them in #1405:
    // "usable" or "unusable", so the door can send a visitor to the
    // maintenance screen; a locked instance is already visible to anyone
    // as that screen, so the word tells them nothing more. Widening this
    // list is a decision about an unauthenticated surface; make it here, on
    // purpose, or not at all.
    expect(Object.keys(signedOut).sort()).toEqual(["claimed", "configured", "contactAddress", "encryptionKey", "methods", "phase"]);
  });

  // T-Q4 (#1151): this used to be named "reflects whether authentication is
  // configured, without ever naming why not", promising coverage of the
  // false case this test never exercises -- the comment below already
  // explains why that case is left to door-state.test.mjs instead. Renamed
  // to match what the body actually proves.
  it("reflects that authentication is configured, in this always-valid environment", async () => {
    // A real, valid auth configuration is already loaded by the integration
    // harness (createIntegrationFixture depends on it), so this environment
    // always answers `configured: true`; the false branch and its message
    // shape are covered at the unit level (door-state.test.mjs,
    // availability +server.js's own try/catch has no branch left untested
    // here worth standing up a broken OIDC config for).
    expect(() => getAuthConfig()).not.toThrow();
    const signedOut = await signedOutRead();
    expect(signedOut.configured).toBe(true);
  });

  it("does not save a rejected value, and the row keeps its previous version", async () => {
    const fixture = await createIntegrationFixture("contact-rejected");
    const admin = await fixture.session("admin");
    const current = await read(admin);
    await write(admin, { action: "set", expectedVersion: current.contact!.version, address: "kept@example.com" });
    const beforeRejection = await read(admin);

    const rejected = await write(admin, {
      action: "set",
      expectedVersion: beforeRejection.contact!.version,
      address: "not-an-address",
    });
    expect(rejected.status).toBe(422);
    expect(rejected.body.error?.code).toBe("instance_contact_address_invalid");

    const after = await read(admin);
    expect(after.contact).toEqual(beforeRejection.contact);
    expect((await signedOutRead()).contactAddress).toBe("kept@example.com");
  });

  it("refuses a stale version rather than silently overwriting a concurrent change", async () => {
    const fixture = await createIntegrationFixture("contact-stale-version");
    const admin = await fixture.session("admin");
    const current = await read(admin);
    const first = await write(admin, { action: "set", expectedVersion: current.contact!.version, address: "first@example.com" });

    const stale = await write(admin, { action: "set", expectedVersion: current.contact!.version, address: "second@example.com" });
    expect(stale.status).toBe(409);
    expect(stale.body.error?.code).toBe("instance_contact_version_conflict");
    expect((await signedOutRead()).contactAddress).toBe(first.body.contact?.address);
  });

  it("refuses a non-administrator, and answers nothing without a session or a CSRF token", async () => {
    const fixture = await createIntegrationFixture("contact-refused");
    const member = await fixture.session("member");
    const config = getAuthConfig();
    const before = (await signedOutRead()).contactAddress;

    const asMember = await read(member);
    expect(asMember.status).toBe(403);
    const writeAsMember = await write(member, { action: "set", expectedVersion: 1, address: "sneaky@example.com" });
    expect(writeAsMember.status).toBe(403);

    const anonymousRead = await callRoute(readContact, { url: CONTACT_URL });
    expect(anonymousRead.status).toBe(401);

    const anonymousWrite = await callRoute(writeContact, {
      url: CONTACT_URL,
      method: "POST",
      body: JSON.stringify({ action: "set", expectedVersion: 1, address: "sneaky@example.com" }),
      headers: { origin: config.appUrl.origin, "sec-fetch-site": "same-origin" },
    });
    expect(anonymousWrite.status).toBe(401);

    // None of the refused calls above changed anything.
    expect((await signedOutRead()).contactAddress).toBe(before);
  });

  it("audits a set and a clear against the row's own stable id, distinct from any household", async () => {
    const fixture = await createIntegrationFixture("contact-audit");
    const admin = await fixture.session("admin");
    const current = await read(admin);
    await write(admin, { action: "set", expectedVersion: current.contact!.version, address: "ops@example.com" });

    const [row] = await getDb().select({ id: instanceContact.id }).from(instanceContact).limit(1);
    const audits = await getDb().select({ action: auditLog.action, householdId: auditLog.householdId })
      .from(auditLog).where(eq(auditLog.entityId, row.id));
    expect(audits.map((entry) => entry.action)).toContain("instance_contact_address_set");
    expect(audits.every((entry) => entry.householdId === null)).toBe(true);
  });
});


/**
 * #2172, ADR-0053 section 7 and build step 7: `methods.passwordReset` is true
 * when mail is configured and local accounts are on, false without mail, and
 * says the same to everybody. Mail is set up and taken away through the real
 * sending settings, with only nodemailer's transport stood in.
 */
describe("methods.passwordReset against PostgreSQL (#2172)", () => {
  type Methods = { passwordReset?: boolean; secondFactor: boolean; localAccounts: boolean };

  afterEach(async () => {
    await clearMailState();
  });

  async function methodsAsked(headers: Record<string, string> = {}, query = ""): Promise<Methods> {
    const response = await callRoute(readAvailability, { url: `${AVAILABILITY_URL}${query}`, headers });
    expect(response.status).toBe(200);
    return ((await response.json()) as { methods: Methods }).methods;
  }

  async function withLocalAccount(userId: string): Promise<void> {
    await getDb().insert(localCredentials).values({ userId, passwordHash: await hashPassword("a-password-set-earlier") });
  }

  it("is true with mail configured and a local account, false once the mail settings are gone, and secondFactor says the same of mail", async () => {
    mocks.createTransport.mockImplementation(() => fakeTransporter());
    const fixture = await createIntegrationFixture("availability-reset");
    const admin = await fixture.session("admin");
    await withLocalAccount(fixture.users.member.id);

    await clearSending();
    expect(await methodsAsked()).toMatchObject({ localAccounts: true, passwordReset: false, secondFactor: false });

    await setUpSending(admin.userId);
    expect(await methodsAsked()).toMatchObject({ localAccounts: true, passwordReset: true, secondFactor: true });

    await clearSending();
    expect(await methodsAsked()).toMatchObject({ passwordReset: false, secondFactor: false });
  }, 60_000);

  it("with mail on, is false while no account has a password and true once one has", async () => {
    mocks.createTransport.mockImplementation(() => fakeTransporter());
    const fixture = await createIntegrationFixture("availability-reset-accounts");
    const admin = await fixture.session("admin");
    await getDb().delete(localCredentials);
    await setUpSending(admin.userId);

    expect(await methodsAsked()).toMatchObject({ localAccounts: false, passwordReset: false });

    await withLocalAccount(fixture.users.member.id);
    expect(await methodsAsked()).toMatchObject({ localAccounts: true, passwordReset: true });
  }, 60_000);

  it("gives every caller the same answer, whatever cookie, address or query is sent", async () => {
    mocks.createTransport.mockImplementation(() => fakeTransporter());
    const fixture = await createIntegrationFixture("availability-reset-same");
    const admin = await fixture.session("admin");
    const member = await fixture.session("member");
    await withLocalAccount(fixture.users.member.id);
    await setUpSending(admin.userId);

    const anonymous = await methodsAsked();
    expect(anonymous.passwordReset).toBe(true);
    expect(await methodsAsked(admin.headers)).toEqual(anonymous);
    expect(await methodsAsked(member.headers)).toEqual(anonymous);
    expect(await methodsAsked({ cookie: "orbit_session=not-a-session" })).toEqual(anonymous);
    expect(await methodsAsked({}, `?email=${encodeURIComponent(fixture.users.admin.email)}&userId=${fixture.users.admin.id}`)).toEqual(anonymous);
    expect(await methodsAsked({ "x-forwarded-for": "192.0.2.9" })).toEqual(anonymous);
  }, 60_000);
});
