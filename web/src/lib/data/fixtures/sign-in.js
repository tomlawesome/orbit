/**
 * THE SIGN-IN ANSWERS, WHOLE (#2145).
 *
 * Every field the engine sends is here, so a test or a screen that stands in
 * for the engine's answer takes one of these instead of writing a shorter one
 * that lacks a field the engine always sends. A test that needs one different
 * value asks for it by name with `answerWith` (../answer-with.js).
 *
 * Every date is a literal, for the reason the other fixtures give.
 */

/**
 * `GET /api/auth/session` with no session: the 401 body.
 * @type {import("orbit/lib/contract").SignedOutAnswer}
 */
export const SIGNED_OUT_FIXTURE = { authenticated: false };

/**
 * `GET /api/auth/availability`, one per face the door can wear. `provider` is
 * the ratified door: a provider, no local account, nothing unclaimed.
 * No scene has outgoing mail, so none asks for an emailed approval or offers a
 * reset by mail.
 * @type {Record<string, import("orbit/lib/contract").AvailabilityAnswer>}
 */
export const AVAILABILITY_FIXTURES = {
  provider: {
    configured: true,
    claimed: true,
    methods: { local: true, oidc: true, localAccounts: false, secondFactor: false, passwordReset: false },
    phase: "running",
    encryptionKey: "usable",
    contactAddress: null,
  },
  mixed: {
    configured: true,
    claimed: true,
    methods: { local: true, oidc: true, localAccounts: true, secondFactor: false, passwordReset: false },
    phase: "running",
    encryptionKey: "usable",
    contactAddress: null,
  },
  local: {
    configured: true,
    claimed: true,
    methods: { local: true, oidc: false, localAccounts: true, secondFactor: false, passwordReset: false },
    phase: "running",
    encryptionKey: "usable",
    contactAddress: null,
  },
  unclaimed: {
    configured: true,
    claimed: false,
    methods: { local: true, oidc: true, localAccounts: false, secondFactor: false, passwordReset: false },
    phase: "running",
    encryptionKey: "usable",
    contactAddress: null,
  },
  closed: {
    configured: false,
    claimed: true,
    methods: { local: true, oidc: false, localAccounts: false, secondFactor: false, passwordReset: false },
    phase: "running",
    encryptionKey: "usable",
    contactAddress: null,
  },
};

/**
 * `GET /api/health`.
 * @type {Record<string, import("orbit/lib/contract").HealthAnswer>}
 */
export const HEALTH_FIXTURES = {
  ready: { status: "ready", service: "orbit", timestamp: "2026-09-12T12:00:00.000Z" },
  degraded: { status: "degraded", service: "orbit", timestamp: "2026-09-12T12:00:00.000Z" },
};
