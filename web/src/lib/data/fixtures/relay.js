/**
 * What the relay screen shows under the fidelity gate.
 *
 * This began as a seam with no server behind it: the per-user address is
 * derived, never stored (`deriveImapRecipientAlias` in
 * src/server/mail-in/core/imap-recipient.ts), and nothing exposed the
 * listening state, the last receipt or the ingest flag to a signed-in user.
 * #432 built that endpoint — `GET /api/settings/mail-relay` — and `readRelay`
 * now fetches it, so the screen is live.
 *
 * What survives here is the GATE's copy: the mockup's own display values
 * (relayFixture, still rendered by the ratified screenshots) and the fixture
 * body the ORBIT_FIXTURES stand-in route answers with (RELAY_FIXTURE). Neither
 * value changed when the endpoint landed, so the gate still measures the port
 * rather than the data.
 * @type {{ address: string, status: import("orbit/lib/contract").RelaySettings["listening"], lastReceived: string, ingest: import("orbit/lib/contract").RelaySettings["ingest"] }}
 */
export const relayFixture = {
  address: "ned-k7f2m@in.harlow-home.orbit",
  status: "connected · listening",
  lastReceived: "policy-schedule.pdf · 2d ago",
  ingest: "enabled",
};

/**
 * The gate's body for `GET /api/settings/mail-relay` (ORBIT_FIXTURES only), in
 * the shape the engine answers: a bounded `listening` word rather than a
 * rendered status, and a bare timestamp rather than a sentence.
 *
 * KNOWN GAP (#1357): `lastReceivedLabel` is not a field the engine sends. This
 * answer carries the newest arrival's time and no document name, so the
 * mockup's "policy-schedule.pdf · 2d ago" can only come from here; live, the
 * screen shows the elapsed time alone.
 * @type {import("orbit/lib/contract").RelayAnswer & { relay: { lastReceivedLabel: string } }}
 */
export const RELAY_FIXTURE = {
  relay: {
    address: relayFixture.address,
    listening: relayFixture.status,
    /* 2d before the fixture's pinned noon, so the timestamp and the label agree. */
    lastReceived: "2026-08-11T12:00:00.000Z",
    lastReceivedLabel: relayFixture.lastReceived,
    ingest: relayFixture.ingest,
    adminPaused: false,
    unattributed: 0,
    /* #1410: a checked sender, so the gate's relay reads as it always did
       ("connected · listening"). The screen draws no sender block under
       fixtures at rest, so the ratified screenshots do not move; the other
       rows are the `?sender=` scenes below. */
    sender: { address: "ned.harlow@example.test", verified: true, verificationPending: false, expiresAt: null, lastForwardSigned: null },
    /* The same row in the member's list. The screens list extra addresses
       only, so this one is not drawn a second time. */
    senders: [{
      id: "sa-fixture-1", source: "account", address: "ned.harlow@example.test", verified: true,
      verificationPending: false, expiresAt: null, lastForwardSigned: null, daysLeft: null, heldMail: 0,
    }],
  },
};

/**
 * The gate's other two sender rows (#1410), `?sender=unchecked|sent`, fixtures
 * only. `sent` lapses far ahead so it never reads as lapsed whenever the gate
 * runs.
 * @type {Record<string, import("orbit/lib/contract").RelaySignInSender>}
 */
export const SENDER_SCENES = {
  unchecked: { address: "ned.harlow@example.test", verified: false, verificationPending: false, expiresAt: null, lastForwardSigned: null },
  sent: { address: "ned.harlow@example.test", verified: false, verificationPending: true, expiresAt: "2099-10-14T18:05:00.000Z", lastForwardSigned: null },
};
