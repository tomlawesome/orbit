/**
 * The scanner health check and the scanner-outage alert (#1419).
 *
 * Standard pattern: a periodic health check that raises a rate-limited alert.
 * The document-maintenance cycle runs the check every five minutes while
 * scanning is enabled; the alert goes once the scanner has failed every check
 * for 5 minutes, and a held upload raises it only then (#2080). Both use one
 * fault key, so the 24-hour repeat limit in `admin-alert.ts` covers both and
 * an outage is mailed once a day, however it was noticed. A check that
 * finds the scanner answering ends an open outage, so a later failure is a
 * new outage with its own start time; held documents are scanned by the
 * existing retry. One "scanner is back" mail follows when an alerted outage
 * ends.
 *
 * #2080: the alert waits until the scanner has failed every check for
 * `SCANNER_ALERT_AFTER_MS` (the "pending" period before "firing" of an alert
 * rule), so a scanner restarted by an update sends nothing. A held upload
 * follows the same rule: it can alert only once the health check has itself
 * seen the outage last that long. An alerted outage that ends sends one
 * "back" mail.
 */
import { count, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { documentStagingObjects } from "@/db/schema";
import { log } from "@/lib/logger";
import { endAdminAlertFault, raiseAdminAlert } from "@/server/admin-alert";

/** The one fault key a scanner outage is mailed under, whoever noticed it. */
export const SCANNER_UNAVAILABLE_FAULT_KEY = "malware-scanner";

/** How long the scanner must have failed every check before the alert fires (#2080). */
export const SCANNER_ALERT_AFTER_MS = 5 * 60 * 1_000;

/**
 * When the current run of failed checks began, or null while the last check
 * passed. Process-local: a restart starts the count again, which only delays
 * an alert.
 */
let failingSince: Date | null = null;

/** How often the maintenance cycle checks the scanner. */
export const SCANNER_HEALTH_CHECK_INTERVAL_MS = 5 * 60 * 1_000;

async function heldDocumentCount(): Promise<number | undefined> {
  try {
    const [row] = await getDb().select({ held: count() })
      .from(documentStagingObjects).where(eq(documentStagingObjects.status, "pending"));
    return row?.held;
  } catch {
    return undefined;
  }
}

/**
 * Whether an outage may still be open in the database (#1810 A-F1, A-R1).
 * Level-triggered reconciliation: a healthy ping ends whatever outage the
 * database holds open, not only one this process saw begin. It starts true,
 * because a fresh process cannot know what an earlier one left open, and is
 * cleared only once the end is written, so a failed write is retried by the
 * next healthy ping. Once cleared, a healthy scanner costs no write per check.
 *
 * Still process-local once cleared: an outage raised by another replica that
 * then stops is not ended by this process, until this process itself sees the
 * scanner down and then answering, or restarts.
 */
let outageSeen = true;

/**
 * The alerts this process has started and not yet settled, and how many have
 * settled. An alert records its outage at some point inside its run, which a
 * healthy ping's end write may or may not have seen. So the ping clears
 * `outageSeen` only if, once its write is done, no alert is still running and
 * none settled while it wrote; otherwise the flag stays set and the next
 * healthy ping reconciles again.
 */
let alertsInFlight = 0;
let outageGeneration = 0;

/**
 * The held-upload path (#2080): alerts only if the health check has seen the
 * scanner fail for the whole grace period, and then as the check would.
 */
export async function alertScannerUnavailableFromUpload(now: Date): Promise<void> {
  if (failingSince === null || now.getTime() - failingSince.getTime() < SCANNER_ALERT_AFTER_MS) return;
  await alertScannerUnavailable(failingSince);
}

/** Tells the administrators the scanner is down. Never throws. */
export async function alertScannerUnavailable(occurredAt: Date): Promise<void> {
  outageSeen = true;
  alertsInFlight += 1;
  try {
    await raiseAdminAlert({
      kind: "scanner_unavailable",
      faultKey: SCANNER_UNAVAILABLE_FAULT_KEY,
      occurredAt,
      heldDocuments: await heldDocumentCount(),
    });
  } catch { /* raiseAdminAlert does not throw; nothing here may reach the caller */ } finally {
    alertsInFlight -= 1;
    outageGeneration += 1;
  }
}

/**
 * Pings the scanner once. A ping that answers false or throws is a failure,
 * and, once the failures have lasted five minutes, raises the alert. Answers whether the scanner answered.
 */
export async function runScannerHealthCheck(
  deps: { ping: () => Promise<boolean> },
  options: { now: Date },
): Promise<boolean> {
  let reachable = false;
  try {
    reachable = await deps.ping();
  } catch {
    reachable = false;
  }
  if (reachable) {
    failingSince = null;
    const gen = outageGeneration;
    if (outageSeen && await endAdminAlertFault("scanner_unavailable", SCANNER_UNAVAILABLE_FAULT_KEY, options.now, true)
      && alertsInFlight === 0 && outageGeneration === gen) {
      outageSeen = false;
    }
    return true;
  }
  log.warn({
    event: "document.scan",
    state: "degraded",
    reason: "scanner_unavailable",
    action: "check_scanner",
    impact: "document_upload_blocked",
  });
  failingSince ??= options.now;
  if (options.now.getTime() - failingSince.getTime() >= SCANNER_ALERT_AFTER_MS) {
    await alertScannerUnavailable(failingSince);
  }
  return false;
}
