/** Shared helpers for tests that hold PostgreSQL locks and race requests against them. */
import { sql } from "drizzle-orm";
import { getDb } from "@/db";
import { until } from "../../../scripts/test-wait.mjs";

export function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((nextResolve) => { resolve = nextResolve; });
  return { promise, resolve };
}

/** Resolves once at least `minimum` sessions are queued behind an advisory lock; the test's own limit ends a wait that never comes. */
export async function waitForAdvisoryLockWaiters(minimum = 1): Promise<void> {
  await until(`${minimum} advisory-lock waiter(s)`, async () => {
    const rows = await getDb().execute(sql<{ waiting: number }>`
      select count(*)::int as waiting
      from pg_locks
      where locktype = 'advisory' and granted = false
    `);
    return Number(rows[0]?.waiting) >= minimum;
  });
}
