import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db";
import {
  auditLog,
  imapIngestionMessages,
  imapRecipientAliases,
  mailInMailbox,
  mailInRelays,
  mailInSecrets,
  mailInSenderAddresses,
  users,
} from "@/db/schema";
import { endMaintenance, openMaintenanceWindow, readMaintenanceState } from "@/server/maintenance";
import { requireInstanceMetadataWriter } from "@/server/metadata/fields";
import { setMailboxSettings, type MailboxSettingsDependencies, type MailboxSettingsInput } from "@/server/mail-in/mailbox-settings";
import { RELAY_LISTENING, RELAY_NOT_USABLE, readRelaySettings } from "@/server/mail-in/relay-settings";
import { hasVerifiedSenderAddress, listSenderAddresses, seedSenderAddress, userForVerifiedSender, verifySenderAddress } from "@/server/mail-in/sender-addresses";
import { cleanupIntegrationEnvironment, createIntegrationFixture, type IntegrationFixture, type IntegrationSession } from "./support/fixtures";
import { callRoute, callRouteForSession, loadRoute } from "./support/request-event";
import { clearSending, setUpSending } from "./support/mail-sending-1629";
import { CHECKED_LANDING, NOT_VALID_LANDING, checkedLanding } from "./support/check-landing-2077";

/*
 * ADR-0017 decision 3, amended by decision 7c: the member's registered address
 * is their only sending address, and exactly one route sends the check email,
 * `POST /api/settings/mail-relay/verification`.
 *
 * Mail is captured at the lowest seam, the transport library itself, so these
 * cases say nothing about which module the route sends through. Nothing opens a
 * socket.
 */
const mail = vi.hoisted(() => ({
  sent: [] as Array<{ from: string; to: string; subject: string; text: string }>,
}));

vi.mock("nodemailer", () => {
  const createTransport = () => ({
    async sendMail(message: { from: string; to: string; subject: string; text: string }) {
      mail.sent.push({ from: message.from, to: message.to, subject: message.subject, text: message.text });
      return { messageId: "fixture" };
    },
    async verify() { return true; },
    close() {},
  });
  return { default: { createTransport }, createTransport };
});

const settings: MailboxSettingsInput = {
  host: "imap.example.test",
  port: 993,
  accountUser: "intake@example.test",
  mailbox: "INBOX",
  tlsServerName: "imap.example.test",
  providerProfile: "mailcow",
  trustedRecipientHeader: "X-Original-To",
  pollSeconds: 300,
  password: "fake-sender-check-password",
};
const providerReady: MailboxSettingsDependencies = { verifyImap: async () => "ready" };

const VERIFICATION_URL = "http://127.0.0.1:3000/api/settings/mail-relay/verification";
const VERIFY_URL = "http://127.0.0.1:3000/api/settings/mail-relay/verify";
const DAY_MS = 24 * 3_600_000;

/* Loaded inside the cases, not at module scope: until the route exists, a
   missing module must fail the case that needs it, not the whole file. */
const verificationRoute = async () => (await loadRoute("settings/mail-relay/verification")).POST;
const verifyRoute = async () => (await loadRoute("settings/mail-relay/verify")).GET;

let fixture: IntegrationFixture;

beforeEach(async () => {
  mail.sent.length = 0;
  fixture = await createIntegrationFixture("sender-check");
  /* Outgoing mail is the sending row since #1629, not SMTP_* (ADR-0017 amendment). */
  await setUpSending(fixture.users.admin.id);
});

afterEach(async () => {
  vi.useRealTimers();
  const db = getDb();
  await db.delete(imapRecipientAliases);
  await db.delete(mailInSenderAddresses);
  await db.delete(mailInRelays);
  await db.update(mailInMailbox).set({ passwordSecretId: null, aliasKeySecretId: null });
  await db.delete(mailInMailbox);
  await clearSending();
  await db.delete(mailInSecrets);
  await db.delete(auditLog);
  await fixture.cleanup();
});

afterAll(async () => {
  await cleanupIntegrationEnvironment();
});

async function send(session: IntegrationSession, init: { body?: BodyInit; headers?: Record<string, string> } = {}) {
  return callRouteForSession(await verificationRoute(), session, {
    url: VERIFICATION_URL,
    method: "POST",
    headers: init.headers,
    body: init.body ?? null,
  });
}

