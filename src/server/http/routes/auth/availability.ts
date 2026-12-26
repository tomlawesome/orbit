import { isClaimed } from "@/lib/auth/bootstrap";
import { getAuthConfig } from "@/lib/env";
import { getBootPhase } from "@/server/boot";
import { readPublicContactAddress } from "@/server/instance-contact";
import { getKeyState } from "@/server/key-state";
import { outgoingMailReady } from "@/server/invitations/send";
import { hasAnyLocalCredential } from "@/server/local-credentials";
import { secondFactorConfigured } from "@/server/sign-in-approvals";
import { json } from "@/server/http/json";
import type { AvailabilityAnswer } from "@/server/http/types";

/**
 * Whether the signed-out sign-in door may offer to sign in, and where to say
 * so if it cannot (#788, #860, #869).
 *
 * Unauthenticated and reaches no session, on purpose: `/login` is prerendered
 * static HTML that reaches no database on its own (`web/src/routes/login/
 * +page.js`), and this is how it learns — client-side, in `onMount`, the same
 * way it already learns `returnTo` — whether authentication is configured at
 * all. `/api/health` deliberately does not carry this signal: that contract
 * belongs to the installer and the container HEALTHCHECK and must not shift.
 * `getAuthConfig()` throwing is the signal instead, and only the boolean
 * crosses the boundary — never the error itself, which is exactly what keeps
 * provider-supplied detail from ever reaching this response (the old e2e's
 * zero-occurrence assertion this route exists to preserve).
 *
 * The contact address rides along on the same read because the door is the
 * one and only signed-out surface that ever needs it (#860's non-goals rule
 * out a general public "instance profile"): anything that cannot tell whether
 * sign-in is configured has no other reason to ask for this either.
 *
 * `phase` (#869) is the one field that decides whether the door polls at
 * all: `"starting"` until `registerNode`'s own boot sequence finishes,
 * `"running"` for good after. It carries no detail beyond the two words —
 * no error text, no dependency name — for the same reason `configured` never
 * carries the thrown error: a signed-out visitor learning which subsystem
 * failed is reconnaissance, not diagnosis they are owed.
 *
 * `methods` (M7, ADR-0023 §1) says which sign-in methods this instance can
 * offer at all: `local` is always true (local sign-in is the baseline),
 * `oidc` is true only when `ORBIT_AUTH_OIDC=true` and fully configured. It
 * says nothing about whether any account actually uses either method —
 * except `localAccounts` (plan §2.7), the one fact the mixed-mode door needs:
 * whether any account has a password, so the "local login" line under the
 * gate appears only when it can lead somewhere. A boolean over the whole
 * table, never keyed by anything the visitor sent; false on a failed read,
 * so a hiccup hides a line rather than inventing one.
 *
 * `secondFactor` (#1033, ADR-0027 §2) says whether a password sign-in on this
 * instance is finished by an emailed approval. It is not a per-account fact
 * and cannot be: the factor is on for everybody or off for everybody, and the
 * only thing that switches it off is the instance having no mail relay
 * configured. Signed-out surfaces are told because the settings screen and the
 * door both have to say the same thing about it, and false on a failed read
 * for the same reason `localAccounts` is -- a hiccup understates what the
 * instance does rather than promising something it cannot do.
 *
 * `passwordReset` (#2172, ADR-0053 §7) says whether the door may offer to mail
 * a link that resets a forgotten password: outgoing mail is set up and some
 * account has a password to replace (`localAccounts`). It describes the
 * instance, never an account, and is false when either read fails, for the
 * same reason. It is apart from `secondFactor` because #1675 will let the two
 * differ.
 *
 * `claimed` (M7, ADR-0022) says whether the instance already has a primary
 * administrator: false is what puts the claim card in front of an anonymous
 * visitor. It is the presence of the `instance_authority` row and nothing
 * else, and it never says anything about the claim code, which lives only in
 * the container's log and this process's memory.
 *
 * `encryptionKey` (#1405) is `"usable"` or `"unusable"` (a verdict not yet
 * taken counts as unusable): with no usable key nobody can sign in, and the
 * door sends the reader to the locked screen instead of drawing a sign-in it
 * would only refuse. One word: never the reason or a key id. The contact
 * address is then the one address Orbit can still read, and the screen may
 * show it.
 */
export async function GET() {
  let configured = true;
  let oidcMethodAvailable = false;
  try {
    oidcMethodAvailable = getAuthConfig().oidc !== null;
  } catch {
    configured = false;
  }
  /* True unless the database says otherwise: a visitor is never told an
     instance is unclaimed on the strength of a failed read. The claim routes
     re-check the same row, so this field only chooses what the door draws. */
  let claimed = true;
  try {
    claimed = await isClaimed();
  } catch {
    claimed = true;
  }
  let localAccounts = false;
  try {
    localAccounts = await hasAnyLocalCredential();
  } catch {
    localAccounts = false;
  }
  let emailSecondFactor = false;
  try {
    emailSecondFactor = await secondFactorConfigured();
  } catch {
    emailSecondFactor = false;
  }
  let passwordReset = false;
  try {
    passwordReset = localAccounts && await outgoingMailReady();
  } catch {
    passwordReset = false;
  }
  let contactAddress = null;
  try {
    contactAddress = await readPublicContactAddress();
  } catch {
    // Non-critical to the door's headline signal; a hiccup reading the
    // address must not be mistaken for authentication being unconfigured.
    contactAddress = null;
  }
  const phase = getBootPhase();
  const encryptionKey = getKeyState().verdict === "usable" ? "usable" : "unusable";
  return json(
    {
      configured,
      claimed,
      methods: { local: true, oidc: oidcMethodAvailable, localAccounts, secondFactor: emailSecondFactor, passwordReset },
      phase,
      encryptionKey,
      contactAddress,
    } satisfies AvailabilityAnswer,
    { headers: { "cache-control": "no-store" } },
  );
}
