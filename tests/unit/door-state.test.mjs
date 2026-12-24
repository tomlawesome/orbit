import { describe, expect, it } from "vitest";

import {
  CLAIM, DOOR, FAILED, LOCAL, LOCKED, MIXED, STARTING, STARTING_BACKSTOP_MS, UNCONFIGURED,
  applyStartingBackstop, availabilityOf, cardMessageFor, claimFromHash, doorMessageFor,
  doorModeOf, failedMessage, nextDoorState, phaseOf, readinessOf,
} from "$lib/flight/door-state.js";

/*
 * The three states the sign-in door can be in (#788), pinned without a
 * browser: the ratified wording (design/v19/signin-states/round-1/
 * README.md, direction C, owner-ratified 2026-09-06), the unset-address
 * fallback #860 makes possible, and the precedence that decides which state
 * wins when more than one check has an opinion.
 */

describe("reading /api/health's public body", () => {
  it("recognises all three readiness words", () => {
    expect(readinessOf({ status: "ready" })).toBe("ready");
    expect(readinessOf({ status: "degraded" })).toBe("degraded");
    expect(readinessOf({ status: "maintenance" })).toBe("maintenance");
  });

  it("trusts nothing it cannot parse: not a fourth state, just unreadable", () => {
    expect(readinessOf(null)).toBeNull();
    expect(readinessOf(undefined)).toBeNull();
    expect(readinessOf("ready")).toBeNull();
    expect(readinessOf({ status: "starting-up" })).toBeNull();
    expect(readinessOf({})).toBeNull();
  });
});

describe("reading /api/auth/availability's phase field (#869)", () => {
  it("recognises both boot-phase words", () => {
    expect(phaseOf({ phase: "starting" })).toBe("starting");
    expect(phaseOf({ phase: "running" })).toBe("running");
  });

  it("trusts nothing it cannot parse: not a third state, just unreadable", () => {
    expect(phaseOf(null)).toBeNull();
    expect(phaseOf(undefined)).toBeNull();
    expect(phaseOf("starting")).toBeNull();
    expect(phaseOf({ phase: "booting" })).toBeNull();
    expect(phaseOf({})).toBeNull();
  });
});

describe("reading /api/auth/availability's public body", () => {
  it("reads configured and the contact address, and nothing else", () => {
    expect(availabilityOf({ configured: true, contactAddress: null })).toEqual({
      configured: true, contactAddress: null,
    });
    expect(availabilityOf({ configured: false, contactAddress: "ops@example.com" })).toEqual({
      configured: false, contactAddress: "ops@example.com",
    });
  });

  it("drops any field beyond the two it knows, however the body is shaped", () => {
    const hostile = "provider-secret-sentinel.invalid/private-tenant";
    const answer = availabilityOf({
      configured: false,
      contactAddress: null,
      error: { code: "auth_not_configured", message: hostile, provider: hostile },
    });
    expect(answer).toEqual({ configured: false, contactAddress: null });
    expect(JSON.stringify(answer)).not.toContain(hostile);
  });

  it("is unreadable without a boolean configured field", () => {
    expect(availabilityOf(null)).toBeNull();
    expect(availabilityOf({})).toBeNull();
    expect(availabilityOf({ configured: "true" })).toBeNull();
  });

  it("treats a non-string contact address as absent rather than guessing", () => {
    expect(availabilityOf({ configured: true, contactAddress: 12345 })).toEqual({
      configured: true, contactAddress: null,
    });
  });
});

describe("deciding the door's next state (#869: phase, not readiness, decides starting)", () => {
  it("opens the door when running, ready and configured", () => {
    expect(nextDoorState({ phase: "running", readiness: "ready", availability: { configured: true, contactAddress: null } }))
      .toBe(DOOR);
  });

  it("treats maintenance as healthy for the door's own purposes", () => {
    expect(nextDoorState({ phase: "running", readiness: "maintenance", availability: { configured: true, contactAddress: null } }))
      .toBe(DOOR);
  });

  it("is starting whenever phase is starting, whatever readiness or availability say (criterion 1)", () => {
    expect(nextDoorState({ phase: "starting", readiness: null, availability: null })).toBe(STARTING);
    expect(nextDoorState({ phase: "starting", readiness: "degraded", availability: null })).toBe(STARTING);
    expect(nextDoorState({ phase: "starting", readiness: "ready", availability: { configured: true, contactAddress: null } }))
      .toBe(STARTING);
  });

  it("names the unconfigured state on its own, distinct from a hard failure", () => {
    expect(nextDoorState({ phase: "running", readiness: "ready", availability: { configured: false, contactAddress: null } }))
      .toBe(UNCONFIGURED);
  });

  it("fails at once, not waiting, when phase is running but readiness is degraded (criterion 2: boot is done, the database is the problem)", () => {
    expect(nextDoorState({ phase: "running", readiness: "degraded", availability: { configured: true, contactAddress: null } }))
      .toBe(FAILED);
  });

  it("fails closed when phase is running but readiness could not be read at all", () => {
    expect(nextDoorState({ phase: "running", readiness: null, availability: null })).toBe(FAILED);
  });

  it("fails closed when phase itself could not be read, regardless of anything else", () => {
    expect(nextDoorState({ phase: null, readiness: "ready", availability: { configured: true, contactAddress: null } }))
      .toBe(FAILED);
  });

  it("fails closed when running and ready but availability could not be read", () => {
    expect(nextDoorState({ phase: "running", readiness: "ready", availability: null })).toBe(FAILED);
  });
});

