import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { AppError } from "@/lib/app-error";
import { wrapKeyWithAad } from "@/server/documents/crypto";
import { KDF_TEST_TIMEOUT_MS } from "../../scripts/process-budget.mjs";

/*
 * #1774 (ADR-0047): the export job's states as the card and the worker see
 * them, with the database faked. What is proved:
 *  - a claimed job whose key no longer opens ends `failed`, its key dropped;
 *  - a member who lost the household meanwhile gets no file: `archive_forbidden`, at once;
 *  - a refusal that needs something to change first (a locked metadata key) fails at once;
 *  - any other error is retried with a doubling back-off, and the third claim fails it,
 *    in the last error's words when it had some;
 *  - "Try again" is a compare-and-swap on `failed`: back to `pending`, or a 409/404 in words;
 *  - the card's read: `canRetry` only for a failed job that still holds its key, and the
 *    newest archive's download address;
 *  - a second export while one is live is refused as "already being written".
 * The key unwrap and its AAD are the real ones; only the instance KEK is fixed here.
 */

/* enqueue derives the archive key with scrypt; see KDF_TEST_TIMEOUT_MS for the cost. */
vi.setConfig({ testTimeout: KDF_TEST_TIMEOUT_MS });

const KEK = randomBytes(32);
const KEY_ID = "kek-1";

const mocks = vi.hoisted(() => ({
  selectQueues: new Map<string, unknown[][]>(),
  updates: [] as Array<{ table: string; values: Record<string, unknown> }>,
  /** What each `update ... returning` hands back, in order; default one row (the lease held). */
  updateReturns: [] as unknown[][],
  updateError: null as unknown,
  transactionError: null as unknown,
  executeError: null as unknown,
  inserts: [] as Array<{ table: string; values: unknown }>,
  access: vi.fn(),
  kekAvailable: true,
  logError: vi.fn(),
  logWarn: vi.fn(),
}));

const dialect = new PgDialect();

vi.mock("@/db", async () => {
  const { getTableName } = await import("drizzle-orm");
  function selectBuilder() {
    let table = "";
    const chain: Record<string, unknown> = {
      from(source: unknown) { table = getTableName(source as never); return chain; },
      innerJoin: () => chain,
      where: () => chain,
      orderBy: () => chain,
      limit: () => chain,
      then: (resolve: (rows: unknown[]) => unknown, reject?: (reason: unknown) => unknown) =>
        Promise.resolve(mocks.selectQueues.get(table)?.shift() ?? []).then(resolve, reject),
    };
    return chain;
  }
  function updateBuilder(table: string) {
    let values: Record<string, unknown> = {};
    const chain: Record<string, unknown> = {
      set(next: Record<string, unknown>) { values = next; return chain; },
      where: () => chain,
      returning: async () => {
        mocks.updates.push({ table, values });
        if (mocks.updateError) throw mocks.updateError;
        return mocks.updateReturns.shift() ?? [{ id: "row" }];
      },
    };
    return chain;
  }
  const fakeDb: Record<string, unknown> = {
    select: () => selectBuilder(),
    update: (source: unknown) => updateBuilder(getTableName(source as never)),
    insert: (source: unknown) => ({ values: async (values: unknown) => { mocks.inserts.push({ table: getTableName(source as never), values }); } }),
    execute: async () => {
      if (mocks.executeError) throw mocks.executeError;
      return [{ createdAt: "2026-12-07T09:00:00.000Z" }];
    },
    transaction: async (fn: (tx: unknown) => unknown) => {
      if (mocks.transactionError) throw mocks.transactionError;
      return fn(fakeDb);
    },
  };
  return { getDb: () => fakeDb };
});

vi.mock("@/server/documents/config", async (importActual) => ({
  ...(await importActual<typeof import("@/server/documents/config")>()),
  getDocumentConfig: () => ({ storageRoot: "/test-document-storage", quarantineRoot: "/test-document-quarantine", keyId: KEY_ID, keyEncryptionKey: KEK, nextKeyId: null, nextKeyEncryptionKey: null }),
}));

vi.mock("@/server/workspace-access", async (importActual) => ({
  ...(await importActual<typeof import("@/server/workspace-access")>()),
  requireHouseholdAccess: mocks.access,
  acquireActiveHouseholdLock: vi.fn(async () => undefined),
}));

vi.mock("@/server/archive-retention", async (importActual) => ({
  ...(await importActual<typeof import("@/server/archive-retention")>()),
  readEffectiveArchiveRetention: async () => ({ retentionMs: 86_400_000, keepPerHousehold: 2, maxTotalBytes: 1_073_741_824 }),
}));