const rowsOf = (userId: string) => getDb().select().from(mailInSenderAddresses).where(eq(mailInSenderAddresses.userId, userId));

async function markVerified(userId: string) {
  await getDb().update(mailInSenderAddresses).set({ verifiedAt: new Date() }).where(eq(mailInSenderAddresses.userId, userId));
}

/* The check email is limited to one per 60 seconds per member (#1403), so a
   case that asks twice lets the clock pass between the asks. Only `Date` is
   faked, as in mail-relay-verification-limit.test.ts. */
function passMinute() {
  if (!vi.isFakeTimers()) vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(Date.now() + 61_000));
}

function tokenIn(text: string): string {
  const match = /token=([A-Za-z0-9_-]+)/.exec(text);
  if (!match) throw new Error("the check email carried no link token");
  return match[1];
}

/** Opens a link as the member does: signed in, a plain GET. */
async function openLink(session: IntegrationSession, token: string) {
  return callRoute(await verifyRoute(), {
    url: `${VERIFY_URL}?token=${encodeURIComponent(token)}`,
    headers: { cookie: session.headers.cookie },
  });
}

/** Changes the account's registered address the way the account stores it (encrypted, with its index). */
async function changeRegisteredAddress(userId: string, email: string) {
  const cipher = await requireInstanceMetadataWriter();
  await getDb().update(users).set({
    emailEnc: cipher.encryptText("users.email", userId, email),
    emailIndex: cipher.emailIndex(email),
  }).where(eq(users.id, userId));
}

