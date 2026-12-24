import type { Page } from "@playwright/test";
import { claimInstanceAsAdministrator } from "./bootstrap";
import { sessionHeaders } from "./households";
import { until } from "./until";

/**
 * #1080: one administrator per Playwright worker.
 *
 * The suite used to run on one worker because every spec signed in as the
 * same "Orbit Administrator" and so shared one sky: anything a spec left
 * behind joined the next spec's drawn set (#730, #711). The owner's ruling
 * is one administrator PER WORKER — not per spec, and no extra stacks — so
 * each worker signs in as its own identity and sees only what its own specs
 * made.
 *
 * The identities are ordinary accounts. tests/oidc/server.mjs carries a
 * fixed identity set per worker slot ("Orbit W3 Administrator", "Orbit W3
 * Member", ...), a first sign-in creates the account exactly as any OIDC
 * sign-in does, and `ensureWorkerAdministrator` below has the instance's
 * FIRST administrator — the one the claim made (ADR-0022) — grant
 * `isInstanceAdmin` through the administration API's own route
 * (PUT /api/admin/users, src/server/admin-repository.ts). No test-only hook
 * enters the shipped image.
 *
 * Keyed on TEST_PARALLEL_INDEX, not TEST_WORKER_INDEX: the worker index
 * grows every time Playwright replaces a worker (a crash, a serial-mode
 * retry), while the parallel index stays within 0..workers-1 — so a retried
 * file signs in as a real, already-provisioned identity rather than minting
 * a new account per attempt, and the account population stays bounded
 * (#1077).
 *
 * Promotion is LAZY and idempotent, on the households.ts principle that
 * failure must be loud: every helper here throws rather than falling back.
 * Lazy matters because the database may be reset between spec files
 * (#1077): whatever a reset removes, the next sign-in recreates the account
 * and the next `ensureWorkerAdministrator` restores the grant, through the
 * same two real routes.
 */

/** How many identity sets tests/oidc/server.mjs carries. Not the worker
 * count — playwright.config.ts decides that — but its ceiling. */
export const WORKER_IDENTITY_SETS = 8;

export type WorkerRole = "administrator" | "member" | "outsider" | "newcomer" | "doorstep";

function parallelIndex(): number {
  const raw = process.env.TEST_PARALLEL_INDEX;
  const index = Number(raw);
  if (!Number.isInteger(index) || index < 0) {
    throw new Error(
      `#1080: TEST_PARALLEL_INDEX is "${raw}" — worker identities exist only inside Playwright's worker processes`,
    );
  }
  if (index >= WORKER_IDENTITY_SETS) {
    throw new Error(
      `#1080: parallel index ${index} has no identity set — tests/oidc/server.mjs carries ${WORKER_IDENTITY_SETS}; add sets there before raising the worker count`,
    );
  }
  return index;
}

/** This worker's name for a role, matching tests/oidc/server.mjs exactly.
 * No name here is a substring of any other identity's name, because
 * getByRole's `name` matches substrings by default and the provider's
 * chooser lists every identity at once. */
export function workerAccount(role: WorkerRole): string {
  const titles: Record<WorkerRole, string> = {
    administrator: "Administrator",
    member: "Member",
    outsider: "Outsider",
    newcomer: "Newcomer",
    doorstep: "Doorstep",
  };
  return `Orbit W${parallelIndex()} ${titles[role]}`;
}

/** This worker's email for a role, matching tests/oidc/server.mjs exactly —
 * the address invitation and verification mail for this identity lands on
 * in GreenMail, so per-worker identities also mean per-worker mailboxes. */
export function workerEmail(role: WorkerRole): string {
  return `w${parallelIndex()}-${role}@example.test`;
}

/** #2075: how many second-factor readers tests/oidc/server.mjs carries per
 * worker slot, one per repeat. ADR-0027 §8 allows five approval mails per
 * reader per hour and second-factor.spec.ts sends three per run, so repeats
 * cannot share a reader. Must match SECOND_FACTOR_REPEATS there. */