vi.mock("@/server/metadata/keys", async (importActual) => ({
  ...(await importActual<typeof import("@/server/metadata/keys")>()),
  metadataCryptoAvailable: () => mocks.kekAvailable,
  loadMetadataKey: vi.fn(async () => undefined),
}));

vi.mock("@/lib/logger", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/logger")>()),
  log: { info: vi.fn(), warn: mocks.logWarn, error: mocks.logError, debug: vi.fn() },
}));

const repository = await import("@/server/portable-archive-repository");

const USER = "39a5fac9-38cb-4178-b68a-a8d8db97ed3b";
const HOUSEHOLD = "66a1f3d8-b79d-47a5-92fe-a4824270aa9a";
const JOB = "0b5e1c2d-3f4a-4b6c-8d7e-9f0a1b2c3d4e";

function claimed(overrides: Partial<import("@/server/portable-archive-repository").ClaimedPortableArchiveExport> = {}) {
  const id = overrides.id ?? JOB;
  return {
    id, householdId: HOUSEHOLD, requestedByUserId: USER, includeDocuments: false, attempts: 1,
    leaseToken: "lease-1", salt: randomBytes(16),
    keyWrapped: wrapKeyWithAad(randomBytes(32), KEK, Buffer.from(`portable-archive-export:${id}`, "utf8")),
    keyId: KEY_ID,
    ...overrides,
  };
}

function queue(table: string, rows: unknown[]) {
  const list = mocks.selectQueues.get(table) ?? [];
  list.push(rows);
  mocks.selectQueues.set(table, list);
}

/** The household's snapshot: a household with nothing in it. */
function seedEmptyHousehold() {
  queue("households", [{ id: HOUSEHOLD, name: "Home", timezone: "Europe/London", defaultCurrency: "GBP" }]);
  for (const table of ["sections", "items", "due_events", "reminder_rules", "documents"]) queue(table, []);
}

function jobRow(overrides: Record<string, unknown> = {}) {
  return {
    id: JOB, householdId: HOUSEHOLD, requestedByUserId: USER, includeDocuments: false, status: "failed",
    bytesDone: 10, bytesTotal: 100, createdAt: new Date("2026-12-07T09:00:00.000Z"),
    failureCode: "archive_store_full", failureMessage: "No room", keyWrapped: { wrappedDek: "x" }, ...overrides,
  };
}

const exportUpdates = () => mocks.updates.filter((update) => update.table === "portable_archive_exports").map((update) => update.values);

beforeEach(() => {
  mocks.selectQueues.clear();
  mocks.updates.length = 0;
  mocks.updateReturns.length = 0;
  mocks.inserts.length = 0;
  mocks.updateError = null;
  mocks.transactionError = null;
  mocks.executeError = null;
  mocks.kekAvailable = true;
  mocks.access.mockReset().mockResolvedValue(undefined);
  mocks.logError.mockReset();
  mocks.logWarn.mockReset();
});