describe("POST /api/settings/mail-relay/verification (decision 7c)", () => {
  it("refuses a request with no session, and sends nothing", async () => {
    const response = await callRoute(await verificationRoute(), { url: VERIFICATION_URL, method: "POST" });
    expect(response.status).toBe(401);
    expect(mail.sent).toEqual([]);
  });

  it("sends a signed-out reader of the emailed link to sign in, and back to the same link afterwards", async () => {
    const response = await callRoute(await verifyRoute(), { url: `${VERIFY_URL}?token=abc` });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`/login?returnTo=${encodeURIComponent("/api/settings/mail-relay/verify?token=abc")}`);
  });

  it("refuses a session without the CSRF token, and sends nothing", async () => {
    const session = await fixture.session("member");
    const { "x-csrf-token": _omitted, ...withoutCsrf } = session.headers;
    const response = await callRoute(await verificationRoute(), { url: VERIFICATION_URL, method: "POST", headers: withoutCsrf });
    expect(response.status).toBe(403);
    expect(mail.sent).toEqual([]);
  });

  it("sends one check email to the registered address and answers 202 with that address and an expiry", async () => {
    const session = await fixture.session("member");
    await seedSenderAddress(fixture.users.member.id);
    const before = Date.now();

    const response = await send(session);

    expect(response.status).toBe(202);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const body = await response.json() as { address: string; expiresAt: string };
    expect(Object.keys(body).sort()).toEqual(["address", "expiresAt"]);
    expect(body.address).toBe(fixture.users.member.email);
    const expires = Date.parse(body.expiresAt);
    expect(expires).toBeGreaterThan(before);
    expect(expires).toBeLessThanOrEqual(Date.now() + DAY_MS);

    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0].to).toBe(fixture.users.member.email);
    expect(mail.sent[0].from).toBe("Orbit <orbit@example.test>");
    expect(mail.sent[0].text).toContain("/api/settings/mail-relay/verify?token=");
    expect(await hasVerifiedSenderAddress(fixture.users.member.id)).toBe(false);
  });

  it("seeds the registered address first when the member has no row yet", async () => {
    const session = await fixture.session("member");
    expect(await rowsOf(fixture.users.member.id)).toEqual([]);

    const response = await send(session);

    expect(response.status).toBe(202);
    expect(await rowsOf(fixture.users.member.id)).toHaveLength(1);
    expect(mail.sent.map((message) => message.to)).toEqual([fixture.users.member.email]);
  });

  it("names the other member's address nowhere: each member's check goes to their own registered address", async () => {
    const first = await fixture.session("member");
    const second = await fixture.session("owner");

    expect((await send(first)).status).toBe(202);
    expect((await send(second)).status).toBe(202);

    expect(mail.sent.map((message) => message.to)).toEqual([fixture.users.member.email, fixture.users.owner.email]);
  });

  it("ignores a body that names another address: the check still goes to the registered address only", async () => {
    const session = await fixture.session("member");
    const elsewhere = "harlow-elsewhere@example.test";

    const response = await send(session, {
      body: JSON.stringify({ address: elsewhere, to: elsewhere, email: elsewhere, userId: fixture.users.owner.id }),
      headers: { "content-type": "application/json" },
    });

    expect(response.status).toBe(202);
    expect((await response.json() as { address: string }).address).toBe(fixture.users.member.email);
    expect(mail.sent.map((message) => message.to)).toEqual([fixture.users.member.email]);
    expect(await rowsOf(fixture.users.owner.id)).toEqual([]);
    expect(await userForVerifiedSender(elsewhere)).toBeUndefined();
    expect(await rowsOf(fixture.users.member.id)).toHaveLength(1);
  });

  it("does not read the body at all: an unparseable one changes nothing", async () => {
    const session = await fixture.session("member");

    const response = await send(session, { body: "{ this is not json", headers: { "content-type": "application/json" } });

    expect(response.status).toBe(202);
    expect(mail.sent.map((message) => message.to)).toEqual([fixture.users.member.email]);
  });

  it("answers 409 sender_already_verified once the address is checked, and sends nothing more", async () => {
    const session = await fixture.session("member");
    await seedSenderAddress(fixture.users.member.id);
    await markVerified(fixture.users.member.id);

    const response = await send(session);

    expect(response.status).toBe(409);
    expect((await response.json() as { error: { code: string } }).error.code).toBe("sender_already_verified");
    expect(mail.sent).toEqual([]);
  });

  it("leaves one row for the member however often the check is asked for", async () => {
    const session = await fixture.session("member");

    for (let attempt = 0; attempt < 3; attempt += 1) {
      passMinute();
      expect((await send(session)).status).toBe(202);
    }

    expect(await rowsOf(fixture.users.member.id)).toHaveLength(1);
    expect(mail.sent).toHaveLength(3);
  });

  it("makes the link from the newest email the only one that works", async () => {
    const session = await fixture.session("member");
    expect((await send(session)).status).toBe(202);
    passMinute();
    expect((await send(session)).status).toBe(202);
    const [older, newer] = mail.sent.map((message) => tokenIn(message.text));

    const stale = await openLink(session, older);
    expect(stale.headers.get("location")).toBe(NOT_VALID_LANDING);
    expect(await hasVerifiedSenderAddress(fixture.users.member.id)).toBe(false);

    const fresh = await openLink(session, newer);
    expect(fresh.headers.get("location")).toBe(checkedLanding((await rowsOf(fixture.users.member.id))[0].id));
    expect(await hasVerifiedSenderAddress(fixture.users.member.id)).toBe(true);
  });

  it("SEC-P1/1: during maintenance a member opening the emailed link does not verify the address", async () => {
    const session = await fixture.session("member");
    expect((await send(session)).status).toBe(202);
    const token = tokenIn(mail.sent[0].text);
    const state = await readMaintenanceState();
    const opened = await openMaintenanceWindow(fixture.users.admin.id, state.version, { body: "Planned upgrade underway.", expectedEndAt: null });
    try {
      const response = await openLink(session, token);
      expect(response.headers.get("location")).toBe("/maintenance");
      expect(await hasVerifiedSenderAddress(fixture.users.member.id)).toBe(false);
    } finally {
      await endMaintenance(fixture.users.admin.id, opened.version);
    }
  });

  it("lands the reader on the check's own screen (#2077): the checked row's id with the count, or the bare landing", async () => {
    const member = await fixture.session("member");
    const owner = await fixture.session("owner");
    expect((await send(member)).status).toBe(202);
    const token = tokenIn(mail.sent[0].text);

    expect((await openLink(owner, token)).headers.get("location")).toBe(NOT_VALID_LANDING);
    expect((await openLink(member, token)).headers.get("location")).toBe(checkedLanding((await rowsOf(fixture.users.member.id))[0].id, 0));
  });

  it("verifies through the emailed link, only for the member who is signed in, and then refuses a second send", async () => {
    const member = await fixture.session("member");
    const owner = await fixture.session("owner");
    expect((await send(member)).status).toBe(202);
    const token = tokenIn(mail.sent[0].text);

    const wrongMember = await openLink(owner, token);
    expect(wrongMember.status).toBe(303);
    expect(wrongMember.headers.get("location")).toBe(NOT_VALID_LANDING);
    expect(await hasVerifiedSenderAddress(fixture.users.member.id)).toBe(false);
    expect(await userForVerifiedSender(fixture.users.member.email)).toBeUndefined();

    const rightMember = await openLink(member, token);
    expect(rightMember.status).toBe(303);
    expect(rightMember.headers.get("location")).toMatch(CHECKED_LANDING);
    expect(await hasVerifiedSenderAddress(fixture.users.member.id)).toBe(true);

    const again = await send(member);
    expect(again.status).toBe(409);
    expect(mail.sent).toHaveLength(1);
  });

  it("starts verification over when the registered address changes", async () => {
    const session = await fixture.session("member");
    const oldAddress = fixture.users.member.email;
    const newAddress = "harlow-new-address@example.test";
    expect((await send(session)).status).toBe(202);
    await openLink(session, tokenIn(mail.sent[0].text));
    expect(await userForVerifiedSender(oldAddress)).toBe(fixture.users.member.id);
    mail.sent.length = 0;

    await changeRegisteredAddress(fixture.users.member.id, newAddress);
    passMinute();
    const response = await send(session);

    expect(response.status).toBe(202);
    expect((await response.json() as { address: string }).address).toBe(newAddress);
    expect(mail.sent.map((message) => message.to)).toEqual([newAddress]);
    expect(await rowsOf(fixture.users.member.id)).toHaveLength(1);
    expect(await hasVerifiedSenderAddress(fixture.users.member.id)).toBe(false);
    expect(await userForVerifiedSender(oldAddress)).toBeUndefined();
    expect(await userForVerifiedSender(newAddress)).toBeUndefined();
  });
});