describe("the STARTING backstop (#869, criterion 3): a pure decision over a passed-in clock, not a wall-clock wait", () => {
  it("keeps polling before the deadline", () => {
    expect(applyStartingBackstop(STARTING, 1_000, 999)).toBe(STARTING);
  });

  it("fails at the deadline, not only strictly after it", () => {
    expect(applyStartingBackstop(STARTING, 1_000, 1_000)).toBe(FAILED);
  });

  it("fails once the deadline has passed", () => {
    expect(applyStartingBackstop(STARTING, 1_000, 1_001)).toBe(FAILED);
  });

  it("leaves a state that is no longer STARTING unaffected, whatever the clock says", () => {
    expect(applyStartingBackstop(DOOR, 1_000, 5_000)).toBe(DOOR);
    expect(applyStartingBackstop(UNCONFIGURED, 1_000, 5_000)).toBe(UNCONFIGURED);
    expect(applyStartingBackstop(FAILED, 1_000, 0)).toBe(FAILED);
  });

  it("is bounded at 2 minutes, matching the issue's own words", () => {
    expect(STARTING_BACKSTOP_MS).toBe(120_000);
  });
});

describe("the door's fixed wording", () => {
  it("uses the owner's exact ratified words for the first two states", () => {
    expect(doorMessageFor(UNCONFIGURED)).toEqual({
      primary: "Sign-in isn’t set up yet.",
      sub: "The administrator needs to configure authentication before the door can open.",
    });
    expect(doorMessageFor(STARTING)).toEqual({
      primary: "Orbit is waking up.",
      sub: "Sign-in will appear by itself in a moment.",
    });
  });

  it("names the address when one is set", () => {
    expect(failedMessage("ops@example.com")).toEqual({
      primary: "Orbit couldn’t open safely.",
      sub: "It’s not you, it’s us. If it keeps happening, let us know at ops@example.com.",
    });
  });

  it("drops the whole second sentence when no address is set (#860) — no empty address, no dangling \"at\"", () => {
    expect(failedMessage(null)).toEqual({
      primary: "Orbit couldn’t open safely.",
      sub: "It’s not you, it’s us.",
    });
    expect(failedMessage(undefined)).toEqual({
      primary: "Orbit couldn’t open safely.",
      sub: "It’s not you, it’s us.",
    });
    expect(failedMessage("")).toEqual({
      primary: "Orbit couldn’t open safely.",
      sub: "It’s not you, it’s us.",
    });
    expect(failedMessage("   ")).toEqual({
      primary: "Orbit couldn’t open safely.",
      sub: "It’s not you, it’s us.",
    });
  });

  it("never echoes anything but its own words and the address it was handed", () => {
    // Simulates a body that slipped a hostile string past availabilityOf --
    // proving the property holds even if that guard were ever weakened.
    const hostile = "provider-secret-sentinel.invalid/private-tenant";
    const message = doorMessageFor(FAILED, hostile);
    expect(message.sub).toContain(hostile); // the address itself is meant to show
    expect(message.sub).not.toContain("error");
    expect(message.primary).not.toContain(hostile);

    const withoutAddress = doorMessageFor(UNCONFIGURED, hostile);
    expect(JSON.stringify(withoutAddress)).not.toContain(hostile);
  });

  it("renders the door itself as empty words, never a placeholder string", () => {
    expect(doorMessageFor(DOOR)).toEqual({ primary: "", sub: "" });
  });
});

/*
 * WHICH FACE AN OPEN DOOR WEARS (#914), pinned the same way: the owner's
 * 2026-09-09 composition ruling (docs/plans/m7-local-accounts.md §2.7,
 * design/owner-decisions.md) as a decision with no fetch, no timer and no
 * DOM in it.
 */
