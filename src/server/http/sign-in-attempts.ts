import { log, operationalDetail } from "@/lib/logger";
import { createAddressAttempts, type AddressAttemptsEvent } from "@/server/http/address-attempts";

/*
 * The server's one count of failed password sign-ins per address (ADR-0054
 * sections 4 and 5, #2173). In memory only.
 */
const SWEEP_MS = 10 * 60 * 1000;

/** This many live entries dropped within an hour is a full store worth a line, and one line an hour is enough. */
const EVICTIONS_FOR_A_LINE = 100;
const HOUR_MS = 60 * 60 * 1000;

let evictions = 0;
let countingSince = -Infinity;
let lastFullLine = -Infinity;

/** Whether this eviction is the one to write a line for. */
function storeIsFull(): boolean {
  const now = performance.now();
  if (now - countingSince > HOUR_MS) {
    countingSince = now;
    evictions = 0;
  }
  evictions += 1;
  if (evictions < EVICTIONS_FOR_A_LINE || now - lastFullLine < HOUR_MS) return false;
  lastFullLine = now;
  return true;
}

/** Says what happened, never to which address. */
function report(event: AddressAttemptsEvent): void {
  if (event === "ban_started") {
    log.warn({
      event: "auth.address_limit",
      state: "degraded",
      reason: "attempts_exhausted",
      action: "none",
      impact: "none",
      setting: "authentication",
      detail: operationalDetail`ban_started`,
    });
  } else if (storeIsFull()) {
    log.warn({
      event: "auth.address_limit",
      state: "degraded",
      reason: "attempts_exhausted",
      action: "none",
      impact: "none",
      setting: "authentication",
      detail: operationalDetail`store_full`,
    });
  }
}

export const signInAttempts = createAddressAttempts({ onEvent: report });

/* Forgets on time on a quiet install too. Never keeps the process alive. */
setInterval(() => signInAttempts.sweep(), SWEEP_MS).unref();