describe("what a verified registered address attributes (unchanged by 7c)", () => {
  it("attributes to its member once checked, and to nobody before, nor for any other address", async () => {
    const address = fixture.users.member.email;
    await seedSenderAddress(fixture.users.member.id);
    expect(await userForVerifiedSender(address)).toBeUndefined();

    await markVerified(fixture.users.member.id);

    expect(await userForVerifiedSender(address)).toBe(fixture.users.member.id);
    expect(await userForVerifiedSender(address.toUpperCase())).toBe(fixture.users.member.id);
    expect(await userForVerifiedSender("harlow-someone-else@example.test")).toBeUndefined();
    expect(await userForVerifiedSender(`x${address}`)).toBeUndefined();
  });

  it("attributes nothing for a disabled account", async () => {
    await seedSenderAddress(fixture.users.disabled.id);
    await markVerified(fixture.users.disabled.id);
    expect(await userForVerifiedSender(fixture.users.disabled.email)).toBe(fixture.users.disabled.id);

    await fixture.disableUser("disabled");

    expect(await userForVerifiedSender(fixture.users.disabled.email)).toBeUndefined();
  });
});

describe("the relay settings read reports the one row's state (decision 7c)", () => {
  it("lists exactly one row, the registered address, and follows it from not-checked to link-sent to checked", async () => {
    const { listSenderAddresses } = await import("@/server/mail-in/sender-addresses");
    const session = await fixture.session("member");
    await seedSenderAddress(fixture.users.member.id);

    const unchecked = await listSenderAddresses(fixture.users.member.id);
    expect(unchecked).toHaveLength(1);
    expect(unchecked[0]).toMatchObject({ address: fixture.users.member.email, verified: false, verificationPending: false });

    expect((await send(session)).status).toBe(202);
    const sent = await listSenderAddresses(fixture.users.member.id);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ verified: false, verificationPending: true });

    await openLink(session, tokenIn(mail.sent[0].text));
    const checked = await listSenderAddresses(fixture.users.member.id);
    expect(checked).toHaveLength(1);
    expect(checked[0]).toMatchObject({ verified: true, verificationPending: false });
  });

  it("reports the relay unusable until the registered address is checked, then listening", async () => {
    await setMailboxSettings(fixture.users.admin.id, null, settings, providerReady);
    const session = await fixture.session("member");
    const member = { id: fixture.users.member.id, isInstanceAdmin: false };

    const before = await readRelaySettings(member);
    expect(before.listening).toBe(RELAY_NOT_USABLE);
    expect(await rowsOf(fixture.users.member.id)).toHaveLength(1);

    expect((await send(session)).status).toBe(202);
    await openLink(session, tokenIn(mail.sent[0].text));

    expect((await readRelaySettings(member)).listening).toBe(RELAY_LISTENING);
    expect(await rowsOf(fixture.users.member.id)).toHaveLength(1);
  });
});

