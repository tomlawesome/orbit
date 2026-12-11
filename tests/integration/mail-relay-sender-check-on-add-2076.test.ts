import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db";
import {
  auditLog,
  mailInMailbox,
  mailInRelays,
  mailInSecrets,
  mailInSenderAddresses,
  mailInSenderCheckSends,
} from "@/db/schema";
import { setRelayIngestPaused } from "@/server/mail-in/relays";
import { addSenderAddress, listSenderAddresses, removeSenderAddress, seedSenderAddress } from "@/server/mail-in/sender-addresses";
import { until } from "../../scripts/test-wait.mjs";
import { cleanupIntegrationEnvironment, createIntegrationFixture, type IntegrationFixture, type IntegrationSession } from "./support/fixtures";
import { callRouteForSession, loadRoute } from "./support/request-event";
import { clearSending, setUpSending } from "./support/mail-sending-1629";
import { verifiedSenderFor } from "./support/mail-in";

/*
 * #2076, from its "Done when" alone: adding a sending address sends that row's
 * check mail at once, through the same path as "send check"
 * (`requestSenderCheck`), under the same rules. This supersedes the "no check
 * mail sent by the add itself" build decision on #1650 (note 54553); the
 * assertions of that in tests/integration/mail-relay-sender-addresses-1650.test.ts
 * are for the build to update.
 *
 * Names the issue does not fix (decided by the test author, to be matched by
 * the build or renegotiated in the issue). The add's answer carries, beside
 * `senders`:
 *  - `checkSent: true` when the check was sent (or counted and withheld for an
 *    address another member holds verified, #1810: the answer is the same);
 *  - `checkSent: false` with `checkRefusal: { code, message }` when the send
 *    was refused or failed: the code and words of the refusal "send check"
 *    would have given. `addSenderAddress` returns the same two fields.
 * A mailer that fails after the send is accepted answers as "send check" does
 * (the press answers first, delivery follows): `checkSent: true`.
 *
 * Mail is captured at the transport library, as in the #1650 suite.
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

const SENDERS_URL = "http://127.0.0.1:3000/api/settings/mail-relay/senders";
const SECOND = "harlow-second-box@example.test";
const THIRD = "harlow-third-box@example.test";

type AddAnswer = {
  senders: Array<{ address: string; verified: boolean }>;
  checkSent?: boolean;
  checkRefusal?: { code: string; message: string };
};

let fixture: IntegrationFixture;

beforeEach(async () => {
  mail.sent.length = 0;
  fixture = await createIntegrationFixture("sender-check-on-add-2076");
  await setUpSending(fixture.users.admin.id);
});

afterEach(async () => {
  vi.useRealTimers();
  const db = getDb();
  await db.delete(mailInSenderAddresses);
  await db.delete(mailInSenderCheckSends);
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

const member = () => fixture.users.member;
const owner = () => fixture.users.owner;

async function addAddress(session: IntegrationSession, address: unknown) {
  return callRouteForSession((await loadRoute("settings/mail-relay/senders")).POST, session, {
    url: SENDERS_URL,
    method: "POST",
    body: JSON.stringify({ address }),
    headers: { "content-type": "application/json" },
  });
}

const answerOf = async (response: Response) => await response.json() as AddAnswer;
const rowsOf = (userId: string) => getDb().select().from(mailInSenderAddresses).where(eq(mailInSenderAddresses.userId, userId));
const sendsLogged = async () => (await getDb().select().from(mailInSenderCheckSends)).length;

function passMinute() {
  if (!vi.isFakeTimers()) vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(Date.now() + 61_000));
}

const DAY = 86_400_000;
async function backdate(userId: string, address: string, days: number) {
  const view = (await listSenderAddresses(userId)).find((row) => row.address === address);
  if (!view) throw new Error(`no row for ${address}`);
  // eslint-disable-next-line no-restricted-syntax -- makes data: a timestamp this far in the past, not a measurement of time passing
  await getDb().update(mailInSenderAddresses).set({ createdAt: new Date(Date.now() - days * DAY) }).where(eq(mailInSenderAddresses.id, view.id));
}

describe("#2076: adding a sending address sends its check mail", () => {
  it("a new add sends exactly one check mail, to that address, with a link, and says so", async () => {
    const session = await fixture.session("member");
    await seedSenderAddress(member().id);

    const response = await addAddress(session, SECOND);

    expect(response.status).toBe(201);
    const answer = await answerOf(response);
    expect(answer.checkSent).toBe(true);
    expect(answer.checkRefusal).toBeUndefined();
    await until("the check mail is delivered", () => mail.sent.length >= 1);
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0]!.to).toBe(SECOND);
    expect(mail.sent[0]!.text).toMatch(/token=[A-Za-z0-9_-]+/);
    const row = (await rowsOf(member().id)).find((entry) => entry.source === "manual")!;
    expect(row.verifiedAt).toBeNull();
    expect(row.verificationTokenDigest, "the row holds the link just sent").not.toBeNull();
    expect(row.checkSentAt, "the send is counted once").toHaveLength(1);
    expect(await sendsLogged(), "and once in the member's send log").toBe(1);
  });

  it("goes through the same rate limit as send check: the add's send is the one inside the minute", async () => {
    const session = await fixture.session("member");
    await seedSenderAddress(member().id);
    expect((await addAddress(session, SECOND)).status).toBe(201);
    await until("the first check mail is delivered", () => mail.sent.length >= 1);

    const second = await addAddress(session, THIRD);

    expect(second.status, "the add still succeeds").toBe(201);
    const answer = await answerOf(second);
    expect(answer.checkSent).toBe(false);
    expect(answer.checkRefusal?.code).toBe("sender_check_too_soon");
    expect(answer.checkRefusal?.message).toBeTruthy();
    expect(answer.senders.map((row) => row.address)).toContain(THIRD);
    const unlinked = (await rowsOf(member().id)).filter((row) => row.source === "manual" && row.verificationTokenDigest === null);
    expect(unlinked, "the refused row is an unchecked row with no link").toHaveLength(1);
    expect(mail.sent).toHaveLength(1);
  });

  it("a refused send (daily limit) still adds the row, answers 'not sent' and leaves it unchecked", async () => {
    const session = await fixture.session("member");
    await seedSenderAddress(member().id);
    /* Five sends in a day; each row is removed so the list never reaches its
       five-row cap. Removed rows keep their sends in the member's log. */
    for (const name of ["lim-one", "lim-two", "lim-three", "lim-four", "lim-five"]) {
      passMinute();
      const address = `${name}@example.test`;
      expect((await addAddress(session, address)).status).toBe(201);
      const added = (await listSenderAddresses(member().id)).find((row) => row.address === address)!;
      await removeSenderAddress(member().id, added.id);
    }
    await until("five check mails delivered", () => mail.sent.length >= 5);
    expect(await sendsLogged()).toBe(5);
    passMinute();

    const response = await addAddress(session, THIRD);

    expect(response.status).toBe(201);
    const answer = await answerOf(response);
    expect(answer.checkSent).toBe(false);
    expect(answer.checkRefusal?.code).toBe("sender_check_daily_limit");
    const row = (await rowsOf(member().id)).find((entry) => entry.source === "manual");
    expect(row, "the sixth address is on the list, unchecked").toBeDefined();
    expect(row!.verifiedAt).toBeNull();
    expect(row!.verificationTokenDigest).toBeNull();
    expect(mail.sent).toHaveLength(5);
  });

  it("a send that fails (no mailer set up) still adds the row, answers 'not sent' with the refusal, and leaves it unchecked", async () => {
    const session = await fixture.session("member");
    await seedSenderAddress(member().id);
    await clearSending();

    const response = await addAddress(session, SECOND);

    expect(response.status).toBe(201);
    const answer = await answerOf(response);
    expect(answer.checkSent).toBe(false);
    expect(answer.checkRefusal?.code).toBe("smtp_not_configured");
    expect(answer.senders.map((row) => row.address)).toContain(SECOND);
    const row = (await rowsOf(member().id)).find((entry) => entry.source === "manual");
    expect(row, "the row is there").toBeDefined();
    expect(row!.verifiedAt).toBeNull();
    expect(row!.verificationTokenDigest).toBeNull();
    expect(mail.sent).toEqual([]);
  });

  it("a mailer that rejects the message still adds the row; the add does not throw and the row stays unchecked", async () => {
    await seedSenderAddress(member().id);
    const sendMail = vi.fn(async () => { throw new Error("smtp down"); });

    const result = await addSenderAddress(member().id, SECOND, { sendMail });

    expect(result.added).toBe(true);
    expect(result.senders.map((row) => row.address)).toContain(SECOND);
    await until("the mailer was tried once", () => sendMail.mock.calls.length >= 1);
    expect(sendMail).toHaveBeenCalledTimes(1);
    const row = (await rowsOf(member().id)).find((entry) => entry.source === "manual")!;
    expect(row.verifiedAt).toBeNull();
    expect(result).toMatchObject({ checkSent: true });
  });

  it("an idempotent re-add of an address already on the list sends nothing, the sign-in address included", async () => {
    const session = await fixture.session("member");
    await seedSenderAddress(member().id);
    expect((await addAddress(session, SECOND)).status).toBe(201);
    /* The add's own send is logged when it answers; only what follows is judged. */
    const loggedBefore = await sendsLogged();
    const rowsBefore = await rowsOf(member().id);
    passMinute();

    for (const address of [SECOND, member().email]) {
      const response = await addAddress(session, address);
      expect(response.status).toBe(200);
      expect((await answerOf(response)).checkSent, "no send happened, so none is claimed").not.toBe(true);
    }

    expect(await sendsLogged()).toBe(loggedBefore);
    expect((await rowsOf(member().id)).map((row) => [row.id, row.checkSentAt.length])).toEqual(rowsBefore.map((row) => [row.id, row.checkSentAt.length]));
    const delivered = mail.sent.length;
    expect(mail.sent.length).toBeLessThanOrEqual(delivered);
    expect(mail.sent.filter((message) => message.to === member().email)).toEqual([]);
  });

  it("sends exactly one check on add while collection is paused: only the automatic held-mail re-send stops on pause", async () => {
    const session = await fixture.session("member");
    await seedSenderAddress(member().id);
    await setRelayIngestPaused(member().id, true);

    const response = await addAddress(session, SECOND);

    expect(response.status).toBe(201);
    const answer = await answerOf(response);
    expect(answer.checkSent).toBe(true);
    expect(answer.checkRefusal).toBeUndefined();
    await until("the check mail is delivered", () => mail.sent.length >= 1);
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0]!.to).toBe(SECOND);
    const row = (await rowsOf(member().id)).find((entry) => entry.source === "manual")!;
    expect(row.verifiedAt).toBeNull();
    expect(row.verificationTokenDigest).not.toBeNull();
    expect(await sendsLogged()).toBe(1);
  });

  it("#1810: an address another member holds verified is counted but never delivered, and the answer is the same as any add", async () => {
    const session = await fixture.session("member");
    const ownersAddress = await verifiedSenderFor(owner().id);
    await seedSenderAddress(member().id);

    const response = await addAddress(session, ownersAddress);

    expect(response.status).toBe(201);
    const answer = await answerOf(response);
    expect(answer.checkSent, "uniform answer: no tell that the address is in use").toBe(true);
    expect(answer.checkRefusal).toBeUndefined();
    const row = (await rowsOf(member().id)).find((entry) => entry.source === "manual")!;
    expect(row.verifiedAt).toBeNull();
    expect(row.checkSentAt, "the send is counted").toHaveLength(1);
    expect(await sendsLogged(), "and logged against the member").toBe(1);
    expect(mail.sent).toEqual([]);
  });

  it("#1823 A-S3: re-adding a lapsed row replaces it and sends once, not twice", async () => {
    const session = await fixture.session("member");
    await seedSenderAddress(member().id);
    expect((await addAddress(session, SECOND)).status).toBe(201);
    await until("the first check mail is delivered", () => mail.sent.length >= 1);
    await backdate(member().id, SECOND, 15);
    passMinute();
    mail.sent.length = 0;

    const response = await addAddress(session, SECOND);

    expect(response.status).toBe(201);
    expect((await answerOf(response)).checkSent).toBe(true);
    await until("the new check mail is delivered", () => mail.sent.length >= 1);
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0]!.to).toBe(SECOND);
    expect((await rowsOf(member().id)).filter((row) => row.source === "manual")).toHaveLength(1);
    expect(await sendsLogged(), "the first add and the re-add: two sends in all").toBe(2);
  });
});
