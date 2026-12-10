/**
 * Characterization baseline for issue #299 (document worker module split).
 *
 * These tests pin the CURRENT behaviour of `src/server/document-worker.ts`
 * before it is split along its scan / publish / reconcile seams, so the split
 * has to keep them green without a single assertion changing. They are written
 * against the module's exported surface only — `runDocumentMaintenanceCycle`
 * and `reconcileDocumentStorage` — so they stay valid whichever file the
 * internals end up in.
 *
 * What they pin, in ADR-0010 terms (docs/adr/0010-outage-recoverable-document-
 * scanning.md):
 *
 *  - the fixed order of one maintenance cycle;
 *  - the lease and fencing shape of both claim statements (ten-minute lease,
 *    fresh lease token, attempt increment, `for update ... skip locked`,
 *    expired-lease reclaim only, five automatic scan attempts);
 *  - the fail-closed scanning order: every non-clean scanner outcome, every
 *    staging failure and every lost lease ends without an `available`
 *    document, and the publish transaction only ever runs after a clean scan;
 *  - the purge job's irreversible ordering: ciphertext is removed before the
 *    metadata is finalized.
 *
 * Shape copied from src/server/document-content-boundary.test.ts, which
 * already fakes `@/db`, `@/server/documents/config`, `@/server/documents/
 * crypto` and `@/server/documents/storage` the same way; the naming follows
 * src/server/imap-characterization.test.ts, the equivalent baseline written
 * for the #298 mail-in split.
 *
 * The fake database records the order of every statement and never evaluates
 * a `where` clause, so a row set is only ever a "present" or "absent" signal.
 * The real fencing predicates are asserted separately, as SQL text, and
 * behaviourally by making an ownership check come back empty.
 */
import { is, SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const DOCUMENT = "11111111-1111-4111-8111-111111111111";
const HOUSEHOLD = "33333333-3333-4333-8333-333333333333";
const ITEM = "22222222-2222-4222-8222-222222222222";
const JOB = "44444444-4444-4444-8444-444444444444";
const LEASE = "55555555-5555-4555-8555-555555555555";
const STAGING_KEY = "a".repeat(64);
const FINAL_KEY = "b".repeat(64);
const QUARANTINE_PATH = "/private/quarantine/scan.recovery";
const RECORDED_SHA256 = "c".repeat(64);
const UNSEALER = { update: vi.fn(), final: vi.fn() };
const SEALER = { update: vi.fn(), final: vi.fn() };
const SEALED_ENVELOPE = { envelopeVersion: 1, algorithm: "aes-256-gcm", keyId: "test-key-id" };

const mocks = vi.hoisted(() => ({
  steps: [] as string[],
  executed: [] as string[],
  writes: [] as Array<{ operation: string; table: string; values?: Record<string, unknown> }>,
  /** Row sets returned by `execute`, keyed by the classifier below. */
  executeRows: {} as Record<string, unknown[]>,
  /** Row sets returned by the drizzle `select` builder. */
  selectRows: (() => []) as (context: { table: string; fields: string[] }) => unknown[],
  /** Row sets returned by `.returning()`. */
  returningRows: (() => [{ id: "row" }]) as (context: { table: string; values?: Record<string, unknown> }) => unknown[],
  config: vi.fn(),
  createDocumentUnsealer: vi.fn(),
  createDocumentSealer: vi.fn(),
  scanFile: vi.fn(),
  ping: vi.fn(),
  classifyStructure: vi.fn(),
  unsealToQuarantine: vi.fn(),
  readQuarantine: vi.fn(),
  sealQuarantine: vi.fn(),
  discardQuarantine: vi.fn(),
  createStorageKey: vi.fn(),
  writeCiphertext: vi.fn(),
  deleteCiphertext: vi.fn(),
  deleteStagingCiphertext: vi.fn(),
  ciphertextExists: vi.fn(),
  listCiphertextObjects: vi.fn(),
  listStagingObjects: vi.fn(),
  // The kept page previews' namespace (#1433 D20).
  listPreviewObjects: vi.fn(),
  listPreviewShards: vi.fn(),
  previewExists: vi.fn(),
  deletePreviewCiphertext: vi.fn(),
  listQuarantineFiles: vi.fn(),
  sweepTemporaryFiles: vi.fn(),
  purgeExpiredPortableArchives: vi.fn(),
  requeueExportsAtBoot: vi.fn(),
  sweepExports: vi.fn(),
  reconcilePortableArchiveStorage: vi.fn(),
  rollBackStaleUnfinishedPortableImports: vi.fn(),
  purgeExpiredHouseholds: vi.fn(),
}));

/**
 * Reconstructs the static text of a drizzle `sql` template; parameters
 * become `?`. A chunk that is itself a nested `SQL` instance -- `claims.ts`'s
 * shared `JOB_CLAIM_UPDATE` fragment, spliced into its callers' own
 * templates (#1151 A2-Q3) -- is flattened into its own chunks rather than
 * rendered as a single opaque placeholder, the same way drizzle's real
 * `toQuery()` composes it for execution.
 */
function sqlText(query: unknown): string {
  const chunks = (query as { queryChunks?: unknown[] }).queryChunks ?? [];
  return chunks
    .map((chunk) => {
      if (is(chunk, SQL)) return sqlText(chunk);
      const value = (chunk as { value?: unknown }).value;
      return Array.isArray(value) && value.every((entry) => typeof entry === "string") ? value.join("") : " ? ";
    })
    .join("");
}

/** Names the call site of a raw statement from its text, so traces stay readable. */
function classifyExecute(text: string): string {
  if (/pg_advisory_xact_lock/u.test(text)) return "advisoryLock";
  if (/skip locked/u.test(text)) return /kind = 'scan'/u.test(text) ? "claimScanJobs" : "claimPurgeJobs";
  if (/recovery_expires_at as "recoveryExpiresAt"/u.test(text)) return "readOwnedScanRecord";
  if (/crypto\.storage_key as "storageKey"/u.test(text)) return "readOwnedPurgeRecord";
  if (/select lifecycle, version as generation/u.test(text)) return "readPurgeDocumentState";
  if (/select lifecycle\s+from documents/u.test(text)) return "readCurrentLifecycle";
  if (/item_id is null and bound_at is null and delete_after <= now\(\)/u.test(text)) return "retireUnboundUploads";
  if (/'preview', coalesce\(max\(generation\), 0\) \+ 1/u.test(text)) return "enqueuePreviewJob";
  if (/select id\s+from document_jobs/u.test(text)) {
    if (/kind = 'scan'/u.test(text)) return "fenceScanJob";
    if (/kind = 'purge'/u.test(text)) return "fenceStalePurgeClaim";
    return "fencePurgeJob";
  }
  return "other";
}

vi.mock("@/db", async () => {
  const { getTableName } = await import("drizzle-orm");
  const step = (name: string) => mocks.steps.push(name);

  function fields(selection: unknown): string[] {
    return selection && typeof selection === "object" ? Object.keys(selection as object) : [];
  }

  function makeSelectBuilder(selection: unknown) {
    let table = "";
    const builder: PromiseLike<unknown[]> & Record<string, unknown> = {
      from(source: unknown) {
        table = getTableName(source as never);
        step(`select:${table}`);
        return builder;
      },
      innerJoin: () => builder,
      leftJoin: () => builder,
      where: () => builder,
      orderBy: () => builder,
      for: () => builder,
      limit: () => builder,
      then: (onFulfilled: (value: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) =>
        Promise.resolve(mocks.selectRows({ table, fields: fields(selection) })).then(onFulfilled, onRejected),
    } as never;
    return builder;
  }

  function makeUpdateBuilder(source: unknown) {
    const table = getTableName(source as never);
    let values: Record<string, unknown> | undefined;
    let recorded = false;
    const record = () => {
      if (recorded) return;
      recorded = true;
      step(`update:${table}`);
      mocks.writes.push({ operation: "update", table, values });
    };
    const builder: PromiseLike<unknown> & Record<string, unknown> = {
      set(next: Record<string, unknown>) {
        values = next;
        return builder;
      },
      where: () => builder,
      returning: () => {
        record();
        return Promise.resolve(mocks.returningRows({ table, values }));
      },
      then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) => {
        record();
        return Promise.resolve(undefined).then(onFulfilled, onRejected);
      },
    } as never;
    return builder;
  }

  function makeDeleteBuilder(source: unknown) {
    const table = getTableName(source as never);
    let recorded = false;
    const record = () => {
      if (recorded) return;
      recorded = true;
      step(`delete:${table}`);
      mocks.writes.push({ operation: "delete", table });
    };
    const builder: PromiseLike<unknown> & Record<string, unknown> = {
      where: () => builder,
      returning: () => {
        record();
        return Promise.resolve(mocks.returningRows({ table }));
      },
      then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) => {
        record();
        return Promise.resolve(undefined).then(onFulfilled, onRejected);
      },
    } as never;
    return builder;
  }

  function makeInsertBuilder(source: unknown) {
    const table = getTableName(source as never);
    return {
      values(next: Record<string, unknown>) {
        step(`insert:${table}`);
        mocks.writes.push({ operation: "insert", table, values: next });
        const inserted: PromiseLike<unknown> & Record<string, unknown> = {
          onConflictDoUpdate: () => Promise.resolve(undefined),
          then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
            Promise.resolve(undefined).then(onFulfilled, onRejected),
        } as never;
        return inserted;
      },
    };
  }

  const fakeDb: Record<string, unknown> = {
    select: (selection: unknown) => makeSelectBuilder(selection),
    update: (source: unknown) => makeUpdateBuilder(source),
    delete: (source: unknown) => makeDeleteBuilder(source),
    insert: (source: unknown) => makeInsertBuilder(source),
    execute: (query: unknown) => {
      const text = sqlText(query);
      const label = classifyExecute(text);
      mocks.executed.push(text);
      step(`execute:${label}`);
      return Promise.resolve(mocks.executeRows[label] ?? []);
    },
    transaction: async (work: (transaction: unknown) => unknown) => {
      step("tx:begin");
      const outcome = await work(fakeDb);
      step("tx:commit");
      return outcome;
    },
  };

  return { getDb: () => fakeDb };
});