/*
 * An address another member's row still claims makes the member's own row go
 * inert (no index, no check, no link) when their registered address moves
 * there. Moving back must make that row the member's again: the claim
 * restored, the check earned afresh. Otherwise the row reads as the
 * registered address, is listed and can be "checked", yet attributes nothing
 * (attribution matches on the index alone), and the address stays open to
 * another member.
 */
describe("a registered address that moves to a claimed address and back (#1316)", () => {
  const claimed = "harlow-claimed-elsewhere@example.test";
  const parked = "harlow-parked-elsewhere@example.test";

  /** M is checked for X; N's row claims Y; M moves to Y (and so goes inert). Returns M's session and X. */
  async function moveMemberOntoClaimedAddress() {
    await setMailboxSettings(fixture.users.admin.id, null, settings, providerReady);
    const member = { id: fixture.users.member.id, isInstanceAdmin: false };
    const other = { id: fixture.users.owner.id, isInstanceAdmin: false };
    const session = await fixture.session("member");
    const original = fixture.users.member.email;

    expect((await send(session)).status).toBe(202);
    await openLink(session, tokenIn(mail.sent[0].text));
    expect(await userForVerifiedSender(original)).toBe(fixture.users.member.id);
    mail.sent.length = 0;

    await changeRegisteredAddress(other.id, claimed);
    await readRelaySettings(other);
    /* Since 54553 only a VERIFIED row claims an address: N has proved Y. */
    await getDb().update(mailInSenderAddresses).set({ verifiedAt: new Date() }).where(eq(mailInSenderAddresses.userId, other.id));
    await changeRegisteredAddress(other.id, parked);

    await changeRegisteredAddress(member.id, claimed);
    await readRelaySettings(member);
    return { session, member, original };
  }

  it("gives the member's row its claim back, unchecked, when the registered address returns", async () => {
    const { member, original } = await moveMemberOntoClaimedAddress();

    await changeRegisteredAddress(member.id, original);
    await readRelaySettings(member);

    const rows = await rowsOf(member.id);
    expect(rows).toHaveLength(1);
    const listed = await listSenderAddresses(member.id);
    expect(listed).toHaveLength(1);
    expect(listed[0].address).toBe(original);
    const cipher = await requireInstanceMetadataWriter();
    expect(rows[0].addressIndex).toBe(cipher.senderAddressIndex(original));
    expect(rows[0].verifiedAt).toBeNull();
  });

  it("attributes the returned address to the member once the check link is opened", async () => {
    const { session, member, original } = await moveMemberOntoClaimedAddress();
    await changeRegisteredAddress(member.id, original);
    await readRelaySettings(member);

    passMinute();
    expect((await send(session)).status).toBe(202);
    const opened = await openLink(session, tokenIn(mail.sent[0].text));

    expect(opened.headers.get("location")).toMatch(CHECKED_LANDING);
    expect(await userForVerifiedSender(original)).toBe(member.id);
  });

  it("guard: while the address is claimed by another, the member lists no address and keeps their send times", async () => {
    const { member } = await moveMemberOntoClaimedAddress();

    expect(await listSenderAddresses(member.id)).toEqual([]);
    expect((await readRelaySettings(member)).sender).toBeNull();
    const rows = await rowsOf(member.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].checkSentAt.length).toBeGreaterThan(0);
    expect(rows[0].addressIndex).toBeNull();
    expect(rows[0].verifiedAt).toBeNull();
  });
});

/*
 * #2077: the check link lands on its own screen.
 *
 * Names this file fixes for the build (the spec leaves them open):
 *  - the landing is /settings/mail/checked; a checked link answers 303 to
 *    /settings/mail/checked?id=<row id>&released=<n>, and every invalid link
 *    answers 303 to /settings/mail/checked with no query at all;
 *  - verifySenderAddress resolves to the row's view as before, plus
 *    `released`: the number of held messages the check released;
 *  - the landing's server load is web/src/routes/settings/mail/checked/
 *    +page.server.js, `load({ url, locals })` with the member on
 *    `locals.session.user`; it answers `{ state: "checked", address,
 *    released, displayName }` or `{ state: "invalid", address: null,
 *    released: 0, displayName }`. It reads the member's own rows only, and a
 *    row that is not checked yet is not valid either.
 */