describe("runPortableArchiveExportJob: how a claimed export ends (#1774)", () => {
  it("fails the job and drops its key when the key no longer opens (the instance key changed)", async () => {
    const job = claimed({ keyId: "a-retired-kek" });

    await expect(repository.runPortableArchiveExportJob(job)).resolves.toEqual({ status: "failed" });

    expect(exportUpdates()).toEqual([expect.objectContaining({
      status: "failed", failureCode: "key_unavailable", failureMessage: "Orbit's keys changed while this export waited; write it again",
      salt: null, keyWrapped: null, keyId: null, leaseToken: null,
    })]);
    expect(mocks.access).not.toHaveBeenCalled();
  });

  it("fails the job when the key is bound to another job (the wrap's AAD)", async () => {
    const job = claimed({ keyWrapped: claimed({ id: "1c6f2d3e-4a5b-4c7d-9e8f-0a1b2c3d4e5f" }).keyWrapped });
    await expect(repository.runPortableArchiveExportJob(job)).resolves.toEqual({ status: "failed" });
    expect(exportUpdates()[0]).toMatchObject({ failureCode: "key_unavailable", keyWrapped: null });
  });

  it("gives no file to a member who lost the household meanwhile, and fails at once", async () => {
    mocks.access.mockRejectedValue(new AppError("owner_required", "Only a household owner can make this change", 403));

    await expect(repository.runPortableArchiveExportJob(claimed({ attempts: 1 }))).resolves.toEqual({ status: "failed" });

    expect(exportUpdates()).toEqual([expect.objectContaining({
      status: "failed", failureCode: "archive_forbidden", failureMessage: "The member who started this export can no longer export this household",
    })]);
    // Kept for the hour: the member may be given the role back and try again.
    expect(exportUpdates()[0]).not.toHaveProperty("keyWrapped");
  });

  it("fails at once, without a retry, when the household's metadata key is locked", async () => {
    seedEmptyHousehold();
    mocks.kekAvailable = false;

    await expect(repository.runPortableArchiveExportJob(claimed({ attempts: 1 }))).resolves.toEqual({ status: "failed" });

    expect(exportUpdates()).toEqual([expect.objectContaining({ status: "failed", failureCode: "archive_metadata_locked" })]);
  });

  it("puts an unexpected failure back to retry with a back-off that doubles per attempt", async () => {
    for (const [attempts, seconds] of [[1, "60 seconds"], [2, "120 seconds"]] as const) {
      mocks.updates.length = 0;
      mocks.transactionError = new Error("connection reset");
      await expect(repository.runPortableArchiveExportJob(claimed({ attempts }))).resolves.toEqual({ status: "retry" });
      const [values] = exportUpdates();
      expect(values).toMatchObject({ status: "retry", lastError: "archive_export_failed", bytesDone: 0, leaseToken: null });
      expect(dialect.sqlToQuery(values.nextAttemptAt as never).params).toContain(seconds);
    }
    expect(mocks.logError).toHaveBeenCalledWith(expect.objectContaining({ reason: "unexpected_failure", impact: "worker_degraded" }));
  });

  it("retries an AppError outside the final set (a vanished household) until the third claim, then fails in its words", async () => {
    queue("households", []);
    for (const table of ["sections", "items", "due_events", "reminder_rules", "documents"]) queue(table, []);
    await expect(repository.runPortableArchiveExportJob(claimed({ attempts: 2 }))).resolves.toEqual({ status: "retry" });

    mocks.updates.length = 0;
    queue("households", []);
    for (const table of ["sections", "items", "due_events", "reminder_rules", "documents"]) queue(table, []);
    await expect(repository.runPortableArchiveExportJob(claimed({ attempts: 3 }))).resolves.toEqual({ status: "failed" });
    expect(exportUpdates()).toEqual([expect.objectContaining({
      status: "failed", failureCode: "household_not_found", failureMessage: "That household is not available",
    })]);
  });

  it("fails a third-claim error that had no words in Orbit's own", async () => {
    mocks.transactionError = new Error("connection reset");
    await expect(repository.runPortableArchiveExportJob(claimed({ attempts: 3 }))).resolves.toEqual({ status: "failed" });
    expect(exportUpdates()).toEqual([expect.objectContaining({
      status: "failed", failureCode: "archive_export_failed", failureMessage: "Orbit couldn't write this archive; try again",
    })]);
  });

  it("rethrows a crash without writing to the job row, as a dying process would", async () => {
    mocks.transactionError = new repository.PortableArchiveExportCrash();
    await expect(repository.runPortableArchiveExportJob(claimed())).rejects.toBeInstanceOf(repository.PortableArchiveExportCrash);
    expect(exportUpdates()).toEqual([]);
  });
});