describe("the open door's three faces", () => {
  it("puts the claim card up, and nothing else, on an unclaimed instance", () => {
    expect(doorModeOf({ configured: true, claimed: false, methods: { local: true, oidc: true } }))
      .toEqual({ mode: CLAIM, localAccounts: false, oidc: true });
    /* Unclaimed wins over every method the body reports: there is nobody to
       sign in as yet, whatever is configured. The provider fact still rides
       out, because the create card that follows the claim offers it in one
       line or leaves it off. */
    expect(doorModeOf({ claimed: false, methods: { local: true, oidc: false, localAccounts: true } }))
      .toEqual({ mode: CLAIM, localAccounts: false, oidc: false });
  });

  it("shows the sign-in card outright when local accounts are the only way in", () => {
    expect(doorModeOf({ claimed: true, methods: { local: true, oidc: false } }))
      .toEqual({ mode: LOCAL, localAccounts: false, oidc: false });
    expect(doorModeOf({ claimed: true, methods: { local: true, oidc: false, localAccounts: true } }))
      .toEqual({ mode: LOCAL, localAccounts: true, oidc: false });
  });

  it("leaves the ratified door alone in mixed mode, and offers the line only when a credential exists", () => {
    expect(doorModeOf({ claimed: true, methods: { local: true, oidc: true } }))
      .toEqual({ mode: MIXED, localAccounts: false, oidc: true });
    expect(doorModeOf({ claimed: true, methods: { local: true, oidc: true, localAccounts: true } }))
      .toEqual({ mode: MIXED, localAccounts: true, oidc: true });
    /* The one thing that must never happen by accident: a line offering a
       sign-in method nobody has an account for. */
    expect(doorModeOf({ claimed: true, methods: { local: true, oidc: true, localAccounts: "yes" } }).localAccounts)
      .toBe(false);
  });

  it("falls back to the ratified door for a body it cannot read", () => {
    /* An unreadable answer is not evidence of anything, so it lands on the
       screen every reader already knows rather than on a new one. This is
       also why the fidelity gate's default answer, a whole provider one, may
       stand for the short one it replaced: the door reads both the same. */
    // own-answer: malformed bodies, which the door must survive
    for (const body of [null, undefined, "claimed", {}, { configured: true, phase: "running" },
      { claimed: true }, { claimed: true, methods: null }, { claimed: true, methods: { oidc: "true" } }]) {
      expect(doorModeOf(body)).toEqual({ mode: MIXED, localAccounts: false, oidc: true });
    }
  });

  it("reads claimed strictly, so only an explicit false puts up the claim card", () => {
    expect(doorModeOf({ claimed: "false", methods: { oidc: true } }).mode).toBe(MIXED);
    expect(doorModeOf({ claimed: 0, methods: { oidc: true } }).mode).toBe(MIXED);
  });
});

describe("the claim code in the address fragment (ADR-0022 §1)", () => {
  it("reads the notice's own link", () => {
    expect(claimFromHash("#claim=ABCD-EFGH-2345")).toBe("ABCD-EFGH-2345");
    /* case-insensitive on entry, per the notice */
    expect(claimFromHash("#claim=abcd-efgh")).toBe("ABCD-EFGH");
  });

  it("answers nothing for a fragment that is not one", () => {
    for (const hash of ["", "#", "#ask", "#claim=", null, undefined, 42,
      "#claim=ABCD EFGH", "#claim=ABCD-EFGH!", "#claim=<script>", "#claim=ABCDE",
      "#claim=ABCD&next=//evil.example", "?claim=ABCD"]) {
      expect(claimFromHash(/** @type {string} */ (hash))).toBeNull();
    }
  });

  it("accepts only the base32 alphabet the notice prints", () => {
    /* 0, 1, 8 and 9 are not in RFC 4648 base32, so a code containing one was
       mistyped and is refused here rather than sent to the server. */
    expect(claimFromHash("#claim=A0CD")).toBeNull();
    expect(claimFromHash("#claim=A1CD")).toBeNull();
    expect(claimFromHash("#claim=ABC7")).toBe("ABC7");
  });
});

describe("#1789 FR-S1: sign-in briefly unavailable", () => {
  it("says to try again shortly, not the generic 'didn't work'", () => {
    const words = cardMessageFor("sign_in_unavailable");
    expect(words).not.toBe(cardMessageFor("some_unknown_code"));
    expect(words).toMatch(/shortly/i);
    expect(words).not.toContain("_");
  });
});