const landingLoad = async () => {
  const specifier = new URL("../../web/src/routes/settings/mail/checked/+page.server.js", import.meta.url).href;
  // chunk-inputs: web/src/routes/settings/mail/checked/+page.server.js
  return (await import(/* @vite-ignore */ specifier)).load as (event: unknown) => Promise<Record<string, unknown>>;
};

async function holdMessages(userId: string, senderAddressId: string, count: number, firstUid = 1) {
  for (let uid = firstUid; uid < firstUid + count; uid += 1) {
    await getDb().insert(imapIngestionMessages).values({
      mailbox: "INBOX",
      mailboxUidValidity: "9001",
      mailboxUid: uid,
      recipientAliasSha256: uid.toString(16).padStart(64, "1"),
      userId,
      expiresAt: new Date(Date.now() + 30 * DAY_MS),
      status: "held",
      receiptStatus: "processing",
      heldSenderAddressId: senderAddressId,
    });
  }
}

describe("the check link lands on its own screen (#2077)", () => {
  afterEach(async () => {
    await getDb().delete(imapIngestionMessages);
  });

  /** The member asks for a check; returns their session, row id and the link's token. */
  async function askedCheck(role: "member" | "owner" = "member") {
    const session = await fixture.session(role);
    expect((await send(session)).status).toBe(202);
    const token = tokenIn(mail.sent[mail.sent.length - 1].text);
    const [row] = await rowsOf(fixture.users[role].id);
    return { session, token, rowId: row.id };
  }

  it("verifySenderAddress returns the row and the number of held messages it released", async () => {
    const { token, rowId } = await askedCheck();
    await holdMessages(fixture.users.member.id, rowId, 2);

    const result = await verifySenderAddress(fixture.users.member.id, token);

    expect(result.id).toBe(rowId);
    expect(result.verified).toBe(true);
    expect(result.released).toBe(2);
  });

  it("returns 0 when nothing was waiting, and counts only this member's mail under this row", async () => {
    const { token } = await askedCheck();
    await seedSenderAddress(fixture.users.owner.id);
    const [ownersRow] = await rowsOf(fixture.users.owner.id);
    await holdMessages(fixture.users.owner.id, ownersRow.id, 3, 10);

    const result = await verifySenderAddress(fixture.users.member.id, token);

    expect(result.released).toBe(0);
  });

  it("a checked link answers 303 to the landing with the row id and 0 released when nothing waited", async () => {
    const { session, token, rowId } = await askedCheck();

    const response = await openLink(session, token);

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`/settings/mail/checked?id=${rowId}&released=0`);
  });

  it.each([1, 3])("a checked link carries the %i held message(s) it released", async (waiting) => {
    const { session, token, rowId } = await askedCheck();
    await holdMessages(fixture.users.member.id, rowId, waiting);

    const response = await openLink(session, token);

    expect(response.headers.get("location")).toBe(`/settings/mail/checked?id=${rowId}&released=${waiting}`);
  });

  it("every invalid link (unknown, expired, used, another member's) gives the same redirect, byte for byte, with no id and no count", async () => {
    const { session, token, rowId } = await askedCheck();
    const owner = await fixture.session("owner");
    const answer = async (response: Response) => ({
      status: response.status,
      headers: [...response.headers.entries()].sort(),
      body: await response.text(),
    });

    const unknown = await answer(await openLink(session, "not-a-real-token-at-all"));
    const anotherMembers = await answer(await openLink(owner, token));
    expect(await hasVerifiedSenderAddress(fixture.users.member.id)).toBe(false);

    await getDb().update(mailInSenderAddresses).set({ verificationExpiresAt: new Date(Date.now() - 60_000) }).where(eq(mailInSenderAddresses.id, rowId));
    const expired = await answer(await openLink(session, token));
    await getDb().update(mailInSenderAddresses).set({ verificationExpiresAt: new Date(Date.now() + DAY_MS) }).where(eq(mailInSenderAddresses.id, rowId));

    expect(await openLink(session, token).then((one) => one.headers.get("location"))).toMatch(CHECKED_LANDING);
    const used = await answer(await openLink(session, token));

    for (const one of [unknown, anotherMembers, expired, used]) expect(one).toEqual(unknown);
    expect(unknown.status).toBe(303);
    expect(unknown.headers).toContainEqual(["location", NOT_VALID_LANDING]);
    expect(NOT_VALID_LANDING).not.toContain("?");
    expect(await rowsOf(fixture.users.owner.id)).toEqual([]);
  });

  it("signed out it still sends the reader to sign in and back, and does not spend the link", async () => {
    const { session, token, rowId } = await askedCheck();

    const signedOut = await callRoute(await verifyRoute(), { url: `${VERIFY_URL}?token=${encodeURIComponent(token)}` });
    expect(signedOut.status).toBe(303);
    expect(signedOut.headers.get("location")).toBe(`/login?returnTo=${encodeURIComponent(`/api/settings/mail-relay/verify?token=${token}`)}`);
    expect(await hasVerifiedSenderAddress(fixture.users.member.id)).toBe(false);

    expect((await openLink(session, token)).headers.get("location")).toBe(checkedLanding(rowId, 0));
  });

  it("an invalid link does not send the reader to Settings, and never to ?sender=", async () => {
    const { session } = await askedCheck();
    const location = (await openLink(session, "nope")).headers.get("location") ?? "";
    expect(location).not.toContain("sender=");
    expect(location.startsWith("/settings?")).toBe(false);
  });
});