describe("retryPortableArchiveExport: \"Try again\" on the card (#1774)", () => {
  it("puts a failed job that still holds its key back to pending, attempts reset", async () => {
    mocks.updateReturns.push([jobRow({ status: "pending", bytesDone: 0, bytesTotal: null, failureCode: null, failureMessage: null })]);

    const state = await repository.retryPortableArchiveExport(USER, HOUSEHOLD, JOB, "failed");

    expect(state).toEqual({
      id: JOB, status: "pending", bytesDone: 0, bytesTotal: null, createdAt: "2026-12-07T09:00:00.000Z",
      failureCode: null, failureMessage: null, canRetry: false,
    });
    expect(exportUpdates()[0]).toMatchObject({ status: "pending", attempts: 0, failureCode: null, leaseToken: null });
    expect(mocks.access).toHaveBeenCalledWith(USER, HOUSEHOLD, true);
  });

  it("says the export can no longer be tried again once its key has gone", async () => {
    mocks.updateReturns.push([]);
    queue("portable_archive_exports", [{ status: "failed" }]);
    await expect(repository.retryPortableArchiveExport(USER, HOUSEHOLD, JOB, "failed"))
      .rejects.toMatchObject({ code: "archive_export_key_gone", status: 409, message: "This export can no longer be tried again; write it again" });
  });

  it("says the export has moved on when the card's view is stale", async () => {
    mocks.updateReturns.push([]);
    queue("portable_archive_exports", [{ status: "processing" }]);
    await expect(repository.retryPortableArchiveExport(USER, HOUSEHOLD, JOB, "failed"))
      .rejects.toMatchObject({ code: "archive_export_conflict", status: 409 });
  });

  it("does not touch a job the card did not see as failed", async () => {
    queue("portable_archive_exports", [{ status: "failed" }]);
    await expect(repository.retryPortableArchiveExport(USER, HOUSEHOLD, JOB, "processing"))
      .rejects.toMatchObject({ code: "archive_export_conflict", status: 409 });
    expect(exportUpdates()).toEqual([]);
  });

  it("answers 404 for a job id that is not a UUID or not this household's", async () => {
    await expect(repository.retryPortableArchiveExport(USER, HOUSEHOLD, "not-a-uuid", "failed"))
      .rejects.toMatchObject({ code: "archive_export_not_found", status: 404 });
    mocks.updateReturns.push([]);
    await expect(repository.retryPortableArchiveExport(USER, HOUSEHOLD, JOB, "failed"))
      .rejects.toMatchObject({ code: "archive_export_not_found", status: 404 });
  });

  it("refuses as already being written when another export went live meanwhile", async () => {
    mocks.updateError = Object.assign(new Error("update failed"), { cause: { code: "23505", constraint_name: "portable_archive_exports_one_live" } });
    await expect(repository.retryPortableArchiveExport(USER, HOUSEHOLD, JOB, "failed"))
      .rejects.toMatchObject({ code: "archive_export_in_progress", status: 409 });
  });

  it("passes any other database failure through", async () => {
    mocks.updateError = Object.assign(new Error("update failed"), { code: "23505", constraint_name: "some_other_index" });
    await expect(repository.retryPortableArchiveExport(USER, HOUSEHOLD, JOB, "failed")).rejects.toThrow("update failed");
  });

  it("is refused for a member who may not export", async () => {
    mocks.access.mockRejectedValue(new AppError("owner_required", "Only a household owner can make this change", 403));
    await expect(repository.retryPortableArchiveExport(USER, HOUSEHOLD, JOB, "failed")).rejects.toMatchObject({ code: "owner_required" });
    expect(exportUpdates()).toEqual([]);
  });
});

describe("readPortableArchiveExportState: the archive card (#1774)", () => {
  it("offers Try again only for a failed job that still holds its key, with the newest archive's download address", async () => {
    queue("portable_archive_exports", [jobRow()]);
    queue("portable_archives", [{ id: "archive-1", expiresAt: new Date("2026-12-08T09:00:00.000Z"), includesDocuments: true }]);

    const state = await repository.readPortableArchiveExportState(USER, HOUSEHOLD);

    expect(state.export).toMatchObject({ status: "failed", canRetry: true, failureCode: "archive_store_full", bytesDone: 10, bytesTotal: 100 });
    expect(state.latest).toEqual({
      id: "archive-1", expiresAt: "2026-12-08T09:00:00.000Z", includesDocuments: true,
      downloadUrl: "/api/portable-archives/archive-1/download", keepPerHousehold: 2,
    });
  });

  it("offers no retry once the key is gone, and shows nothing when there is no job or archive", async () => {
    queue("portable_archive_exports", [jobRow({ keyWrapped: null })]);
    expect((await repository.readPortableArchiveExportState(USER, HOUSEHOLD)).export?.canRetry).toBe(false);

    await expect(repository.readPortableArchiveExportState(USER, HOUSEHOLD)).resolves.toEqual({ export: null, latest: null });
  });

  it("is refused for a member who may not export", async () => {
    mocks.access.mockRejectedValue(new AppError("owner_required", "Only a household owner can make this change", 403));
    await expect(repository.readPortableArchiveExportState(USER, HOUSEHOLD)).rejects.toMatchObject({ code: "owner_required" });
  });
});

describe("enqueuePortableArchiveExport: starting an export (#1774)", () => {
  const input = { userId: USER, householdId: HOUSEHOLD, passphrase: "correct-horse-battery-staple", includeDocuments: true };

  it("records a pending job and an audit line saying who asked, and returns at once", async () => {
    const state = await repository.enqueuePortableArchiveExport(input);
    expect(state).toMatchObject({ status: "pending", bytesDone: 0, bytesTotal: null, canRetry: false, createdAt: "2026-12-07T09:00:00.000Z" });
    expect(mocks.inserts).toEqual([{ table: "audit_log", values: expect.objectContaining({
      actorUserId: USER, entityId: state.id, action: "portable_archive_export_started", changes: { includesDocuments: true },
    }) }]);
  });

  it("refuses a second export while one is live as already being written", async () => {
    mocks.executeError = Object.assign(new Error("insert failed"), { code: "23505", constraint_name: "portable_archive_exports_one_live" });
    await expect(repository.enqueuePortableArchiveExport(input)).rejects.toMatchObject({ code: "archive_export_in_progress", status: 409 });
  });
});