describe("what a refused card says", () => {
  it("speaks Orbit's own words for every code the four routes answer with", () => {
    for (const code of ["bootstrap_invalid", "bootstrap_claimed", "bootstrap_unavailable",
      "bootstrap_required", "credentials_invalid", "too_many_attempts", "password_rejected",
      "setup_token_invalid", "invalid_request"]) {
      expect(cardMessageFor(code)).toBeTruthy();
      expect(cardMessageFor(code)).not.toContain("_");
    }
  });

  it("never repeats a code, a field name or anything it was handed", () => {
    const hostile = "provider-secret-sentinel.invalid/private-tenant";
    expect(cardMessageFor(hostile)).toBe(cardMessageFor(undefined));
    expect(cardMessageFor(hostile)).not.toContain(hostile);
    expect(cardMessageFor({ message: hostile })).not.toContain(hostile);
  });

  it("answers a wrong password and an unknown address with the identical sentence", () => {
    /* The route deliberately cannot tell them apart; a card that could would
       hand back the account-existence oracle the route refuses. */
    expect(cardMessageFor("credentials_invalid")).toBe(
      "That email address and password do not match an Orbit account.",
    );
  });

  it("cannot carry the contact address into a disabled account's refusal (#1070): the function has nowhere to put one", () => {
    /* Owner, 2026-09-19: the public contact address stays on the door's own
       "couldn't open safely" screen (failedMessage, which does take one) but
       must never reach a disabled or banned account's sign-in refusal.
       cardMessageFor is what renders that refusal, and it is a static switch
       on the error code alone — proven structurally, by arity, so a later
       change that threaded an address parameter through would fail this
       assertion before a single message string needed to change. */
    expect(cardMessageFor.length).toBe(1);
    for (const code of ["credentials_invalid", "too_many_attempts", "invalid_request"]) {
      expect(cardMessageFor(code)).not.toContain("@");
    }
  });
});

/*
 * #1405: with no usable encryption key nobody can sign in, so the door must
 * not be drawn at all: it sends the reader to the maintenance screen that says
 * why (`SignIn.svelte` answers LOCKED with location.replace("/maintenance")).
 * The word comes from `GET /api/auth/availability`'s new `encryptionKey` field.
 */
describe("the door when Orbit has no usable encryption key (#1405)", () => {
  const configured = { configured: true, contactAddress: null };

  it("reads the encryption key word off the availability body, and keeps it", () => {
    expect(availabilityOf({ configured: true, contactAddress: null, encryptionKey: "unusable" }))
      .toMatchObject({ configured: true, encryptionKey: "unusable" });
    expect(availabilityOf({ configured: true, contactAddress: null, encryptionKey: "usable" }))
      .toMatchObject({ configured: true, encryptionKey: "usable" });
  });

  it("does not treat an unknown or missing word as locked", () => {
    expect(availabilityOf({ configured: true, contactAddress: null, encryptionKey: "sideways" })?.encryptionKey).not.toBe("unusable");
    expect(availabilityOf({ configured: true, contactAddress: null })?.encryptionKey).not.toBe("unusable");
  });

  it("is LOCKED once boot is done and the key is unusable, whatever readiness says", () => {
    const availability = { ...configured, encryptionKey: "unusable" };
    for (const readiness of ["ready", "maintenance", "degraded", null]) {
      expect(nextDoorState({ phase: "running", readiness, availability }), `readiness ${readiness}`).toBe(LOCKED);
    }
  });

  it("is LOCKED even when authentication is not configured: the key is the more basic fault", () => {
    expect(nextDoorState({
      phase: "running", readiness: "ready", availability: { configured: false, contactAddress: null, encryptionKey: "unusable" },
    })).toBe(LOCKED);
  });

  it("is still STARTING while the process is booting: there is no verdict to report yet", () => {
    expect(nextDoorState({
      phase: "starting", readiness: null, availability: { ...configured, encryptionKey: "unusable" },
    })).toBe(STARTING);
  });

  it("changes nothing for a usable key, or for an availability body that never mentions one", () => {
    expect(nextDoorState({ phase: "running", readiness: "ready", availability: { ...configured, encryptionKey: "usable" } })).toBe(DOOR);
    expect(nextDoorState({ phase: "running", readiness: "ready", availability: configured })).toBe(DOOR);
    expect(nextDoorState({ phase: "running", readiness: "degraded", availability: { ...configured, encryptionKey: "usable" } })).toBe(FAILED);
    expect(nextDoorState({ phase: "running", readiness: "ready", availability: { configured: false, contactAddress: null, encryptionKey: "usable" } }))
      .toBe(UNCONFIGURED);
  });
});