describe("the landing reads the signed-in member's own rows only (#2077)", () => {
  /* The page's `fetch` (#1326): the engine's own route, asked with the member's cookie. */
  const eventFor = async (userId: string, search: string, displayName = "Ned Harlow") => {
    const member = await fixture.session("member");
    return {
      url: new URL(`http://127.0.0.1:3000/settings/mail/checked${search}`),
      locals: { session: { user: { id: userId, displayName } } },
      fetch: async (path: string) => callRouteForSession((await loadRoute(path.replace(/^\/api\//u, ""))).GET, member, { url: `http://127.0.0.1:3000${path}` }),
    };
  };

  async function checkedRow(role: "member" | "owner") {
    const session = await fixture.session(role);
    expect((await send(session)).status).toBe(202);
    const token = tokenIn(mail.sent[mail.sent.length - 1].text);
    const [row] = await rowsOf(fixture.users[role].id);
    await openLink(session, token);
    return row.id;
  }

  it("shows the checked address and the count for the member's own checked row", async () => {
    const rowId = await checkedRow("member");

    const data = await (await landingLoad())(await eventFor(fixture.users.member.id, `?id=${rowId}&released=2`));

    expect(data).toMatchObject({ state: "checked", address: fixture.users.member.email, released: 2 });
  });

  it("reads a count that is not a number as 0", async () => {
    const rowId = await checkedRow("member");

    const data = await (await landingLoad())(await eventFor(fixture.users.member.id, `?id=${rowId}&released=lots`));

    expect(data).toMatchObject({ state: "checked", released: 0 });
  });

  it("shows the not-valid screen for another member's row id, and never names that address or id", async () => {
    const ownersRow = await checkedRow("owner");

    const data = await (await landingLoad())(await eventFor(fixture.users.member.id, `?id=${ownersRow}&released=1`));

    expect(data).toMatchObject({ state: "invalid", address: null, released: 0 });
    const said = JSON.stringify(data);
    expect(said).not.toContain(fixture.users.owner.email);
    expect(said).not.toContain(ownersRow);
  });

  it.each([
    ["a missing id", "?released=1"],
    ["an id that is no row", "?id=00000000-0000-4000-8000-000000000000&released=1"],
    ["an id that is not an id at all", "?id=%27%3B--&released=1"],
    ["no query", ""],
  ])("shows the not-valid screen for %s", async (_name, search) => {
    await checkedRow("member");

    const data = await (await landingLoad())(await eventFor(fixture.users.member.id, search));

    expect(data).toMatchObject({ state: "invalid", address: null, released: 0 });
  });

  it("shows the not-valid screen for the member's own row while it is not checked yet", async () => {
    const session = await fixture.session("member");
    expect((await send(session)).status).toBe(202);
    const [row] = await rowsOf(fixture.users.member.id);

    const data = await (await landingLoad())(await eventFor(fixture.users.member.id, `?id=${row.id}&released=0`));

    expect(data).toMatchObject({ state: "invalid", address: null });
    expect(JSON.stringify(data)).not.toContain(fixture.users.member.email);
  });

  it("says the signed-in member's name to the not-valid screen", async () => {
    const data = await (await landingLoad())(await eventFor(fixture.users.member.id, "", "Ned Harlow"));

    expect(data.displayName).toBe("Ned Harlow");
  });
});