export const SECOND_FACTOR_REPEATS = 5;

function secondFactorRepeat(repeat: number): number {
  if (!Number.isInteger(repeat) || repeat < 0 || repeat >= SECOND_FACTOR_REPEATS) {
    throw new Error(
      `#2075: repeat ${repeat} has no second-factor reader — tests/oidc/server.mjs carries ${SECOND_FACTOR_REPEATS} per worker (five approval mails per reader per hour, ADR-0027 §8); add readers there before repeating more`,
    );
  }
  return repeat;
}

/** This worker's second-factor reader for one repeat, matching
 * tests/oidc/server.mjs exactly. */
export function secondFactorAccount(repeat: number): string {
  return `Orbit W${parallelIndex()} Second-factor ${secondFactorRepeat(repeat)}`;
}

/** That reader's address: its own GreenMail mailbox. */
export function secondFactorEmail(repeat: number): string {
  return `w${parallelIndex()}-second-factor-${secondFactorRepeat(repeat)}@example.test`;
}

/**
 * THE ONE PASSWORD an account ever gets from a spec (the FIXTURE_PASSWORD
 * rule, support/local-credentials.ts): deterministic from the account name,
 * so every file that gives this worker's identity a password gives it the
 * same one and `ensureLocalPassword` stays idempotent.
 */
export function workerFixturePassword(account: string): string {
  return `e2e-${account.toLowerCase().replace(/[^a-z0-9]+/gu, "-")}-fixture-1080`;
}

/**
 * Makes the signed-in reader on `page` an instance administrator, through
 * the real path: probe the administration API as them, and where it refuses,
 * have the claimed first administrator grant the flag from their own
 * signed-in context. The grant is per-request state (maintenance.ts reads
 * `isInstanceAdmin` uncached), so the page's existing session holds the
 * power the moment the PUT lands — no re-sign-in.
 *
 * Safe under concurrency: a parallel worker doing the same thing serialises
 * on admin-repository.ts's advisory lock, and a claim raced by another
 * worker is a 409 the claim path already treats as success.
 */
/**
 * The chooser click starts a redirect chain through the provider and back
 * through /api/auth/callback, which is what actually sets the session
 * cookie — a probe fired straight after the click races it
 * (v19-screen-reader.spec.ts documents the same race). Wait for the session
 * to say `authenticated` before asking anything that needs it.
 */
export async function waitForAuthenticatedSession(page: Page): Promise<void> {
  await until("the session to say authenticated after the sign-in click (#1080)", async () => {
    const response = await page.request.get("/api/auth/session", { maxRetries: 2 });
    if (!response.ok()) return false;
    const session = (await response.json()) as { authenticated?: boolean };
    return session.authenticated === true;
  });
}

/**
 * Records this worker's reader as having already taken the first-run walk,
 * through the route "take the walk again" writes.
 *
 * #1077 does exactly this for the instance's FIRST administrator, before it
 * takes the seed, and its commit says why: without it the tour card went up
 * over /home in file after file and covered the controls specs click --
 * v19-mail-review timed out twice that way. The tour ships off now (#1254),
 * so the record is a guard for the day it is switched on in the stack, not
 * something a spec needs today. The worker identities are not in
 * that seed. They are made by their own first sign-in and taken away again by
 * the next reset, so each one meets /home as a reader who has never seen the
 * walk unless this puts the record back.
 *
 * The three files whose subject IS the walk are unaffected: each sets the
 * record to null itself after signing in (web/tests/rig/v19-tour.spec.js, and
 * the rig's v19-axe-sweep/v19-screen-reader do the same), rather than relying on it
 * never having been written.
 *
 * ONLY WHEN THERE IS NOTHING THERE, which is not an optimisation. The record
 * is a timestamp, and the rig's v19-tour journey 2 proves a skip holds across a new
 * sign-in by asserting the SAME timestamp comes back in a second browser --
 * so writing a fresh one on every sign-in fails that journey, as it did the
 * first time this was written. The seed writes it once for the first
 * administrator; this writes it once for each worker's.
 */
