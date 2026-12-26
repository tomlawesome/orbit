import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { getDb } from "@/db";
import { auditLog, householdInvitations, instanceMaintenance, maintenanceUpdates, maintenanceWindows, memberships, sessions } from "@/db/schema";
import {
  MAX_OPEN_INVITATIONS,
  inspectInvitation,
  listHouseholdInvitations,
  redeemInvitation,
  sendHouseholdInvitation,
  withdrawHouseholdInvitation,
} from "@/server/invitations";
import { invitationTokenDigest } from "@/server/invitations/token";
import { openMaintenanceWindow, readMaintenanceState } from "@/server/maintenance";
import type { SmtpNotification } from "@/server/notification-worker";
import {
  cleanupIntegrationEnvironment,
  createIntegrationFixture,
  type IntegrationFixture,
  type IntegrationSession,
} from "./support/fixtures";
import { until } from "../../scripts/test-wait.mjs";
import { callRoute, callRouteForSession, loadRoute } from "./support/request-event";

const { GET: readInvitations, POST: sendInvitation, DELETE: withdrawInvitation } = await loadRoute(
  "households/[householdId]/invitations",
);

/**
 * EMAIL INVITATIONS against PostgreSQL (#481).
 *
 * The unit tests pin the token rules and the mail's words. What only a real
 * database can show is here: that the partial unique index makes a resend a
 * replacement, that a redemption and a withdrawal cannot both win, that the
 * address match is enforced on stored bytes, and — the acceptance criterion
 * that has to be proved rather than asserted — that the token appears in no
 * response and no audit row anywhere in the journey.
 */

afterAll(async () => {
  await cleanupIntegrationEnvironment();
});

/** Captures the mail instead of sending it, which is also how a test gets the
 *  token: it exists in the mail and in nothing else. */
function captureMailer() {
  const sent: SmtpNotification[] = [];
  return {
    sent,
    mailer: { async sendEmail(notification: SmtpNotification) { sent.push(notification); } },
    /** The one link in the last mail, as the invitee's browser would open it. */
    lastToken(): string {
      const last = sent.at(-1);
      if (!last) throw new Error("No invitation mail was sent");
      const link = /https?:\/\/\S*\/invite\/(\S+)/u.exec(last.text);
      if (!link) throw new Error("The invitation mail carried no link");
      return link[1];
    },
  };
}

const url = (householdId: string) => `http://127.0.0.1:3000/api/households/${householdId}/invitations`;

