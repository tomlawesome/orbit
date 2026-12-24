/*
 * SvelteKit's ambient types for this app: what `hooks.server.js` puts on
 * `event.locals` for the server loads, so that none of them asks a second
 * time (#789, #1326). Both answers are the API's own, typed by the contract
 * the engine shares with this app (ADR-0035). None of the three ever goes into
 * page data whole: the session holds the CSRF token.
 */
import type { InstanceState, SessionAnswer } from "orbit/lib/contract";

declare global {
  namespace App {
    interface Locals {
      /** The signed-in reader, set by the gate. Absent on open routes. */
      session?: SessionAnswer;
      /** What the gates read of the instance: null when it could not be read, absent when no gate asked. */
      instance?: InstanceState | null;
      /** The engine's own log, since a load may not import it. Set beside `session`. */
      log?: { warn(line: Record<string, unknown>): void };
    }
  }
}

export {};
