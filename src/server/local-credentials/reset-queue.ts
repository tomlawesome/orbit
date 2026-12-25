/**
 * THE QUEUE BEHIND THE FORGOTTEN-PASSWORD FORM (#2172, ADR-0053 §2).
 *
 * The route adds what was typed and answers at once, so the answer cannot
 * depend on the address. One worker then goes through the addresses, one at a
 * time. It is memory only: a restart loses what is waiting, and the member
 * asks again.
 *
 * Two rules keep a stranger from holding it: an address has one place however
 * often it is asked for, and only so many may wait.
 */

import { log, operationalDetail } from "@/lib/logger";
import { createPasswordResetWorker, type PasswordResetWorker } from "@/server/local-credentials/reset-request";

/** How many may wait, besides the one being worked on. */
const WAITING_LIMIT = 64;
/** The longest address there can be; longer text is nobody's. */
const ADDRESS_MAX_LENGTH = 254;

export interface PasswordResetQueue {
  /** Returns at once and never throws, whatever was typed. */
  add(typedAddress: string): void;
  /** The addresses waiting, and the one being worked on. */
  readonly size: number;
}

/**
 * A dropped request. The `authentication` setting makes this a source of its
 * own to the logger: a flood says it once per cooldown, and cannot hide the
 * worker's own line about mail that fails, which names `mail`.
 */
function recordFull(): void {
  log.warn({
    event: "auth.reset",
    state: "degraded",
    reason: "unexpected_failure",
    action: "none",
    impact: "application_degraded",
    setting: "authentication",
    detail: operationalDetail`queue_full`,
  });
}

export function createPasswordResetQueue(worker: PasswordResetWorker): PasswordResetQueue {
  /** What was typed, by its trimmed lower-case form, oldest first. The first is the one being worked on. */
  const places = new Map<string, string>();
  let running = false;

  async function run(): Promise<void> {
    for (let next = places.entries().next(); !next.done; next = places.entries().next()) {
      const [key, typed] = next.value;
      try {
        await worker.handle(typed);
      } catch {
        /* A worker logs its own outcome and does not reject. One that did must
           not cost the addresses behind it their turn. */
      }
      places.delete(key);
    }
    running = false;
  }

  return {
    add(typedAddress) {
      const typed = typedAddress.trim();
      if (typed.length === 0 || typed.length > ADDRESS_MAX_LENGTH) return;
      const key = typed.toLowerCase();
      /* Before the limit: joining a place takes none. */
      if (places.has(key)) return;
      if (places.size > WAITING_LIMIT) {
        recordFull();
        return;
      }
      places.set(key, typed);
      if (running) return;
      running = true;
      /* On a later turn, so no work on an address starts inside the request. */
      setImmediate(() => { void run(); });
    },
    get size() {
      return places.size;
    },
  };
}

/** The one queue this Orbit has, which the route adds to. */
export const passwordResetQueue = createPasswordResetQueue(createPasswordResetWorker());
