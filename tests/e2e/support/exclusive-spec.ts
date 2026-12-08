import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "@playwright/test";
import { holderOf, release, renew, tryAcquire } from "./exclusive-lock";
import { stackKey, stillInsideSpecFile } from "./reset-gate";
import { until } from "./until";

const HEARTBEAT_EVERY = 600;
const STALE_MS = 600_000;
/** Longer than STALE_MS: a lock nobody renews is taken over at STALE_MS, and a
 *  waiter still stuck after that is a real fault, which the hook's timeout
 *  below ends (#2039: no limit of the poll's own). */
const GIVE_UP_MS = 900_000;

/**
 * #1316: the spec files that call this with the same name run one at a time
 * across Playwright workers, whichever project they belong to. A lock file in
 * the system temp directory is held from the file's `beforeAll` to its
 * `afterAll`; a crashed worker's lock is taken over by exclusive-lock.ts's
 * stale rule.
 *
 * Call it immediately after `resetDatabaseBetweenSpecFiles()`: Playwright runs
 * `beforeAll` hooks in declaration order, and the reset gate's must already be
 * registered. With one worker there is nothing to take turns with.
 */
export function exclusiveSpecFile(name: string): void {
  const lockPath = join(tmpdir(), `orbit-e2e-exclusive-${stackKey()}-${name}`);
  let held = false;

  test.beforeAll(async () => {
    if (test.info().config.workers <= 1) return;
    /* Past STALE_MS, so the hook's own timeout ends a waiter stuck on a lock
       nobody renews (the reset gate's is 660 s). */
    test.setTimeout(GIVE_UP_MS + 60_000);

    /* A sign of life at the reset gate every HEARTBEAT_EVERY attempts (the
       poll is 50 ms; counted, not timed): it treats a worker silent for its
       running expiry as dead. */
    let attempts = 0;
    await until(() => `the ${name} lock held by pid ${holderOf(lockPath) ?? "unknown"}`, () => {
      attempts += 1;
      if (attempts % HEARTBEAT_EVERY === 0) stillInsideSpecFile();
      return tryAcquire(lockPath, { pid: process.pid, staleMs: STALE_MS });
    });
    held = true;
  });

  /* A live holder renews before every test, so a long file never ages out. */
  test.beforeEach(() => {
    if (!held || test.info().config.workers <= 1) return;
    renew(lockPath, { pid: process.pid });
  });

  test.afterAll(() => {
    if (test.info().config.workers <= 1) return;
    held = false;
    release(lockPath);
  });
}