async function call(
  handler: Parameters<typeof callRouteForSession>[0],
  session: IntegrationSession,
  householdId: string,
  init: { method?: string; body?: unknown } = {},
) {
  const response = await callRouteForSession(handler, session, {
    url: url(householdId),
    params: { householdId },
    method: init.method,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

/** The address a fixture invites. Unique per fixture so runs cannot collide. */
const invitedAddress = (fixture: IntegrationFixture) => `invited-${fixture.household.id.slice(0, 8)}@example.invalid`;

const SEND_ACTIONS = ["invitation_sent", "invitation_resent"];
const TRACKED_ACTIONS = [...SEND_ACTIONS, "invitation_not_sent"];

/** Makes every send (and any note that one never left) recorded for the household `seconds` older. */
async function ageSends(householdId: string, seconds: number) {
  await getDb().update(auditLog)
    .set({ createdAt: sql`${auditLog.createdAt} - make_interval(secs => ${seconds})` })
    .where(and(eq(auditLog.householdId, householdId), inArray(auditLog.action, TRACKED_ACTIONS)));
}

describe("the invitation API", () => {
  it("sends, lists, resends and withdraws — and answers no token on any verb", async () => {
    const fixture = await createIntegrationFixture("invitation-api");
    try {
      const owner = await fixture.session("owner");
      const member = await fixture.session("member");
      const address = invitedAddress(fixture);

      const sent = await call(sendInvitation, owner, fixture.household.id, { method: "POST", body: { email: address } });
      expect(sent.status).toBe(200);
      const invitation = (sent.body.invitation as Record<string, unknown>);
      expect(invitation.email).toBe(address);
      /* No SMTP is configured for the integration run, so the row records the
         bounded class rather than claiming a send that never happened. */
      expect(invitation.sentAt).toBeNull();
      expect(invitation.sendError).toBe("smtp_unconfigured");
      expect(Object.keys(invitation).sort())
        .toEqual(["createdAt", "email", "expiresAt", "householdId", "id", "sendError", "sentAt"]);

      /* Every member reads the list; only owners change it. */
      const seen = await call(readInvitations, member, fixture.household.id);
      expect(seen.status).toBe(200);
      expect((seen.body.invitations as unknown[])).toHaveLength(1);

      /* Sending again to the same address REPLACES, so the list never grows. */
      const again = await call(sendInvitation, owner, fixture.household.id, { method: "POST", body: { email: address } });
      expect(again.status).toBe(200);
      expect((again.body.invitations as unknown[])).toHaveLength(1);
      expect((again.body.invitation as { id: string }).id).toBe(invitation.id);

      const withdrawn = await call(withdrawInvitation, owner, fixture.household.id, {
        method: "DELETE",
        body: { invitationId: invitation.id },
      });
      expect(withdrawn.status).toBe(200);
      expect(withdrawn.body.invitations).toEqual([]);

      /* Withdrawing twice is a 404, not a second withdrawal. */
      const twice = await call(withdrawInvitation, owner, fixture.household.id, {
        method: "DELETE",
        body: { invitationId: invitation.id },
      });
      expect(twice.status).toBe(404);

      const everything = JSON.stringify([sent.body, seen.body, again.body, withdrawn.body]);
      const digests = await getDb().select({ digest: householdInvitations.tokenDigest })
        .from(householdInvitations).where(eq(householdInvitations.householdId, fixture.household.id));
      expect(digests).toHaveLength(1);
      for (const { digest } of digests) expect(everything).not.toContain(digest);
    } finally {
      await fixture.cleanup();
    }
  }, 30_000);

  it("refuses a member, and a stranger, on every verb that changes anything", async () => {
    const fixture = await createIntegrationFixture("invitation-authority");
    try {
      const owner = await fixture.session("owner");
      const member = await fixture.session("member");
      const outsider = await fixture.session("outsider");
      const address = invitedAddress(fixture);

      expect((await call(sendInvitation, member, fixture.household.id, {
        method: "POST", body: { email: address },
      })).status).toBe(403);

      const created = await call(sendInvitation, owner, fixture.household.id, { method: "POST", body: { email: address } });
      const invitationId = (created.body.invitation as { id: string }).id;
      expect((await call(withdrawInvitation, member, fixture.household.id, {
        method: "DELETE", body: { invitationId },
      })).status).toBe(403);

      /* A household the caller cannot see is a 404, never a 403: an outsider
         must not learn that a household exists by being refused about it. */
      expect((await call(readInvitations, outsider, fixture.household.id)).status).toBe(404);
      expect((await call(sendInvitation, outsider, fixture.household.id, {
        method: "POST", body: { email: address },
      })).status).toBe(404);

      /* Nor may an owner of ANOTHER household reach this one's invitations. */
      const secondOwner = await fixture.session("secondOwner");
      expect((await call(readInvitations, secondOwner, fixture.household.id)).status).toBe(404);
      expect((await call(withdrawInvitation, secondOwner, fixture.household.id, {
        method: "DELETE", body: { invitationId },
      })).status).toBe(404);
    } finally {
      await fixture.cleanup();
    }
  }, 30_000);

  it("refuses an address that is not one, and caps a household's open invitations", async () => {
    const fixture = await createIntegrationFixture("invitation-limits");
    try {
      const owner = await fixture.session("owner");
      expect((await call(sendInvitation, owner, fixture.household.id, {
        method: "POST", body: { email: "not an address" },
      })).status).toBe(422);

      const suffix = fixture.household.id.slice(0, 8);
      for (let index = 0; index < MAX_OPEN_INVITATIONS; index += 1) {
        const response = await call(sendInvitation, owner, fixture.household.id, {
          method: "POST", body: { email: `capped-${index}-${suffix}@example.invalid` },
        });
        expect(response.status).toBe(200);
      }
      const overflow = await call(sendInvitation, owner, fixture.household.id, {
        method: "POST", body: { email: `capped-over-${suffix}@example.invalid` },
      });
      expect(overflow.status).toBe(409);
      expect((overflow.body.error as { code: string }).code).toBe("invitation_limit");

      /* The cap counts OPEN invitations, so withdrawing one makes room. */
      const open = await listHouseholdInvitations(owner.userId, fixture.household.id);
      await withdrawHouseholdInvitation(owner.userId, fixture.household.id, open[0].id);
      expect((await call(sendInvitation, owner, fixture.household.id, {
        method: "POST", body: { email: `capped-over-${suffix}@example.invalid` },
      })).status).toBe(200);
    } finally {
      await fixture.cleanup();
    }
  }, 60_000);
});

describe("redeeming an invitation", () => {
  it("puts the invited address in the household, on their own session, once", async () => {
    const fixture = await createIntegrationFixture("invitation-redeem");
    try {
      const owner = await fixture.session("owner");
      const capture = captureMailer();
      /* Invited at the address the outsider's own identity carries: the match
         is the ratified rule, and this is what satisfying it looks like. */
      const address = fixture.users.outsider.email;

      await sendHouseholdInvitation(owner.userId, fixture.household.id, address, { mailer: capture.mailer });
      expect(capture.sent).toHaveLength(1);
      expect(capture.sent[0].to).toBe(address);
      expect(capture.sent[0].subject).toContain(fixture.household.name);
      expect(capture.sent[0].html).toBeTruthy();
      const token = capture.lastToken();

      /* Nothing on the way in tells a stranger anything but the state. */
      expect(await inspectInvitation(token)).toMatchObject({ state: "open" });

      const invitee = await fixture.session("outsider");
      const redeemed = await redeemInvitation(token, {
        userId: invitee.userId,
        email: address,
        sessionId: invitee.sessionId,
      });
      expect(redeemed.state).toBe("joined");
      expect(redeemed.householdId).toBe(fixture.household.id);

      const [membership] = await getDb().select({ role: memberships.role }).from(memberships)
        .where(and(
          eq(memberships.householdId, fixture.household.id),
          eq(memberships.userId, invitee.userId),
        ));
      expect(membership.role).toBe("member");

      /* The session's active household is set, which is what makes the
         arrival's household choice never appear for the invitee. */
      const [session] = await getDb().select({ activeHouseholdId: sessions.activeHouseholdId })
        .from(sessions).where(eq(sessions.id, invitee.sessionId));
      expect(session.activeHouseholdId).toBe(fixture.household.id);

      /* The same link a second time. */
      expect((await redeemInvitation(token, {
        userId: invitee.userId, email: address, sessionId: invitee.sessionId,
      })).state).toBe("used");
      expect(await listHouseholdInvitations(owner.userId, fixture.household.id)).toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  }, 30_000);

  it("adds nobody when the signed-in address is not the invited one, and leaves the link open", async () => {
    const fixture = await createIntegrationFixture("invitation-mismatch");
    try {
      const owner = await fixture.session("owner");
      const capture = captureMailer();
      const address = invitedAddress(fixture);
      await sendHouseholdInvitation(owner.userId, fixture.household.id, address, { mailer: capture.mailer });
      const token = capture.lastToken();

      const stranger = await fixture.session("outsider");
      const outcome = await redeemInvitation(token, {
        userId: stranger.userId,
        email: fixture.users.outsider.email,
        sessionId: stranger.sessionId,
      });
      expect(outcome.state).toBe("mismatch");
      expect(outcome.householdId).toBeNull();
      expect(outcome.householdName).toBeNull();

      const rows = await getDb().select({ userId: memberships.userId }).from(memberships)
        .where(and(
          eq(memberships.householdId, fixture.household.id),
          eq(memberships.userId, stranger.userId),
        ));
      expect(rows).toEqual([]);
      /* Still open for the person it was written to. */
      expect((await inspectInvitation(token)).state).toBe("open");
    } finally {
      await fixture.cleanup();
    }
  }, 30_000);

  it("matches on trimmed, case-folded bytes, whatever casing the provider hands back", async () => {
    const fixture = await createIntegrationFixture("invitation-case");
    try {
      const owner = await fixture.session("owner");
      const capture = captureMailer();
      const address = fixture.users.outsider.email;
      await sendHouseholdInvitation(owner.userId, fixture.household.id, `  ${address.toUpperCase()} `, {
        mailer: capture.mailer,
      });
      const invitee = await fixture.session("outsider");
      const outcome = await redeemInvitation(capture.lastToken(), {
        userId: invitee.userId,
        email: `${address.toUpperCase()}`,
        sessionId: invitee.sessionId,
      });
      expect(outcome.state).toBe("joined");
    } finally {
      await fixture.cleanup();
    }
  }, 30_000);

  it("lapses after its fourteen days, and says so without naming the household", async () => {
    const fixture = await createIntegrationFixture("invitation-expiry");
    try {
      const owner = await fixture.session("owner");
      const capture = captureMailer();
      const address = fixture.users.outsider.email;
      await sendHouseholdInvitation(owner.userId, fixture.household.id, address, { mailer: capture.mailer });
      const token = capture.lastToken();

      await getDb().update(householdInvitations)
        .set({ expiresAt: new Date(Date.now() - 1000) })
        .where(eq(householdInvitations.tokenDigest, invitationTokenDigest(token)));

      expect((await inspectInvitation(token)).state).toBe("expired");
      const invitee = await fixture.session("outsider");
      const outcome = await redeemInvitation(token, {
        userId: invitee.userId, email: address, sessionId: invitee.sessionId,
      });
      expect(outcome.state).toBe("expired");
      expect(outcome.householdName).toBeNull();
      /* The inviter's chosen name IS offered — "ask Sam for a new one" is the
         whole of what a spent link has left to say. */
      expect(outcome.inviterName).toBe("Integration owner");
    } finally {
      await fixture.cleanup();
    }
  }, 30_000);

  it("kills the earlier link when an owner resends, and when they withdraw", async () => {
    const fixture = await createIntegrationFixture("invitation-replacement");
    try {
      const owner = await fixture.session("owner");
      const capture = captureMailer();
      const address = fixture.users.outsider.email;

      await sendHouseholdInvitation(owner.userId, fixture.household.id, address, { mailer: capture.mailer });
      const first = capture.lastToken();
      await ageSends(fixture.household.id, 61);
      await sendHouseholdInvitation(owner.userId, fixture.household.id, address, { mailer: capture.mailer });
      const second = capture.lastToken();
      expect(second).not.toBe(first);

      /* The replaced token is not "withdrawn" or "used" — the row it belonged
         to no longer answers to it at all. */
      expect((await inspectInvitation(first)).state).toBe("unknown");
      expect((await inspectInvitation(second)).state).toBe("open");

      const [open] = await listHouseholdInvitations(owner.userId, fixture.household.id);
      await withdrawHouseholdInvitation(owner.userId, fixture.household.id, open.id);
      expect((await inspectInvitation(second)).state).toBe("withdrawn");

      const invitee = await fixture.session("outsider");
      expect((await redeemInvitation(second, {
        userId: invitee.userId, email: address, sessionId: invitee.sessionId,
      })).state).toBe("withdrawn");
    } finally {
      await fixture.cleanup();
    }
  }, 30_000);
});

describe("the audit trail", () => {
  it("records each act with the address digested and no token anywhere", async () => {
    const fixture = await createIntegrationFixture("invitation-audit");
    try {
      const owner = await fixture.session("owner");
      const capture = captureMailer();
      const address = fixture.users.outsider.email;

      await sendHouseholdInvitation(owner.userId, fixture.household.id, address, { mailer: capture.mailer });
      await ageSends(fixture.household.id, 61);
      await sendHouseholdInvitation(owner.userId, fixture.household.id, address, { mailer: capture.mailer });
      const token = capture.lastToken();
      const invitee = await fixture.session("outsider");
      await redeemInvitation(token, { userId: invitee.userId, email: address, sessionId: invitee.sessionId });

      const rows = await getDb().select({
        entityType: auditLog.entityType,
        action: auditLog.action,
        changes: auditLog.changes,
      }).from(auditLog).where(eq(auditLog.householdId, fixture.household.id));

      expect(rows.map((row) => row.action).sort())
        .toEqual(["invitation_redeemed", "invitation_resent", "invitation_sent", "member_added"]);
      /* Redemption writes the membership trail as well as the invitation's:
         reading a household's audit must show somebody joining, not only a
         link being spent. */
      expect(rows.find((row) => row.action === "member_added")?.entityType).toBe("membership");

      const serialised = JSON.stringify(rows);
      expect(serialised).not.toContain(token);
      expect(serialised).not.toContain(address);
      expect(serialised).not.toContain(invitationTokenDigest(token));
      for (const row of rows.filter((one) => one.action !== "member_added")) {
        expect(row.changes).toMatchObject({ emailSha256: expect.stringMatching(/^[0-9a-f]{64}$/u) });
      }
    } finally {
      await fixture.cleanup();
    }
  }, 30_000);
});

/*
 * API-R6 (#2151): invitation mail to one address in one household is spaced
 * out. No invitation mail within 60 seconds of the last one that left or may
 * have left, and at most 5 such mails in any rolling hour, counted from the
 * audit rows every send writes. A send that provably never left does not
 * count; one that may have arrived (a timeout) does. The numbers are sign-in
 * approval mail's (ADR-0027 section 8).
 *
 * Time is moved the way the audit rows record it: after a send the test makes
 * its audit rows older, so the real clock never has to be waited on.
 */
describe("invitation mail to one address is spaced out (#2151 API-R6)", () => {
  const A_MOMENT_AGO = "An invitation was sent to this address a moment ago. Try again in a minute.";
  const IN_THE_LAST_HOUR = "Several invitations have been sent to this address in the last hour. Try again later.";

  async function rowsOf(householdId: string, actions: string[]) {
    return getDb().select({ id: auditLog.id, createdAt: auditLog.createdAt, entityId: auditLog.entityId }).from(auditLog)
      .where(and(eq(auditLog.householdId, householdId), inArray(auditLog.action, actions)));
  }
  const sendRows = (householdId: string) => rowsOf(householdId, SEND_ACTIONS);

  /* The server answered with a numbered reply: the mail provably never left. */
  const refusingMailer = {
    async sendEmail(): Promise<void> {
      throw Object.assign(new Error("550 mailbox refused"), { responseCode: 550, code: "EENVELOPE" });
    },
  };
  /* Silence after the message went: it cannot be told from delivery. */
  const timingOutMailer = {
    async sendEmail(): Promise<void> {
      throw Object.assign(new Error("Connection timeout"), { code: "ETIMEDOUT", command: "DATA" });
    },
  };

  it("holds back a second invitation to the same address within a minute, with a plain message, sending nothing and changing nothing", async () => {
    const fixture = await createIntegrationFixture("invitation-spacing-minute");
    try {
      const owner = await fixture.session("owner");
      const capture = captureMailer();
      const address = fixture.users.outsider.email;

      await sendHouseholdInvitation(owner.userId, fixture.household.id, address, { mailer: capture.mailer });
      const first = capture.lastToken();
      await ageSends(fixture.household.id, 10);

      await expect(sendHouseholdInvitation(owner.userId, fixture.household.id, address, { mailer: capture.mailer }))
        .rejects.toMatchObject({ code: "invitation_mail_limited", status: 429, message: A_MOMENT_AGO });

      expect(capture.sent).toHaveLength(1);
      expect((await inspectInvitation(first)).state).toBe("open");
      expect(await sendRows(fixture.household.id)).toHaveLength(1);
    } finally {
      await fixture.cleanup();
    }
  }, 60_000);

  it("sends an ordinary resend once a minute has passed", async () => {
    const fixture = await createIntegrationFixture("invitation-spacing-resend");
    try {
      const owner = await fixture.session("owner");
      const capture = captureMailer();
      const address = fixture.users.outsider.email;

      await sendHouseholdInvitation(owner.userId, fixture.household.id, address, { mailer: capture.mailer });
      await ageSends(fixture.household.id, 61);
      await sendHouseholdInvitation(owner.userId, fixture.household.id, address, { mailer: capture.mailer });

      expect(capture.sent).toHaveLength(2);
      expect(await sendRows(fixture.household.id)).toHaveLength(2);
    } finally {
      await fixture.cleanup();
    }
  }, 60_000);

  it("allows five invitations to one address in an hour, holds back the sixth, and sends again once the first is an hour old", async () => {
    const fixture = await createIntegrationFixture("invitation-spacing-hour");
    try {
      const owner = await fixture.session("owner");
      const capture = captureMailer();
      const address = fixture.users.outsider.email;

      for (let sentSoFar = 0; sentSoFar < 5; sentSoFar += 1) {
        await sendHouseholdInvitation(owner.userId, fixture.household.id, address, { mailer: capture.mailer });
        await ageSends(fixture.household.id, 120);
      }
      expect(capture.sent).toHaveLength(5);

      await expect(sendHouseholdInvitation(owner.userId, fixture.household.id, address, { mailer: capture.mailer }))
        .rejects.toMatchObject({ code: "invitation_mail_limited", status: 429, message: IN_THE_LAST_HOUR });
      expect(capture.sent).toHaveLength(5);
      expect(await sendRows(fixture.household.id)).toHaveLength(5);

      /* The first of the five is now 61 minutes old: four are left in the hour. */
      const oldest = (await sendRows(fixture.household.id)).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0];
      await getDb().update(auditLog).set({ createdAt: sql`now() - interval '61 minutes'` }).where(eq(auditLog.id, oldest.id));
      await sendHouseholdInvitation(owner.userId, fixture.household.id, address, { mailer: capture.mailer });
      expect(capture.sent).toHaveLength(6);
    } finally {
      await fixture.cleanup();
    }
  }, 60_000);

  it("does not count mail that provably never left: eight tries in a row are all attempted, each is noted, and a working mailer is then used at once", async () => {
    const fixture = await createIntegrationFixture("invitation-spacing-refused");
    try {
      const owner = await fixture.session("owner");
      const capture = captureMailer();
      const address = fixture.users.outsider.email;

      for (let attempt = 0; attempt < 8; attempt += 1) {
        const failed = await sendHouseholdInvitation(owner.userId, fixture.household.id, address, { mailer: refusingMailer });
        expect(failed.invitation.sentAt).toBeNull();
        expect(failed.invitation.sendError).not.toBeNull();
      }

      const sends = await sendRows(fixture.household.id);
      const notes = await rowsOf(fixture.household.id, ["invitation_not_sent"]);
      expect(sends).toHaveLength(8);
      expect(notes).toHaveLength(8);
      for (const send of sends) {
        expect(notes.some((note) => note.entityId === send.entityId && note.createdAt.getTime() === send.createdAt.getTime())).toBe(true);
      }

      await sendHouseholdInvitation(owner.userId, fixture.household.id, address, { mailer: capture.mailer });
      expect(capture.sent).toHaveLength(1);
    } finally {
      await fixture.cleanup();
    }
  }, 60_000);

  it("keeps the wait after a send that may have arrived: a retry ten seconds later is refused, nothing is noted as not sent, and five such sends fill the hour", async () => {
    const fixture = await createIntegrationFixture("invitation-spacing-timeout");
    try {
      const owner = await fixture.session("owner");
      const address = fixture.users.outsider.email;

      const timedOut = await sendHouseholdInvitation(owner.userId, fixture.household.id, address, { mailer: timingOutMailer });
      expect(timedOut.invitation.sentAt).toBeNull();
      expect(timedOut.invitation.sendError).not.toBeNull();
      await ageSends(fixture.household.id, 10);
      await expect(sendHouseholdInvitation(owner.userId, fixture.household.id, address, { mailer: timingOutMailer }))
        .rejects.toMatchObject({ code: "invitation_mail_limited", status: 429, message: A_MOMENT_AGO });
      expect(await rowsOf(fixture.household.id, ["invitation_not_sent"])).toHaveLength(0);

      for (let sentSoFar = 1; sentSoFar < 5; sentSoFar += 1) {
        await ageSends(fixture.household.id, 120);
        await sendHouseholdInvitation(owner.userId, fixture.household.id, address, { mailer: timingOutMailer });
      }
      await ageSends(fixture.household.id, 120);
      await expect(sendHouseholdInvitation(owner.userId, fixture.household.id, address, { mailer: timingOutMailer }))
        .rejects.toMatchObject({ code: "invitation_mail_limited", status: 429, message: IN_THE_LAST_HOUR });
    } finally {
      await fixture.cleanup();
    }
  }, 60_000);

  it("holds back an invitation sent again after a withdrawal within a minute", async () => {
    const fixture = await createIntegrationFixture("invitation-spacing-withdrawn");
    try {
      const owner = await fixture.session("owner");
      const capture = captureMailer();
      const address = fixture.users.outsider.email;

      await sendHouseholdInvitation(owner.userId, fixture.household.id, address, { mailer: capture.mailer });
      const [open] = await listHouseholdInvitations(owner.userId, fixture.household.id);
      await withdrawHouseholdInvitation(owner.userId, fixture.household.id, open.id);

      await expect(sendHouseholdInvitation(owner.userId, fixture.household.id, address, { mailer: capture.mailer }))
        .rejects.toMatchObject({ code: "invitation_mail_limited", status: 429 });
      expect(capture.sent).toHaveLength(1);
    } finally {
      await fixture.cleanup();
    }
  }, 60_000);

  it("sends to a different address at the same moment", async () => {
    const fixture = await createIntegrationFixture("invitation-spacing-other");
    try {
      const owner = await fixture.session("owner");
      const capture = captureMailer();

      await sendHouseholdInvitation(owner.userId, fixture.household.id, fixture.users.outsider.email, { mailer: capture.mailer });
      await sendHouseholdInvitation(owner.userId, fixture.household.id, invitedAddress(fixture), { mailer: capture.mailer });

      expect(capture.sent).toHaveLength(2);
    } finally {
      await fixture.cleanup();
    }
  }, 60_000);

  it("counts each household on its own: both send at the same moment, one using up its five does not hold back the other", async () => {
    const first = await createIntegrationFixture("invitation-spacing-house-a");
    const second = await createIntegrationFixture("invitation-spacing-house-b");
    try {
      const ownerA = await first.session("owner");
      const ownerB = await second.session("owner");
      const capture = captureMailer();
      const address = first.users.outsider.email;

      await sendHouseholdInvitation(ownerA.userId, first.household.id, address, { mailer: capture.mailer });
      await sendHouseholdInvitation(ownerB.userId, second.household.id, address, { mailer: capture.mailer });
      expect(capture.sent).toHaveLength(2);

      for (let sentSoFar = 1; sentSoFar < 5; sentSoFar += 1) {
        await ageSends(first.household.id, 120);
        await sendHouseholdInvitation(ownerA.userId, first.household.id, address, { mailer: capture.mailer });
      }
      await ageSends(first.household.id, 120);
      await expect(sendHouseholdInvitation(ownerA.userId, first.household.id, address, { mailer: capture.mailer }))
        .rejects.toMatchObject({ code: "invitation_mail_limited", status: 429, message: IN_THE_LAST_HOUR });

      await ageSends(second.household.id, 61);
      await sendHouseholdInvitation(ownerB.userId, second.household.id, address, { mailer: capture.mailer });
      expect(capture.sent).toHaveLength(7);
    } finally {
      await second.cleanup();
      await first.cleanup();
    }
  }, 60_000);

  it("recording that mail never left and an owner withdrawing the same invitation both finish, neither is rolled back", async () => {
    const fixture = await createIntegrationFixture("invitation-spacing-withdraw-race");
    let release: () => void = () => undefined;
    const go = new Promise<void>((resolve) => { release = resolve; });
    let holderPid = 0;
    let holder: Promise<void> | undefined;
    try {
      const owner = await fixture.session("owner");
      const address = fixture.users.outsider.email;

      /* Another connection takes the household row and keeps it while the
         send records its outcome; it then withdraws the invitation, as an
         owner's withdrawal does, once the send is waiting on that row. */
      const mailer = {
        async sendEmail(): Promise<void> {
          const locked = Promise.withResolvers<void>();
          holder = getDb().transaction(async (transaction) => {
            await transaction.execute(sql`select id from households where id = ${fixture.household.id} for update`);
            holderPid = Number(((await transaction.execute(sql`select pg_backend_pid() as pid`))[0] as { pid: number }).pid);
            locked.resolve();
            await go;
            await transaction.update(householdInvitations)
              .set({ revokedAt: new Date(), revokedByUserId: owner.userId })
              .where(and(eq(householdInvitations.householdId, fixture.household.id), isNull(householdInvitations.revokedAt)));
          });
          holder.catch(() => undefined);
          await locked.promise;
          throw Object.assign(new Error("550 mailbox refused"), { responseCode: 550, code: "EENVELOPE" });
        },
      };

      const sending = sendHouseholdInvitation(owner.userId, fixture.household.id, address, { mailer });
      sending.catch(() => undefined);
      await until("the recording of the outcome waits on the other connection", async () => {
        if (holderPid === 0) return false;
        const rows = await getDb().execute(sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and ${holderPid} = any(pg_blocking_pids(pid))`);
        return Number((rows[0] as { n: number }).n) > 0;
      });
      release();

      const [sent, withdrew] = await Promise.allSettled([sending, holder as Promise<void>]);
      const failure = (settled: PromiseSettledResult<unknown>) => {
        if (settled.status === "fulfilled") return "none";
        const reason = settled.reason as { code?: string; cause?: { code?: string }; message?: string };
        return `${reason.code ?? reason.cause?.code ?? "error"}: ${reason.message ?? ""}`;
      };
      expect(failure(withdrew)).toBe("none");
      expect(failure(sent)).toBe("none");
      if (sent.status === "fulfilled") {
        expect(sent.value.invitation.sentAt).toBeNull();
        expect(sent.value.invitation.sendError).not.toBeNull();
      }
      const [row] = await getDb().select({ revokedAt: householdInvitations.revokedAt }).from(householdInvitations)
        .where(eq(householdInvitations.householdId, fixture.household.id));
      expect(row.revokedAt).not.toBeNull();
      expect(await rowsOf(fixture.household.id, ["invitation_not_sent"])).toHaveLength(1);
    } finally {
      release();
      await Promise.allSettled([holder]);
      await fixture.cleanup();
    }
  }, 60_000);

  it("answers the route 429 with the code and the plain message", async () => {
    const fixture = await createIntegrationFixture("invitation-spacing-route");
    try {
      const owner = await fixture.session("owner");
      const capture = captureMailer();
      const address = fixture.users.outsider.email;

      await sendHouseholdInvitation(owner.userId, fixture.household.id, address, { mailer: capture.mailer });
      const refused = await call(sendInvitation, owner, fixture.household.id, { method: "POST", body: { email: address } });

      expect(refused.status).toBe(429);
      expect(refused.body).toEqual({ error: { code: "invitation_mail_limited", message: A_MOMENT_AGO } });
    } finally {
      await fixture.cleanup();
    }
  }, 60_000);
});

/*
 * #1326 slice 6a: the two routes the invitation page will ask instead of the
 * engine. What a stand-in cannot show is here: the rows. The refusals, the
 * envelopes and every state's cookies are in
 * tests/unit/engine-http-arrival-routes-1326.test.mjs. The routes are loaded
 * inside each test, so a missing one fails its own tests only.
 */
describe("the invitation routes (#1326)", () => {
  const BEGIN_URL = "http://127.0.0.1:3000/api/invitations/begin";
  const REDEEM_URL = "http://127.0.0.1:3000/api/invitations/redeem";
  const FORGET = "orbit-invite=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax";
  const LANDED = "orbit-invited=1; Max-Age=120; Path=/; HttpOnly; SameSite=Lax";

  const redeemAs = async (session: IntegrationSession, token: string) => callRouteForSession(
    (await loadRoute("invitations/redeem")).POST, session,
    { url: REDEEM_URL, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }) },
  );

  /** An open invitation to the outsider's own address, and everything a redemption could change. */
  async function invited(label: string) {
    const fixture = await createIntegrationFixture(label);
    const owner = await fixture.session("owner");
    const capture = captureMailer();
    await sendHouseholdInvitation(owner.userId, fixture.household.id, fixture.users.outsider.email, { mailer: capture.mailer });
    const invitee = await fixture.session("outsider");
    const rows = async () => ({
      invitations: await getDb().select().from(householdInvitations).where(eq(householdInvitations.householdId, fixture.household.id)),
      memberships: await getDb().select().from(memberships).where(eq(memberships.userId, invitee.userId)),
      active: (await getDb().select({ id: sessions.activeHouseholdId }).from(sessions).where(eq(sessions.id, invitee.sessionId)))[0]?.id ?? null,
    });
    return { fixture, token: capture.lastToken(), invitee, rows };
  }

  it("begin tells the state and who invited, remembers the token, and changes no row", async () => {
    const { fixture, token, rows } = await invited("invitation-route-begin");
    try {
      const { POST: begin } = await loadRoute("invitations/begin");
      const before = await rows();
      const today = await inspectInvitation(token);
      expect(today.state).toBe("open");

      const response = await callRoute(begin, {
        url: BEGIN_URL,
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://127.0.0.1:3000", "sec-fetch-site": "same-origin" },
        body: JSON.stringify({ token }),
      });

      expect(response.status).toBe(200);
      const text = await response.text();
      expect(JSON.parse(text)).toEqual({ state: "open", inviterName: today.inviterName });
      expect(text).not.toContain(fixture.household.name);
      expect(response.headers.getSetCookie()).toEqual([`orbit-invite=${token}; Max-Age=3600; Path=/; HttpOnly; SameSite=Lax`]);
      expect(await rows()).toEqual(before);
    } finally {
      await fixture.cleanup();
    }
  }, 30_000);

  it("redeem joins the caller once, on their own session, and says used the second time", async () => {
    const { fixture, token, invitee, rows } = await invited("invitation-route-redeem");
    try {
      const joined = await redeemAs(invitee, token);
      expect(joined.status).toBe(200);
      const text = await joined.text();
      expect(JSON.parse(text)).toMatchObject({ state: "joined" });
      expect(Object.keys(JSON.parse(text) as object).sort()).toEqual(["inviterName", "state"]);
      expect(text).not.toContain(fixture.household.name);
      expect(text).not.toContain(fixture.household.id);
      expect(joined.headers.getSetCookie()).toEqual([FORGET, LANDED]);
      const after = await rows();
      expect(after.memberships).toMatchObject([{ householdId: fixture.household.id, role: "member" }]);
      expect(after.active).toBe(fixture.household.id);

      const again = await redeemAs(invitee, token);
      expect(again.status).toBe(200);
      expect(await again.json()).toMatchObject({ state: "used" });
      expect(again.headers.getSetCookie()).toEqual([FORGET]);
      expect(await rows()).toEqual(after);
    } finally {
      await fixture.cleanup();
    }
  }, 30_000);

  it("adds nobody whose address is not the invited one, and leaves the invitation open", async () => {
    const { fixture, token, rows } = await invited("invitation-route-mismatch");
    try {
      const stranger = await fixture.session("secondOwner");
      const before = await rows();
      const response = await redeemAs(stranger, token);
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(JSON.parse(text)).toMatchObject({ state: "mismatch" });
      expect(text).not.toContain(fixture.household.name);
      expect(response.headers.getSetCookie()).toEqual([FORGET]);
      expect(await rows()).toEqual(before);
      expect(await getDb().select().from(memberships)
        .where(and(eq(memberships.householdId, fixture.household.id), eq(memberships.userId, stranger.userId)))).toEqual([]);
      expect((await inspectInvitation(token)).state).toBe("open");
    } finally {
      await fixture.cleanup();
    }
  }, 30_000);

  it("two redemptions at once make one membership: one joins, the other finds it used", async () => {
    const { fixture, token, invitee, rows } = await invited("invitation-route-race");
    try {
      const answers = await Promise.all([redeemAs(invitee, token), redeemAs(invitee, token)]);
      expect(answers.map(({ status }) => status)).toEqual([200, 200]);
      const states = await Promise.all(answers.map(async (one) => (await one.json() as { state: string }).state));
      expect(states.sort()).toEqual(["joined", "used"]);
      expect((await rows()).memberships).toHaveLength(1);
    } finally {
      await fixture.cleanup();
    }
  }, 30_000);

  it.each([
    ["without a session", 401],
    ["without the CSRF token", 403],
    ["during maintenance", 503],
  ] as const)("a redeem %s is refused, redeems nothing and touches no cookie; the same call then joins", async (how, status) => {
    const { fixture, token, invitee, rows } = await invited("invitation-route-refused");
    try {
      const { POST: redeem } = await loadRoute("invitations/redeem");
      const before = await rows();
      const headers: Record<string, string> = { ...invitee.headers, "content-type": "application/json" };
      /* The remembered invitation is there to lose. */
      headers.cookie = `${how === "without a session" ? "" : `${invitee.headers.cookie}; `}orbit-invite=${token}`;
      if (how === "without the CSRF token") delete headers["x-csrf-token"];
      if (how === "during maintenance") {
        await openMaintenanceWindow(fixture.users.admin.id, (await readMaintenanceState()).version, { body: "Planned upgrade underway.", expectedEndAt: null });
      }

      const refused = await callRoute(redeem, { url: REDEEM_URL, method: "POST", headers, body: JSON.stringify({ token }) });

      expect(refused.status).toBe(status);
      expect(refused.headers.getSetCookie()).toEqual([]);
      expect(await rows()).toEqual(before);

      await closeWindows();
      expect(await (await redeemAs(invitee, token)).json()).toMatchObject({ state: "joined" });
    } finally {
      await closeWindows();
      await fixture.cleanup();
    }
  }, 30_000);

  /** The singleton as migration 0028 seeds it, as maintenance-guard.test.ts puts it back. */
  async function closeWindows() {
    await getDb().update(instanceMaintenance).set({ active: false, currentWindowId: null, expectedEndAt: null, version: 1, updatedAt: new Date() });
    await getDb().delete(maintenanceUpdates);
    await getDb().delete(maintenanceWindows);
  }
});