async function recordWalkTaken(page: Page): Promise<void> {
  const current = await page.request.get("/api/settings/tour", { maxRetries: 2 });
  if (!current.ok()) {
    throw new Error(`#1080: this worker's reader could not read the walk record (HTTP ${current.status()})`);
  }
  const { tour } = (await current.json()) as { tour?: { tourSeenAt: string | null } };
  if (tour?.tourSeenAt) return;

  const recorded = await page.request.put("/api/settings/tour", {
    headers: await sessionHeaders(page),
    data: { tourSeenAt: new Date().toISOString() },
  });
  if (!recorded.ok()) {
    throw new Error(`#1080: this worker's reader could not record the walk as taken (HTTP ${recorded.status()})`);
  }
}

export async function ensureWorkerAdministrator(page: Page): Promise<void> {
  await waitForAuthenticatedSession(page);
  await recordWalkTaken(page);
  const probe = await page.request.get("/api/admin/users", { maxRetries: 2 });
  if (probe.ok()) return;
  if (probe.status() !== 403) {
    throw new Error(`#1080: the administration probe answered HTTP ${probe.status()}, not 200 or 403`);
  }

  const browser = page.context().browser();
  if (!browser) throw new Error("#1080: this page has no browser to open the first administrator's context from");
  const email = workerEmail("administrator");

  await claimInstanceAsAdministrator(browser, {
    afterSignIn: async (primary) => {
      const listed = await primary.request.get("/api/admin/users", { maxRetries: 2 });
      if (!listed.ok()) {
        throw new Error(`#1080: the first administrator could not list accounts (HTTP ${listed.status()})`);
      }
      const { users } = (await listed.json()) as {
        users: { id: string; email: string | null; isInstanceAdmin: boolean }[];
      };
      const target = users.find((one) => one.email === email);
      if (!target) {
        throw new Error(`#1080: no account for ${email} — the worker administrator must sign in before promotion`);
      }
      if (!target.isInstanceAdmin) {
        /* #2073: giving administrator access re-challenges the acting
           administrator (#1633, intent administrator_set). The first
           administrator has no password, so the challenge is a step-up
           through the provider, the same round trip ensureLocalPassword
           walks; its proof cookie stays in this context and the PUT spends it. */
        const started = await primary.request.post("/api/auth/step-up/start", {
          headers: await sessionHeaders(primary),
          maxRedirects: 0,
          data: { intent: "administrator_set", returnTo: "/home" },
        });
        if (started.status() !== 302) {
          throw new Error(`#2073: the step-up for promoting ${email} did not start (HTTP ${started.status()})`);
        }
        const provider = started.headers()["location"];
        if (!provider) throw new Error("#2073: the step-up named no provider to go to");
        const appHost = new URL(primary.url()).host;
        await primary.goto(provider);
        await primary.getByRole("link", { name: "Orbit Administrator" }).click();
        /* The callback mints the proof, then the app sends the browser on
           (home, or the arrival for a reader with no household, #840). */
        await primary.waitForURL((url) => url.host === appHost && !url.pathname.startsWith("/api/auth/"));
        const granted = await primary.request.put("/api/admin/users", {
          headers: await sessionHeaders(primary),
          data: { userId: target.id, administrator: true },
        });
        if (!granted.ok()) {
          throw new Error(`#1080: promoting ${email} was refused (HTTP ${granted.status()})`);
        }
      }
    },
  });

  const again = await page.request.get("/api/admin/users", { maxRetries: 2 });
  if (!again.ok()) {
    throw new Error(`#1080: ${email} is still not an administrator after promotion (HTTP ${again.status()})`);
  }
}