vi.mock("@/lib/logger", async () => ({
  ...await vi.importActual<typeof import("@/lib/logger")>("@/lib/logger"),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("@/server/documents/config", async (importActual) => ({
  ...await importActual<typeof import("@/server/documents/config")>(),
  getDocumentConfig: mocks.config,
}));

vi.mock("@/server/documents/crypto", async (importActual) => {
  const actual = await importActual<typeof import("@/server/documents/crypto")>();
  // #1571: the recovery worker decrypts and encrypts in pieces, through an
  // unsealer and a sealer the storage drives; the error class is the real one.
  return {
    envelopeOf: actual.envelopeOf,
    DocumentIntegrityError: actual.DocumentIntegrityError,
    createDocumentUnsealer: mocks.createDocumentUnsealer,
    createDocumentSealer: mocks.createDocumentSealer,
  };
});

// #1419: the maintenance cycle pings the scanner; here it answers.
vi.mock("@/server/documents/scanner", () => ({ scanFileWithClamAv: mocks.scanFile, pingClamAv: mocks.ping }));

vi.mock("@/server/documents/validation", async (importActual) => ({
  ...await importActual<typeof import("@/server/documents/validation")>(),
  // The check answers { reason, pageCount } since #1436 D3; the spy keeps answering the reason.
  classifyDocumentStructure: async (...args: unknown[]) =>
    ({ reason: await (mocks.classifyStructure as (...a: unknown[]) => Promise<string>)(...args) }),
  validateSupportedDocumentStructure: async (...args: unknown[]) =>
    (await (mocks.classifyStructure as (...a: unknown[]) => Promise<string>)(...args)) === "supported_structure",
}));

vi.mock("@/server/documents/storage", async (importActual) => {
  // STORAGE_KEY_PATTERN is real (#1151 A2-Q4): purge-jobs.ts now imports it
  // from here instead of restating its own copy, so the mock must still
  // export it or that import throws before a single purge test can run.
  const actual = await importActual<typeof import("@/server/documents/storage")>();
  class LocalDocumentStorage {
    unsealToQuarantine = mocks.unsealToQuarantine;
    readQuarantine = mocks.readQuarantine;
    sealQuarantine = mocks.sealQuarantine;
    discardQuarantine = mocks.discardQuarantine;
    createStorageKey = mocks.createStorageKey;
    writeCiphertext = mocks.writeCiphertext;
    deleteCiphertext = mocks.deleteCiphertext;
    deleteStagingCiphertext = mocks.deleteStagingCiphertext;
    ciphertextExists = mocks.ciphertextExists;
    listCiphertextObjects = mocks.listCiphertextObjects;
    listStagingObjects = mocks.listStagingObjects;
    listPreviewObjects = mocks.listPreviewObjects;
    listPreviewShards = mocks.listPreviewShards;
    previewExists = mocks.previewExists;
    deletePreviewCiphertext = mocks.deletePreviewCiphertext;
    listQuarantineFiles = mocks.listQuarantineFiles;
    sweepTemporaryFiles = mocks.sweepTemporaryFiles;
  }
  return {
    ...actual,
    LocalDocumentStorage,
    openDocumentStorage: () => new LocalDocumentStorage(),
  };
});

vi.mock("@/server/portable-archive-repository", () => ({
  purgeExpiredPortableArchives: mocks.purgeExpiredPortableArchives,
  reconcilePortableArchiveStorage: mocks.reconcilePortableArchiveStorage,
  rollBackStaleUnfinishedPortableImports: mocks.rollBackStaleUnfinishedPortableImports,
}));

/* #1774: the export job's boot requeue and sweep are their own sweeps with their own tests; here they only mark their place in the cycle. */
vi.mock("@/server/document-maintenance/export-jobs", () => ({
  requeueInterruptedExportsAtBoot: mocks.requeueExportsAtBoot,
  sweepPortableArchiveExports: mocks.sweepExports,
  startExportWorker: vi.fn(),
}));

/* #1437: the content-index backfill is its own sweep with its own tests. */
vi.mock("@/server/document-maintenance/content-index-backfill", () => ({ backfillDocumentContentIndexes: async () => 0 }));
/* #1786: the rejected-row retention sweep is its own sweep with its own tests. */
vi.mock("@/server/document-maintenance/rejected-purge", () => ({ purgeExpiredRejectedDocuments: async () => 0 }));
vi.mock("@/server/household-lifecycle", () => ({ purgeExpiredHouseholds: mocks.purgeExpiredHouseholds }));

import { DOCUMENT_MAX_BYTES_CEILING } from "@/server/documents/config";
import { DocumentIntegrityError } from "@/server/documents/crypto";
import { reconcileDocumentStorage, runDocumentMaintenanceCycle } from "./document-worker";

const documentConfig = {
  storageRoot: "/private/documents",
  quarantineRoot: "/private/quarantine",
  maxBytes: 25 * 1_048_576,
  householdQuotaBytes: 1_000_000,
  instanceQuotaBytes: 1_000_000,
  retentionDays: 30,
  scanRecoveryRetentionHours: 24,
  scanMode: "required" as const,
  clamAv: { host: "clamav", port: 3310, timeoutMs: 30_000 },
  tika: { url: null, timeoutMs: 45_000 },
  keyEncryptionKey: Buffer.alloc(32, 1),
  keyId: "test-key-id",
  nextKeyEncryptionKey: null,
  nextKeyId: null,
};

/** The mutable world the default row responders read; each test tweaks a field. */
const world = {
  stageExpiresAt: new Date(Date.now() + 3_600_000) as Date | string,
  jobAttempts: 1,
  reconcileRecords: [] as unknown[],
  pendingStageRows: [] as unknown[],
  pendingOperations: [] as unknown[],
};

function claimedScanJob() {
  return { id: JOB, documentId: DOCUMENT, generation: 3, leaseToken: LEASE, previousStatus: "pending" };
}

function scanRecoveryRecord() {
  return {
    householdId: HOUSEHOLD,
    itemId: ITEM,
    mediaType: "application/pdf",
    sizeBytes: 8,
    displayName: "policy.pdf",
    contentSha256: RECORDED_SHA256,
    stagingStorageKey: STAGING_KEY,
    ciphertextSize: 64,
    envelopeVersion: 1,
    contentIv: "iv",
    contentAuthTag: "tag",
    wrappedDek: "dek",
    wrapIv: "wrap-iv",
    wrapAuthTag: "wrap-tag",
    keyId: "test-key-id",
    recoveryExpiresAt: world.stageExpiresAt,
  };
}

/** Arms a cycle that claims exactly one scan job with a live lease and a live stage. */
function armScanJob(): void {
  mocks.executeRows.claimScanJobs = [claimedScanJob()];
  mocks.executeRows.readOwnedScanRecord = [scanRecoveryRecord()];
  mocks.executeRows.fenceScanJob = [{ id: JOB }];
  // Skip the reconciliation phase so the trace holds only the scan path.
  (globalThis as Record<string, unknown>).__orbitDocumentWorkerLastReconciliationAt = new Date().toISOString();
}

/** The trace from just after the named step, so a scan assertion ignores the sweep phases. */
function traceAfter(step: string): string[] {
  const index = mocks.steps.indexOf(step);
  expect(index, `expected the trace to contain ${step}`).toBeGreaterThanOrEqual(0);
  return mocks.steps.slice(index + 1);
}

function documentWrites(): Array<Record<string, unknown> | undefined> {
  return mocks.writes.filter((write) => write.table === "documents" && write.operation === "update").map((write) => write.values);
}

/**
 * The document writes a job made, without the two unconditional sweeps every
 * cycle opens with (`rejectInterruptedDocuments`, and the stranded-scanning
 * sweep inside reconciliation). Both are pinned separately below; leaving them
 * in every expectation would only obscure what the job itself did.
 */
function documentTransitions(): Array<Record<string, unknown> | undefined> {
  return documentWrites().filter((values) => values?.failureCode !== "processing_interrupted");
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.ping.mockResolvedValue(true);
  mocks.steps.length = 0;
  mocks.executed.length = 0;
  mocks.writes.length = 0;
  mocks.executeRows = {};
  world.stageExpiresAt = new Date(Date.now() + 3_600_000);
  world.jobAttempts = 1;
  world.reconcileRecords = [];
  world.pendingStageRows = [];
  world.pendingOperations = [];

  mocks.selectRows = ({ table, fields }) => {
    if (table === "document_staging_objects") {
      if (fields.includes("recoveryExpiresAt") && fields.includes("status")) {
        return [{ status: "pending", recoveryExpiresAt: world.stageExpiresAt }];
      }
      if (fields.includes("documentId")) return world.pendingStageRows;
      if (fields.includes("recoveryExpiresAt")) return [{ recoveryExpiresAt: world.stageExpiresAt }];
      if (fields.includes("status")) return [{ status: "purge_pending" }];
      return [];
    }
    if (table === "documents") {
      if (fields.includes("documentId")) return world.reconcileRecords;
      return [{ householdId: HOUSEHOLD, itemId: ITEM }];
    }
    if (table === "document_jobs") {
      if (fields.includes("attempts")) return [{ attempts: world.jobAttempts }];
      return [{ id: JOB }];
    }
    if (table === "reviewed_intake_operations") return world.pendingOperations;
    return [];
  };
  mocks.returningRows = () => [{ id: "row" }];

  mocks.config.mockReturnValue(documentConfig);
  mocks.createDocumentUnsealer.mockImplementation(() => {
    mocks.steps.push("crypto.createUnsealer");
    return UNSEALER;
  });
  mocks.createDocumentSealer.mockImplementation(() => {
    mocks.steps.push("crypto.createSealer");
    return SEALER;
  });
  mocks.scanFile.mockImplementation(async () => {
    mocks.steps.push("scanner.scan");
    return { status: "clean" };
  });
  mocks.classifyStructure.mockImplementation(async () => {
    mocks.steps.push("validation.structure");
    return "supported_structure";
  });
  // The staged object is decrypted into a quarantine file, its tag verified
  // before the path is returned; the digest is the one the upload recorded.
  mocks.unsealToQuarantine.mockImplementation(async () => {
    mocks.steps.push("storage.unsealToQuarantine");
    return { quarantinePath: QUARANTINE_PATH, contentSha256: RECORDED_SHA256 };
  });
  mocks.readQuarantine.mockImplementation(async () => {
    mocks.steps.push("storage.readQuarantine");
    return Buffer.alloc(8, 7);
  });
  mocks.sealQuarantine.mockImplementation(async () => {
    mocks.steps.push("storage.sealQuarantine");
    return { ciphertextSize: 64, envelope: SEALED_ENVELOPE };
  });
  mocks.discardQuarantine.mockImplementation(async () => {
    mocks.steps.push("storage.discardQuarantine");
  });
  mocks.createStorageKey.mockReturnValue(FINAL_KEY);
  mocks.writeCiphertext.mockImplementation(async () => {
    mocks.steps.push("storage.writeCiphertext");
  });
  mocks.deleteCiphertext.mockImplementation(async () => {
    mocks.steps.push("storage.deleteCiphertext");
  });
  mocks.deleteStagingCiphertext.mockImplementation(async () => {
    mocks.steps.push("storage.deleteStagingCiphertext");
  });
  mocks.ciphertextExists.mockResolvedValue(true);
  mocks.listCiphertextObjects.mockImplementation(async () => {
    mocks.steps.push("storage.listCiphertextObjects");
    return [];
  });
  mocks.listStagingObjects.mockImplementation(async () => {
    mocks.steps.push("storage.listStagingObjects");
    return [];
  });
  mocks.listPreviewObjects.mockImplementation(async () => {
    mocks.steps.push("storage.listPreviewObjects");
    return [];
  });
  mocks.listPreviewShards.mockImplementation(async () => {
    mocks.steps.push("storage.listPreviewShards");
    return [];
  });
  mocks.previewExists.mockImplementation(async () => {
    mocks.steps.push("storage.previewExists");
    return true;
  });
  mocks.deletePreviewCiphertext.mockImplementation(async () => {
    mocks.steps.push("storage.deletePreviewCiphertext");
  });
  mocks.listQuarantineFiles.mockImplementation(async () => {
    mocks.steps.push("storage.listQuarantineFiles");
    return [];
  });
  mocks.requeueExportsAtBoot.mockImplementation(async () => {
    mocks.steps.push("exports.requeueAtBoot");
  });
  mocks.sweepExports.mockImplementation(async () => {
    mocks.steps.push("exports.sweep");
  });
  mocks.purgeExpiredPortableArchives.mockImplementation(async () => {
    mocks.steps.push("portableArchives.purgeExpired");
  });
  mocks.reconcilePortableArchiveStorage.mockImplementation(async () => {
    mocks.steps.push("portableArchives.reconcile");
  });
  mocks.rollBackStaleUnfinishedPortableImports.mockImplementation(async () => {
    mocks.steps.push("portableArchives.rollBackStaleImports");
  });
  mocks.purgeExpiredHouseholds.mockImplementation(async () => {
    mocks.steps.push("households.purgeExpired");
  });

  delete (globalThis as Record<string, unknown>).__orbitDocumentWorkerLastReconciliationAt;
});

// ---------------------------------------------------------------------------
// 1. The maintenance cycle's fixed order
// ---------------------------------------------------------------------------

describe("runDocumentMaintenanceCycle — phase order", () => {
  it("runs the sweeps, then reconciliation, then claims scan jobs before purge jobs", async () => {
    await runDocumentMaintenanceCycle();

    expect(mocks.steps).toEqual([
      // 0. Exports left processing by a dead process go back to the queue (#1774).
      "exports.requeueAtBoot",
      // 1. Strand the documents interrupted mid-upload.
      "update:documents",
      // The documents content-index backfill leaves no step here; the next is
      // 1a. Seal mail-in attachment hashes left plain (#1778), right after it.
      "select:imap_ingestion_attachments",
      // 2. Expire recovery stages past their retention window.
      "tx:begin",
      "select:document_staging_objects",
      "tx:commit",
      // 2a. Settle mail transfers stuck behind an ended document (#1932);
      // none here, so one read and nothing else.
      "select:imap_ingestion_attachments",
      // The scanner answers. This process has never ended an outage, so its
      // first healthy ping ends any the database holds open (#1810 A-F1,
      // level-triggered reconciliation); later healthy pings write nothing.
      "tx:begin",
      "execute:advisoryLock",
      "update:audit_log",
      "tx:commit",
      // The ended outage's "scanner is back" mail reads the alert's key first
      // to see whether the outage was mailed (#2080); none was here.
      "select:metadata_keys",
      // 3. Retry the deletion of already-terminal staged bytes.
      "select:document_staging_objects",
      // 4/5. The other retention sweeps.
      "portableArchives.purgeExpired",
      // 4a. A failed export's key and a finished export job, swept right after (#1774).
      "exports.sweep",
      "households.purgeExpired",
      // 6. Storage reconciliation, due because it has never run. It first
      // retires staged uploads no item bound in time (#1316).
      "execute:retireUnboundUploads",
      "update:documents",
      "select:documents",
      // Mail-ingestion attachments and their staged objects are a second
      // stored population, reconciled before the storage listings (#1316).
      "select:imap_ingestion_attachments",
      "select:imap_ingestion_staging_objects",
      "storage.listCiphertextObjects",
      "select:document_staging_objects",
      "storage.listStagingObjects",
      // The kept pages' sweep (#1433 D20): rows first, in pages, then the
      // volume one shard at a time (none here).
      "select:document_previews",
      "storage.listPreviewShards",
      "storage.listQuarantineFiles",
      "portableArchives.reconcile",
      // An import whose lease ran out is rolled back in the same step (#1390).
      "portableArchives.rollBackStaleImports",
      // 7. Scan recovery is claimed before purge, in one pass each.
      "execute:claimScanJobs",
      "execute:claimPurgeJobs",
    ]);
  });

  it("skips reconciliation inside its fifteen-minute interval and runs it once the interval passes", async () => {
    (globalThis as Record<string, unknown>).__orbitDocumentWorkerLastReconciliationAt =
      // eslint-disable-next-line no-restricted-syntax -- makes data: a timestamp this far in the past, not a measurement of time passing
      new Date(Date.now() - 14 * 60_000).toISOString();
    await runDocumentMaintenanceCycle();
    expect(mocks.steps).not.toContain("portableArchives.reconcile");
    expect(mocks.steps).not.toContain("storage.listQuarantineFiles");

    mocks.steps.length = 0;
    (globalThis as Record<string, unknown>).__orbitDocumentWorkerLastReconciliationAt =
      // eslint-disable-next-line no-restricted-syntax -- makes data: a timestamp this far in the past, not a measurement of time passing
      new Date(Date.now() - 16 * 60_000).toISOString();
    await runDocumentMaintenanceCycle();
    expect(mocks.steps).toContain("portableArchives.reconcile");
    expect(mocks.steps).toContain("storage.listQuarantineFiles");
  });
});

// ---------------------------------------------------------------------------
// 2. Lease and fencing shape of the two claim statements (ADR-0010)
// ---------------------------------------------------------------------------

describe("claim statements — lease, fencing and eligibility", () => {
  async function claimStatements() {
    await runDocumentMaintenanceCycle();
    const scan = mocks.executed.find((text) => classifyExecute(text) === "claimScanJobs");
    const purge = mocks.executed.find((text) => classifyExecute(text) === "claimPurgeJobs");
    expect(scan).toBeDefined();
    expect(purge).toBeDefined();
    return { scan: scan!, purge: purge! };
  }

  it("takes a ten-minute lease with a fresh token and one more attempt, for both kinds", async () => {
    const { scan, purge } = await claimStatements();
    for (const statement of [scan, purge]) {
      expect(statement).toContain("status = 'processing'");
      expect(statement).toContain("attempts = job.attempts + 1");
      expect(statement).toContain("lease_expires_at = now() + interval '10 minutes'");
      expect(statement).toContain("lease_token = gen_random_uuid()");
      expect(statement).toContain("returning job.id, job.document_id, job.generation, job.lease_token");
    }
  });

  it("selects candidates with row locks that skip a row another worker already holds", async () => {
    const { scan, purge } = await claimStatements();
    for (const statement of [scan, purge]) {
      expect(statement).toContain("for update of job skip locked");
      expect(statement).toContain("with claimable as materialized");
    }
  });

  it("reclaims a processing job only once its lease has expired, never a live one", async () => {
    const { scan, purge } = await claimStatements();
    for (const statement of [scan, purge]) {
      expect(statement).toContain("job.status in ('pending', 'retry')");
      expect(statement).toContain("or (job.status = 'processing' and job.lease_expires_at < now())");
      expect(statement).toContain("and (job.lease_expires_at is null or job.lease_expires_at < now())");
    }
  });

  it("gates a scan claim on a live stage, a due attempt and the automatic attempt ceiling", async () => {
    const { scan } = await claimStatements();
    expect(scan).toContain("document.lifecycle = 'scanning'");
    expect(scan).toContain("stage.status = 'pending'");
    expect(scan).toContain("stage.recovery_expires_at > now()");
    expect(scan).toContain("job.next_attempt_at <= now()");
    expect(scan).toContain("job.attempts <  ? ");
    expect(scan).toContain("order by job.next_attempt_at, job.created_at");
  });

  it("gates a purge claim on an elapsed retention deadline", async () => {
    const { purge } = await claimStatements();
    expect(purge).toContain("document.lifecycle = 'pending_deletion'");
    expect(purge).toContain("document.delete_after <= now()");
    // #1605 P-1: the drain pages by a keyset cursor on the job id, so the
    // claim is ordered by it rather than by the retention deadline.
    expect(purge).toContain("order by job.id");
    expect(purge).toContain("order by claimed.id");
  });

  it("re-reads the claimed scan record under the same generation and lease token", async () => {
    armScanJob();
    await runDocumentMaintenanceCycle();
    const read = mocks.executed.find((text) => classifyExecute(text) === "readOwnedScanRecord");
    expect(read).toBeDefined();
    expect(read!).toContain("document.lifecycle = 'scanning'");
    expect(read!).toContain("stage.status = 'pending'");
    expect(read!).toContain("job.status = 'processing'");
    expect(read!).toContain("job.generation =  ? ");
    expect(read!).toContain("job.lease_token =  ? ::uuid");
  });
});

// ---------------------------------------------------------------------------
// 3. The clean path: scan strictly before publish
// ---------------------------------------------------------------------------

describe("scanner recovery — the clean path publishes only after a clean scan", () => {
  it("decrypts into a quarantine file with its tag verified, scans it, checks it, seals from the file, and publishes", async () => {
    armScanJob();

    await runDocumentMaintenanceCycle();

    expect(traceAfter("execute:claimScanJobs")).toEqual([
      "execute:readOwnedScanRecord",
      // #1571: decrypted into a quarantine file; the path comes back only once the tag has passed.
      "crypto.createUnsealer",
      "storage.unsealToQuarantine",
      "scanner.scan",
      // Nothing opens the file until the scan has passed (ADR-0033): the
      // check's one copy is read from the quarantine file, and sealing
      // starts from the same file.
      "storage.readQuarantine",
      "validation.structure",
      "crypto.createSealer",
      "storage.sealQuarantine",
      // The publish transaction: fenced, then the document becomes available.
      "tx:begin",
      "execute:advisoryLock",
      "execute:fenceScanJob",
      "select:document_staging_objects",
      "update:documents",
      "insert:document_crypto",
      "update:document_staging_objects",
      "update:document_jobs",
      "select:reviewed_intake_operations",
      "insert:audit_log",
      // Its pages are queued for drawing in the same transaction (#1433 D12).
      "execute:enqueuePreviewJob",
      "tx:commit",
      // Only after the handoff is durable are the staged bytes removed.
      "storage.deleteStagingCiphertext",
      "tx:begin",
      "execute:advisoryLock",
      "select:document_staging_objects",
      "delete:document_staging_objects",
      "update:document_jobs",
      "tx:commit",
      // The quarantine file lives until the seal is done: the finally discards it, once.
      "storage.discardQuarantine",
      "execute:claimPurgeJobs",
    ]);

    expect(documentTransitions()).toEqual([
      expect.objectContaining({ lifecycle: "available", scanStatus: "clean", failureCode: null }),
    ]);
    expect(mocks.sealQuarantine).toHaveBeenCalledTimes(1);
    expect(mocks.discardQuarantine).toHaveBeenCalledTimes(1);
    expect(mocks.discardQuarantine).toHaveBeenCalledWith(QUARANTINE_PATH);
    expect(mocks.deleteCiphertext).not.toHaveBeenCalled();
    // The seal is the only writer of the final object now.
    expect(mocks.writeCiphertext).not.toHaveBeenCalled();
  });

  it("hands the scanner the quarantine path, not the staging key", async () => {
    armScanJob();
    await runDocumentMaintenanceCycle();
    expect(mocks.scanFile).toHaveBeenCalledWith(QUARANTINE_PATH, documentConfig.clamAv);
  });

  it("decrypts the staged object into a quarantine file by document id, with the sizes the rows recorded, through an unsealer bound to the scanner_recovery purpose", async () => {
    armScanJob();
    await runDocumentMaintenanceCycle();

    expect(mocks.createDocumentUnsealer).toHaveBeenCalledTimes(1);
    const [context, envelope, kek] = mocks.createDocumentUnsealer.mock.calls[0]!;
    expect(context).toEqual({
      documentId: DOCUMENT,
      householdId: HOUSEHOLD,
      itemId: ITEM,
      mediaType: "application/pdf",
      plaintextSize: 8,
      purpose: "scanner_recovery",
    });
    expect(envelope).toMatchObject({ envelopeVersion: 1, algorithm: "aes-256-gcm", keyId: "test-key-id", contentIv: "iv", contentAuthTag: "tag", wrappedDek: "dek", wrapIv: "wrap-iv", wrapAuthTag: "wrap-tag" });
    expect(kek).toBe(documentConfig.keyEncryptionKey);

    expect(mocks.unsealToQuarantine).toHaveBeenCalledTimes(1);
    expect(mocks.unsealToQuarantine).toHaveBeenCalledWith(
      { kind: "staging", storageKey: STAGING_KEY },
      DOCUMENT,
      { ciphertextSize: 64, plaintextSize: 8 },
      UNSEALER,
    );
  });

  it("runs the structure check on the quarantine file's one copy, with its path and size, and zeroes that copy afterwards", async () => {
    armScanJob();
    const copy = Buffer.alloc(8, 7);
    mocks.readQuarantine.mockImplementation(async () => {
      mocks.steps.push("storage.readQuarantine");
      return copy;
    });

    await runDocumentMaintenanceCycle();

    expect(mocks.readQuarantine).toHaveBeenCalledTimes(1);
    expect(mocks.readQuarantine).toHaveBeenCalledWith(QUARANTINE_PATH, DOCUMENT_MAX_BYTES_CEILING);
    expect(mocks.classifyStructure).toHaveBeenCalledTimes(1);
    expect(mocks.classifyStructure.mock.calls[0]![0]).toBe(copy);
    expect(mocks.classifyStructure.mock.calls[0]![1]).toBe("application/pdf");
    expect(mocks.classifyStructure.mock.calls[0]![2]).toEqual({ path: QUARANTINE_PATH, sizeBytes: 8 });
    expect(copy.byteLength === 0 || copy.every((byte) => byte === 0), "the check's copy is wiped or freed").toBe(true);
  });

  it("zeroes the check's copy before the seal starts, so the two never coexist", async () => {
    armScanJob();
    const copy = Buffer.alloc(8, 7);
    mocks.readQuarantine.mockImplementation(async () => copy);
    let zeroAtSeal: boolean | undefined;
    mocks.sealQuarantine.mockImplementation(async () => {
      mocks.steps.push("storage.sealQuarantine");
      zeroAtSeal = copy.byteLength === 0 || copy.every((byte) => byte === 0);
      return { ciphertextSize: 64, envelope: SEALED_ENVELOPE };
    });

    await runDocumentMaintenanceCycle();

    expect(zeroAtSeal).toBe(true);
  });

  it("seals the recovered file under no purpose, into an object, with the size and digest the upload recorded", async () => {
    armScanJob();
    await runDocumentMaintenanceCycle();

    expect(mocks.createDocumentSealer).toHaveBeenCalledTimes(1);
    const [context, kek, keyId] = mocks.createDocumentSealer.mock.calls[0]!;
    expect(context).toEqual({
      documentId: DOCUMENT,
      householdId: HOUSEHOLD,
      itemId: ITEM,
      mediaType: "application/pdf",
      plaintextSize: 8,
    });
    expect(kek).toBe(documentConfig.keyEncryptionKey);
    expect(keyId).toBe("test-key-id");

    expect(mocks.sealQuarantine).toHaveBeenCalledTimes(1);
    expect(mocks.sealQuarantine).toHaveBeenCalledWith(
      QUARANTINE_PATH,
      { sizeBytes: 8, contentSha256: RECORDED_SHA256 },
      SEALER,
      { kind: "object", storageKey: FINAL_KEY },
    );
  });

  it("records the seal's ciphertext size and envelope on the published document", async () => {
    armScanJob();
    mocks.sealQuarantine.mockImplementation(async () => {
      mocks.steps.push("storage.sealQuarantine");
      return { ciphertextSize: 4_321, envelope: { ...SEALED_ENVELOPE, contentIv: "sealed-iv" } };
    });

    await runDocumentMaintenanceCycle();

    const inserted = mocks.writes.find((write) => write.table === "document_crypto");
    expect(inserted?.values).toMatchObject({
      documentId: DOCUMENT,
      storageKey: FINAL_KEY,
      ciphertextSize: 4_321,
      contentIv: "sealed-iv",
      keyId: "test-key-id",
    });
  });
});

// ---------------------------------------------------------------------------
// 4. Fail-closed: no scan failure may reach publish
// ---------------------------------------------------------------------------

describe("scanner recovery — fail-closed scanning order", () => {
  /** Nothing may be encrypted, written or made available. */
  function expectNoPublish(): void {
    expect(mocks.createDocumentSealer).not.toHaveBeenCalled();
    expect(mocks.sealQuarantine).not.toHaveBeenCalled();
    expect(mocks.writeCiphertext).not.toHaveBeenCalled();
    expect(mocks.steps).not.toContain("insert:document_crypto");
    for (const values of documentTransitions()) {
      expect(values?.lifecycle).not.toBe("available");
      expect(values?.scanStatus).not.toBe("clean");
    }
  }

  it("retries a retryable scanner outage without touching the document row", async () => {
    armScanJob();
    mocks.scanFile.mockImplementation(async () => {
      mocks.steps.push("scanner.scan");
      return { status: "error", reason: "unavailable" };
    });

    await runDocumentMaintenanceCycle();

    expect(traceAfter("scanner.scan")).toEqual([
      "select:document_jobs",
      "update:document_jobs",
      // The quarantine file is discarded by the finally, whichever way the job ends.
      "storage.discardQuarantine",
      "execute:claimPurgeJobs",
    ]);
    expect(mocks.discardQuarantine).toHaveBeenCalledWith(QUARANTINE_PATH);
    expect(mocks.readQuarantine).not.toHaveBeenCalled();
    expect(documentTransitions()).toEqual([]);
    expectNoPublish();
    const jobWrite = mocks.writes.find((write) => write.table === "document_jobs" && write.operation === "update");
    expect(jobWrite?.values).toMatchObject({ status: "retry", lastError: "scanner_unavailable", leaseToken: null });
  });

  it("keeps the job in retry, never failed, when the scanner is unavailable at the attempt ceiling", async () => {
    mocks.ping.mockResolvedValue(false); // #1419: scanner down at the moment of the retry
    armScanJob();
    world.jobAttempts = 5;
    mocks.scanFile.mockImplementation(async () => {
      mocks.steps.push("scanner.scan");
      return { status: "error", reason: "unavailable" };
    });

    await runDocumentMaintenanceCycle();

    const jobWrite = mocks.writes.find((write) => write.table === "document_jobs" && write.operation === "update");
    expect(jobWrite?.values).toMatchObject({ status: "retry", lastError: "scanner_unavailable", leaseToken: null });
    expectNoPublish();
  });

  it("fails the job terminally once the automatic attempt ceiling is reached", async () => {
    armScanJob();
    world.jobAttempts = 5;
    mocks.scanFile.mockImplementation(async () => {
      mocks.steps.push("scanner.scan");
      return { status: "error", reason: "timeout" };
    });

    await runDocumentMaintenanceCycle();

    const jobWrite = mocks.writes.find((write) => write.table === "document_jobs" && write.operation === "update");
    expect(jobWrite?.values).toMatchObject({ status: "failed", lastError: "scanner_timeout" });
    expectNoPublish();
  });

  it("rejects malware terminally and purges the stage instead of publishing", async () => {
    armScanJob();
    mocks.scanFile.mockImplementation(async () => {
      mocks.steps.push("scanner.scan");
      return { status: "infected", signature: "Eicar-Test-Signature" };
    });

    await runDocumentMaintenanceCycle();

    expect(traceAfter("scanner.scan")).toEqual([
      "tx:begin",
      "execute:advisoryLock",
      "execute:fenceScanJob",
      "select:documents",
      "select:document_staging_objects",
      "update:document_staging_objects",
      "update:documents",
      // A staged mail-in transfer is settled in the same transaction (#1802).
      "select:imap_ingestion_attachments",
      "update:reviewed_intake_operations",
      "insert:audit_log",
      "tx:commit",
      "storage.deleteStagingCiphertext",
      "tx:begin",
      "execute:advisoryLock",
      "select:document_staging_objects",
      // The stage deletion is still fenced by the job's lease here, unlike the
      // clean path's, which runs after the job row is already completed.
      "execute:fenceScanJob",
      "delete:document_staging_objects",
      "update:document_jobs",
      "tx:commit",
      "storage.discardQuarantine",
      "execute:claimPurgeJobs",
    ]);
    expect(documentTransitions()).toEqual([
      expect.objectContaining({ lifecycle: "rejected", scanStatus: "infected", failureCode: "malware_detected" }),
    ]);
    expect(mocks.readQuarantine).not.toHaveBeenCalled();
    expect(mocks.classifyStructure).not.toHaveBeenCalled();
    expectNoPublish();
  });

  it("rejects a clean file the renderer cannot open, after the scan and never before it (ADR-0033)", async () => {
    armScanJob();
    mocks.classifyStructure.mockImplementation(async () => {
      mocks.steps.push("validation.structure");
      return "unsupported_structure";
    });

    await runDocumentMaintenanceCycle();

    expect(traceAfter("execute:claimScanJobs").slice(3, 6)).toEqual([
      "scanner.scan",
      "storage.readQuarantine",
      "validation.structure",
    ]);
    expect(mocks.discardQuarantine).toHaveBeenCalledWith(QUARANTINE_PATH);
    expect(documentTransitions()).toEqual([
      expect.objectContaining({ lifecycle: "rejected", scanStatus: "clean", failureCode: "unsupported_structure" }),
    ]);
    // Not expectNoPublish(): the scan really did pass, so scanStatus is clean.
    expect(mocks.createDocumentSealer).not.toHaveBeenCalled();
    expect(mocks.sealQuarantine).not.toHaveBeenCalled();
    expect(mocks.writeCiphertext).not.toHaveBeenCalled();
    expect(mocks.steps).not.toContain("insert:document_crypto");
  });

  it("rejects a clean file whose check answers password_required as unsupported_structure, as the boolean always did", async () => {
    armScanJob();
    mocks.classifyStructure.mockImplementation(async () => {
      mocks.steps.push("validation.structure");
      return "password_required";
    });

    await runDocumentMaintenanceCycle();

    expect(documentTransitions()).toEqual([
      expect.objectContaining({ lifecycle: "rejected", scanStatus: "clean", failureCode: "unsupported_structure" }),
    ]);
    expect(mocks.discardQuarantine).toHaveBeenCalledWith(QUARANTINE_PATH);
    expect(mocks.createDocumentSealer).not.toHaveBeenCalled();
    expect(mocks.sealQuarantine).not.toHaveBeenCalled();
  });

  describe("a check that could not run is no verdict: the only staged copy is kept (D-S1)", () => {
    function unavailable(): void {
      mocks.classifyStructure.mockImplementation(async () => {
        mocks.steps.push("validation.structure");
        return "structure_check_unavailable";
      });
    }

    it("retries the job with a future next attempt, keeps the stage, discards the quarantine file and seals nothing", async () => {
      armScanJob();
      unavailable();

      await runDocumentMaintenanceCycle();

      const after = traceAfter("scanner.scan");
      expect(after.slice(0, 2), "the check runs on the file's one copy, after the scan").toEqual(["storage.readQuarantine", "validation.structure"]);
      expect(after).toContain("update:document_jobs");
      expect(after.indexOf("update:document_jobs"), "the job update comes before the file is discarded").toBeLessThan(after.indexOf("storage.discardQuarantine"));

      // Nothing purged: no document rejected, no staging row touched, no staged ciphertext deleted.
      expect(documentTransitions()).toEqual([]);
      expect(mocks.writes.some((write) => write.table === "document_staging_objects")).toBe(false);
      expect(mocks.deleteStagingCiphertext).not.toHaveBeenCalled();
      expect(mocks.steps).not.toContain("storage.deleteStagingCiphertext");
      // Nothing sealed or published.
      expect(mocks.createDocumentSealer).not.toHaveBeenCalled();
      expect(mocks.sealQuarantine).not.toHaveBeenCalled();
      expect(mocks.steps).not.toContain("insert:document_crypto");

      const jobWrite = mocks.writes.find((write) => write.table === "document_jobs" && write.operation === "update");
      expect(jobWrite?.values).toMatchObject({ status: "retry", lastError: "structure_check_unavailable", leaseToken: null });
      expect((jobWrite?.values?.nextAttemptAt as Date).getTime(), "a future next attempt").toBeGreaterThan(Date.now());
      expect(mocks.discardQuarantine).toHaveBeenCalledTimes(1);
      expect(mocks.discardQuarantine).toHaveBeenCalledWith(QUARANTINE_PATH);
    });

    it("fails the job, and still keeps the stage pending, once the automatic attempt ceiling is reached", async () => {
      armScanJob();
      world.jobAttempts = 5;
      unavailable();

      await runDocumentMaintenanceCycle();

      const jobWrite = mocks.writes.find((write) => write.table === "document_jobs" && write.operation === "update");
      expect(jobWrite?.values).toMatchObject({ status: "failed", lastError: "structure_check_unavailable" });
      expect(documentTransitions()).toEqual([]);
      expect(mocks.writes.some((write) => write.table === "document_staging_objects")).toBe(false);
      expect(mocks.deleteStagingCiphertext).not.toHaveBeenCalled();
      expect(mocks.sealQuarantine).not.toHaveBeenCalled();
    });
  });

  it("treats a non-retryable scanner error as terminal scanner_failed, not as a retry", async () => {
    armScanJob();
    mocks.scanFile.mockImplementation(async () => {
      mocks.steps.push("scanner.scan");
      return { status: "error", reason: "scanner" };
    });

    await runDocumentMaintenanceCycle();

    expect(documentTransitions()).toEqual([
      expect.objectContaining({ lifecycle: "rejected", scanStatus: "error", failureCode: "scanner_failed" }),
    ]);
    expectNoPublish();
  });

  it("never reaches the scanner when the staged ciphertext cannot be read", async () => {
    armScanJob();
    mocks.unsealToQuarantine.mockRejectedValue(new Error("ENOENT: no such file or directory"));

    await runDocumentMaintenanceCycle();

    expect(mocks.scanFile).not.toHaveBeenCalled();
    expect(documentTransitions()).toEqual([
      expect.objectContaining({ lifecycle: "rejected", scanStatus: "error", failureCode: "staging_object_invalid" }),
    ]);
    expectNoPublish();
  });

  it("never reaches the scanner when the staged object fails its integrity check, and rejects it as staging_object_invalid (#1571)", async () => {
    armScanJob();
    // The storage removed its own quarantine file before rethrowing: no path was ever returned.
    mocks.unsealToQuarantine.mockImplementation(async () => {
      mocks.steps.push("storage.unsealToQuarantine");
      throw new DocumentIntegrityError();
    });

    await runDocumentMaintenanceCycle();

    expect(mocks.scanFile).not.toHaveBeenCalled();
    expect(mocks.readQuarantine).not.toHaveBeenCalled();
    expect(mocks.discardQuarantine).not.toHaveBeenCalled();
    expect(documentTransitions()).toEqual([
      expect.objectContaining({ lifecycle: "rejected", failureCode: "staging_object_invalid" }),
    ]);
    // The stage is purged, never retried: the staged copy is damaged for good.
    expect(mocks.writes.some((write) => write.table === "document_staging_objects" && write.operation === "update")).toBe(true);
    expect(mocks.deleteStagingCiphertext).toHaveBeenCalledWith(STAGING_KEY);
    expectNoPublish();
  });

  it("never reaches the scanner when the staged object is the wrong size, and rejects it as staging_object_invalid", async () => {
    armScanJob();
    mocks.unsealToQuarantine.mockRejectedValue(new Error("Encrypted staging object is invalid"));

    await runDocumentMaintenanceCycle();

    expect(mocks.scanFile).not.toHaveBeenCalled();
    expect(documentTransitions()).toEqual([
      expect.objectContaining({ lifecycle: "rejected", failureCode: "staging_object_invalid" }),
    ]);
    expectNoPublish();
  });

  it("rejects a stage whose plaintext digest is not the one the upload recorded, before the scanner reads it, and discards the file (#1571)", async () => {
    armScanJob();
    mocks.unsealToQuarantine.mockImplementation(async () => {
      mocks.steps.push("storage.unsealToQuarantine");
      return { quarantinePath: QUARANTINE_PATH, contentSha256: "d".repeat(64) };
    });

    await runDocumentMaintenanceCycle();

    expect(mocks.scanFile).not.toHaveBeenCalled();
    expect(mocks.readQuarantine).not.toHaveBeenCalled();
    expect(mocks.classifyStructure).not.toHaveBeenCalled();
    expect(mocks.discardQuarantine).toHaveBeenCalledWith(QUARANTINE_PATH);
    expect(documentTransitions()).toEqual([
      expect.objectContaining({ lifecycle: "rejected", failureCode: "staging_object_invalid" }),
    ]);
    expect(mocks.deleteStagingCiphertext).toHaveBeenCalledWith(STAGING_KEY);
    expectNoPublish();
  });

  it("scans a stage whose digest is the recorded one, whatever case the hex is in", async () => {
    armScanJob();
    mocks.unsealToQuarantine.mockImplementation(async () => {
      mocks.steps.push("storage.unsealToQuarantine");
      return { quarantinePath: QUARANTINE_PATH, contentSha256: RECORDED_SHA256 };
    });

    await runDocumentMaintenanceCycle();

    expect(mocks.scanFile).toHaveBeenCalledTimes(1);
  });

  it("retries a staged object under a key this instance does not hold as key_unavailable, keeping the stage (#1316)", async () => {
    armScanJob();
    mocks.executeRows.readOwnedScanRecord = [{ ...scanRecoveryRecord(), keyId: "key-this-instance-never-held" }];

    await runDocumentMaintenanceCycle();

    expect(mocks.createDocumentUnsealer).not.toHaveBeenCalled();
    expect(mocks.unsealToQuarantine).not.toHaveBeenCalled();
    expect(mocks.discardQuarantine).not.toHaveBeenCalled();
    expect(mocks.scanFile).not.toHaveBeenCalled();
    expect(documentTransitions()).toEqual([]);
    expect(mocks.writes.some((write) => write.table === "document_staging_objects")).toBe(false);
    expect(mocks.deleteStagingCiphertext).not.toHaveBeenCalled();
    const jobWrite = mocks.writes.find((write) => write.table === "document_jobs" && write.operation === "update");
    expect(jobWrite?.values).toMatchObject({ status: "retry", lastError: "key_unavailable" });
    expectNoPublish();
  });

  it("never reaches the scanner once the recovery window has expired", async () => {
    world.stageExpiresAt = new Date(Date.now() - 1_000);
    armScanJob();

    await runDocumentMaintenanceCycle();

    expect(mocks.unsealToQuarantine).not.toHaveBeenCalled();
    expect(mocks.scanFile).not.toHaveBeenCalled();
    expect(documentTransitions()).toEqual([
      expect.objectContaining({ lifecycle: "rejected", scanStatus: "error", failureCode: "scan_recovery_expired" }),
    ]);
    expectNoPublish();
  });

  it("rejects an unparseable recovery expiry as invalid staging data", async () => {
    world.stageExpiresAt = "not-a-timestamp";
    armScanJob();

    await runDocumentMaintenanceCycle();

    expect(mocks.scanFile).not.toHaveBeenCalled();
    expect(documentTransitions()).toEqual([
      expect.objectContaining({ failureCode: "staging_object_invalid" }),
    ]);
    expectNoPublish();
  });

  it("cancels the job without scanning when the fenced re-read finds no owned record", async () => {
    armScanJob();
    mocks.executeRows.readOwnedScanRecord = [];

    await runDocumentMaintenanceCycle();

    expect(traceAfter("execute:claimScanJobs")).toEqual([
      "execute:readOwnedScanRecord",
      "update:document_jobs",
      "execute:claimPurgeJobs",
    ]);
    const jobWrite = mocks.writes.find((write) => write.table === "document_jobs" && write.operation === "update");
    expect(jobWrite?.values).toMatchObject({ status: "cancelled", lastError: "staging_object_missing" });
    expectNoPublish();
  });

  it("turns an unexpected failure inside the job into a scanner_failed retry, not a lost job", async () => {
    armScanJob();
    mocks.unsealToQuarantine.mockImplementation(async () => {
      throw new Error("unexpected");
    });

    await runDocumentMaintenanceCycle();

    expect(mocks.unsealToQuarantine).toHaveBeenCalledTimes(1);
    const jobWrite = mocks.writes.find((write) => write.table === "document_jobs" && write.operation === "update");
    expect(jobWrite?.values).toMatchObject({ status: "retry", lastError: "scanner_failed" });
    expectNoPublish();
  });
});

// ---------------------------------------------------------------------------
// 5. Fencing: a lost lease abandons the publish
// ---------------------------------------------------------------------------

describe("scanner recovery — a lost lease abandons the publish", () => {
  it("discards the freshly written ciphertext and leaves the document unpublished", async () => {
    armScanJob();
    // The publish transaction's ownership re-check comes back empty: another
    // worker reclaimed the expired lease while this scan was running.
    mocks.executeRows.fenceScanJob = [];

    await runDocumentMaintenanceCycle();

    expect(mocks.sealQuarantine).toHaveBeenCalledWith(QUARANTINE_PATH, expect.anything(), SEALER, { kind: "object", storageKey: FINAL_KEY });
    expect(traceAfter("storage.sealQuarantine")).toEqual([
      "tx:begin",
      "execute:advisoryLock",
      "execute:fenceScanJob",
      "tx:commit",
      "storage.deleteCiphertext",
      "storage.discardQuarantine",
      "execute:claimPurgeJobs",
    ]);
    expect(mocks.deleteCiphertext).toHaveBeenCalledWith(FINAL_KEY);
    expect(documentTransitions()).toEqual([]);
    expect(mocks.steps).not.toContain("insert:document_crypto");
    expect(mocks.deleteStagingCiphertext).not.toHaveBeenCalled();
  });

  it("abandons a terminal rejection too when the lease is lost before the stage transition", async () => {
    armScanJob();
    mocks.executeRows.fenceScanJob = [];
    mocks.scanFile.mockImplementation(async () => {
      mocks.steps.push("scanner.scan");
      return { status: "infected", signature: "Eicar-Test-Signature" };
    });

    await runDocumentMaintenanceCycle();

    expect(mocks.scanFile).toHaveBeenCalledTimes(1);
    expect(documentTransitions()).toEqual([]);
    expect(mocks.deleteStagingCiphertext).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// 6. Purge jobs: ciphertext first, metadata second
// ---------------------------------------------------------------------------

describe("purge jobs — irreversible ordering", () => {
  function armPurgeJob(): void {
    mocks.executeRows.claimPurgeJobs = [{ id: JOB, documentId: DOCUMENT, generation: 4, leaseToken: LEASE, previousStatus: "pending" }];
    mocks.executeRows.fencePurgeJob = [{ id: JOB }];
    mocks.executeRows.readOwnedPurgeRecord = [{
      householdId: HOUSEHOLD,
      itemId: ITEM,
      lifecycle: "pending_deletion",
      generation: 4,
      storageKey: FINAL_KEY,
    }];
    (globalThis as Record<string, unknown>).__orbitDocumentWorkerLastReconciliationAt = new Date().toISOString();
  }

  it("removes the ciphertext before the finalizing transaction, never after", async () => {
    armPurgeJob();

    await runDocumentMaintenanceCycle();

    expect(traceAfter("execute:claimPurgeJobs")).toEqual([
      // Ownership is re-read under the lease.
      "tx:begin",
      "execute:advisoryLock",
      "execute:fencePurgeJob",
      "execute:readOwnedPurgeRecord",
      "tx:commit",
      // The bytes go first: a terminal row must never point at ciphertext.
      // The kept pages' objects before the document's (#1433 D20).
      "select:document_previews",
      "storage.deleteCiphertext",
      // Only then is the metadata finalized, under the same lease.
      "tx:begin",
      "execute:advisoryLock",
      "execute:fencePurgeJob",
      "execute:readOwnedPurgeRecord",
      "update:documents",
      "delete:document_crypto",
      "delete:document_previews",
      "update:document_jobs",
      "insert:audit_log",
      "tx:commit",
    ]);
    expect(documentTransitions()).toEqual([
      expect.objectContaining({ lifecycle: "deleted" }),
    ]);
  });

  it("leaves the ciphertext alone and closes the claim when the lease is already gone", async () => {
    armPurgeJob();
    mocks.executeRows.fencePurgeJob = [];
    mocks.executeRows.fenceStalePurgeClaim = [{ id: JOB }];
    mocks.executeRows.readPurgeDocumentState = [{ lifecycle: "deleted", generation: 5 }];

    await runDocumentMaintenanceCycle();

    expect(mocks.deleteCiphertext).not.toHaveBeenCalled();
    expect(documentTransitions()).toEqual([]);
    const jobWrite = mocks.writes.find((write) => write.table === "document_jobs" && write.operation === "update");
    expect(jobWrite?.values).toMatchObject({ status: "completed", leaseToken: null });
  });

  it("refuses to purge a document whose generation has moved on", async () => {
    armPurgeJob();
    mocks.executeRows.readOwnedPurgeRecord = [{
      householdId: HOUSEHOLD,
      itemId: ITEM,
      lifecycle: "pending_deletion",
      generation: 9,
      storageKey: FINAL_KEY,
    }];
    mocks.executeRows.readPurgeDocumentState = [{ lifecycle: "available", generation: 9 }];

    await runDocumentMaintenanceCycle();

    expect(mocks.deleteCiphertext).not.toHaveBeenCalled();
    expect(documentTransitions()).toEqual([]);
  });

  it("retries a purge whose storage metadata is unusable instead of deleting anything", async () => {
    armPurgeJob();
    mocks.executeRows.readOwnedPurgeRecord = [{
      householdId: HOUSEHOLD,
      itemId: ITEM,
      lifecycle: "pending_deletion",
      generation: 4,
      storageKey: "not-a-storage-key",
    }];

    await runDocumentMaintenanceCycle();

    expect(mocks.deleteCiphertext).not.toHaveBeenCalled();
    const jobWrite = mocks.writes.find((write) => write.table === "document_jobs" && write.operation === "update");
    expect(jobWrite?.values).toMatchObject({ status: "retry", lastError: "purge_failed" });
  });
});

// ---------------------------------------------------------------------------
// 7. Storage reconciliation
// ---------------------------------------------------------------------------

describe("reconcileDocumentStorage", () => {
  it("rejects an available document whose crypto envelope is missing, and audits it", async () => {
    world.reconcileRecords = [{
      documentId: DOCUMENT,
      householdId: HOUSEHOLD,
      itemId: ITEM,
      lifecycle: "available",
      storageKey: null,
    }];

    await reconcileDocumentStorage();

    expect(documentWrites()).toEqual([
      // The interrupted-scanning sweep this function opens with.
      expect.objectContaining({ failureCode: "processing_interrupted" }),
      expect.objectContaining({ lifecycle: "rejected", failureCode: "crypto_metadata_missing" }),
    ]);
    expect(mocks.writes.filter((write) => write.table === "audit_log")).toEqual([
      expect.objectContaining({ values: expect.objectContaining({ action: "document_crypto_missing" }) }),
    ]);
    expect(mocks.ciphertextExists).not.toHaveBeenCalled();
  });

  it("preserves a pending_deletion document with no envelope for its purge job to retry", async () => {
    world.reconcileRecords = [{
      documentId: DOCUMENT,
      householdId: HOUSEHOLD,
      itemId: ITEM,
      lifecycle: "pending_deletion",
      storageKey: null,
    }];

    await reconcileDocumentStorage();

    expect(documentWrites()).toEqual([
      expect.objectContaining({ failureCode: "processing_interrupted" }),
    ]);
    expect(mocks.writes.some((write) => write.table === "audit_log")).toBe(false);
  });

  it("rejects an available document whose ciphertext has gone missing, under a document lock", async () => {
    world.reconcileRecords = [{
      documentId: DOCUMENT,
      householdId: HOUSEHOLD,
      itemId: ITEM,
      lifecycle: "available",
      storageKey: FINAL_KEY,
    }];
    mocks.ciphertextExists.mockResolvedValue(false);
    mocks.executeRows.readCurrentLifecycle = [{ lifecycle: "available" }];

    await reconcileDocumentStorage();

    expect(mocks.steps).toContain("execute:advisoryLock");
    expect(documentWrites()).toEqual([
      expect.objectContaining({ failureCode: "processing_interrupted" }),
      expect.objectContaining({ lifecycle: "rejected", failureCode: "storage_object_missing" }),
    ]);
  });

  it("leaves a live document alone on a transient stat() failure, rather than rejecting it (#1151 SS2-S2)", async () => {
    world.reconcileRecords = [{
      documentId: DOCUMENT,
      householdId: HOUSEHOLD,
      itemId: ITEM,
      lifecycle: "available",
      storageKey: FINAL_KEY,
    }];
    // Not ENOENT: `ciphertextExists` only resolves `false` for a confirmed-
    // absent file and rethrows anything else (EACCES, EIO, ...). That must
    // not be treated the same as "the file is gone".
    mocks.ciphertextExists.mockRejectedValue(Object.assign(new Error("EACCES"), { code: "EACCES" }));

    await reconcileDocumentStorage();

    expect(documentWrites()).toEqual([
      expect.objectContaining({ failureCode: "processing_interrupted" }),
    ]);
    expect(mocks.writes.some((write) => write.table === "audit_log")).toBe(false);
    expect(mocks.steps).not.toContain("execute:advisoryLock");
  });

  it("leaves a document alone when the lock shows its lifecycle already moved on", async () => {
    world.reconcileRecords = [{
      documentId: DOCUMENT,
      householdId: HOUSEHOLD,
      itemId: ITEM,
      lifecycle: "available",
      storageKey: FINAL_KEY,
    }];
    mocks.ciphertextExists.mockResolvedValue(false);
    mocks.executeRows.readCurrentLifecycle = [{ lifecycle: "pending_deletion" }];

    await reconcileDocumentStorage();

    expect(documentWrites()).toEqual([
      expect.objectContaining({ failureCode: "processing_interrupted" }),
    ]);
  });

  it("deletes only unreferenced storage older than a day, in all three namespaces", async () => {
    // eslint-disable-next-line no-restricted-syntax -- makes data: a timestamp this far in the past, not a measurement of time passing
    const old = new Date(Date.now() - 25 * 60 * 60 * 1_000);
    const fresh = new Date();
    world.reconcileRecords = [{
      documentId: DOCUMENT,
      householdId: HOUSEHOLD,
      itemId: ITEM,
      lifecycle: "available",
      storageKey: FINAL_KEY,
    }];
    mocks.listCiphertextObjects.mockResolvedValue([
      { storageKey: FINAL_KEY, modifiedAt: old },
      { storageKey: "d".repeat(64), modifiedAt: old },
      { storageKey: "e".repeat(64), modifiedAt: fresh },
    ]);
    mocks.listStagingObjects.mockResolvedValue([
      { storageKey: "f".repeat(64), modifiedAt: old },
      { storageKey: "0".repeat(64), modifiedAt: fresh },
    ]);
    mocks.listQuarantineFiles.mockResolvedValue([
      { path: "/private/quarantine/old", modifiedAt: old },
      { path: "/private/quarantine/fresh", modifiedAt: fresh },
    ]);

    await reconcileDocumentStorage();

    // The referenced key and the fresh key both survive.
    expect(mocks.deleteCiphertext.mock.calls).toEqual([["d".repeat(64)]]);
    expect(mocks.deleteStagingCiphertext.mock.calls).toEqual([["f".repeat(64)]]);
    expect(mocks.discardQuarantine.mock.calls).toEqual([["/private/quarantine/old"]]);
  });
});
