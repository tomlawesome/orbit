import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";

const mocks = vi.hoisted(() => ({
  config: {
    scanMode: "required",
    clamAv: { host: "private-scanner.internal", port: 3310, timeoutMs: 30_000 },
    keyId: "live-current-key-id",
    nextKeyId: null as string | null,
    keyEncryptionKey: Buffer.alloc(32, 0xab),
  },
  /* #1405. What the settings say about the key ("missing" and so on, or null
     for a usable one), the rows the instance key query finds, and whether
     opening the stored key works. The REAL key-state module runs against
     these, so the log lines asserted below are the ones its verdict really
     produces, whichever module writes them. */
  keyProblem: null as string | null,
  instanceKeyRows: [] as unknown[],
  unwrapMetadataKey: vi.fn(),
  /* The workers whose absence matters here, kept apart from `workerCalls` so
     the long-standing exact sequences above stay what they were. */
  otherStarts: [] as string[],
  sendKeyAlert: vi.fn(),
  sendKeyRestoredNotice: vi.fn(),
  /* #1629: the one-time carry-over of SMTP_* into the sending row. What it
     answers is set per case; by default there is nothing to copy. */
  importSending: vi.fn(async () => "absent" as string),
  recordRotationStarted: vi.fn(),
  getAuthConfig: vi.fn(),
  pingClamAv: vi.fn(),
  log: {
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  },
  /* What an operator would actually see. Every log call in this file is put
     through the real renderers as well as the spies, so an assertion cannot
     pass on a field that never reaches the terminal (#718). */
  renderedText: [] as string[],
  renderedJson: [] as string[],
  getConfigurationProblems: vi.fn(() => [] as Array<{
    code: "configuration_optional";
    severity: "warning";
    setting: "mail" | "imap";
    fallback: "feature_disabled";
    remediation: "repair_configuration";
  }>),
  validateStartupConfiguration: vi.fn(),
  /* Mirrors the real class's constructor (an issues array), not the trivial
     `extends Error {}` this replaced: a test that needs a real `.issues`
     entry -- carrying a `.detail`, in particular (#717) -- has to be able to
     construct one. */
  StartupConfigurationError: class StartupConfigurationError extends Error {
    issues: Array<{ field: string; code: string; detail?: string }>;

    constructor(issues: Array<{ field: string; code: string; detail?: string }>) {
      super("Orbit startup configuration is invalid");
      this.name = "StartupConfigurationError";
      this.issues = issues;
    }
  },
  getDatabaseClient: vi.fn(() => ({ unsafe: vi.fn() })),
  getDb: vi.fn(),
  verifyMigrationIntegrity: vi.fn(),
  verifyMigrationJournalComplete: vi.fn(),
  readAppliedMigrationHashes: vi.fn(),
  readExpectedMigrationHashes: vi.fn(),
  migrate: vi.fn(),
  ensureMigrationRunsTable: vi.fn(),
  recordMigrationOutcome: vi.fn(),
  workerCalls: [] as string[],
  rollBackUnfinishedPortableImports: vi.fn(async () => undefined),
  /* Mirrors the real signature (code, detail?). It previously took a message
     and hardcoded code, which silently made every stubbed error look like a
     generic integrity failure - so a test asserting a specific code path
     could not have caught a regression in it. */
  MigrationIntegrityError: class MigrationIntegrityError extends Error {
    code: string;
    detail?: string;

    constructor(code: string, detail?: string) {
      super("Orbit migration integrity check failed");
      this.code = code;
      this.detail = detail;
    }
  },
}));

vi.mock("@/server/documents/config", () => ({
  getDocumentConfig: () => mocks.config,
  /* The probe's first act (#1405): the settings alone say whether there is a
     key at all. Recorded in the strict sequence so its place is pinned. */
  documentKeyProblem: () => {
    mocks.workerCalls.push("key-probe");
    return mocks.keyProblem;
  },
  keyEncryptionKeyFor: (config: { keyId: string; keyEncryptionKey: Buffer }, keyId: string) =>
    keyId === config.keyId ? config.keyEncryptionKey : undefined,
}));
vi.mock("@/server/metadata/crypto", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/metadata/crypto")>()),
  unwrapMetadataKey: (...args: unknown[]) => mocks.unwrapMetadataKey(...args),
}));
/* The claim notice reads the database; with a stand-in database that answers
   every statement it would find an unclaimed instance and try to print one.
   Not what this file is about, so it prints nothing. */
vi.mock("@/lib/auth/bootstrap", () => ({ printClaimNotice: async () => undefined }));
vi.mock("@/server/key-alert", () => ({
  sendKeyAlert: mocks.sendKeyAlert,
  sendKeyRestoredNotice: mocks.sendKeyRestoredNotice,
}));
vi.mock("@/server/mail-in/sending-settings", () => ({
  importSendingFromEnvironment: (...args: unknown[]) => mocks.importSending(...(args as [])),
}));
vi.mock("@/server/maintenance-worker", () => ({ startMaintenanceWorker: () => mocks.otherStarts.push("maintenance") }));

vi.mock("@/server/documents/rewrap-worker", () => ({
  recordRotationStarted: mocks.recordRotationStarted,
}));

vi.mock("@/server/documents/scanner", () => ({
  pingClamAv: mocks.pingClamAv,
}));

vi.mock("@/lib/env", () => ({
  getAuthConfig: mocks.getAuthConfig,
}));

vi.mock("@/lib/logger", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/logger")>();
  const capture = (level: "error" | "warn" | "info" | "debug") => (event: import("@/lib/logger").OperationalEvent) => {
    mocks.log[level](event);
    mocks.renderedText.push(actual.formatRecord(level, event, "2026-01-01T00:00:00.000Z"));
    mocks.renderedJson.push(actual.formatJsonRecord(level, event, "2026-01-01T00:00:00.000Z"));
  };
  return {
    ...actual,
    log: { error: capture("error"), warn: capture("warn"), info: capture("info"), debug: capture("debug") },
  };
});
vi.mock("@/lib/configuration-problems", () => ({
  getConfigurationProblems: mocks.getConfigurationProblems,
}));
vi.mock("@/lib/startup-config", () => ({
  validateStartupConfiguration: mocks.validateStartupConfiguration,
  StartupConfigurationError: mocks.StartupConfigurationError,
}));
vi.mock("@/db", () => ({
  getDatabaseClient: mocks.getDatabaseClient,
  getDb: mocks.getDb,
}));
vi.mock("@/db/migration-integrity", () => ({
  verifyMigrationIntegrity: mocks.verifyMigrationIntegrity,
  verifyMigrationJournalComplete: mocks.verifyMigrationJournalComplete,
  readAppliedMigrationHashes: mocks.readAppliedMigrationHashes,
  readExpectedMigrationHashes: mocks.readExpectedMigrationHashes,
  MigrationIntegrityError: mocks.MigrationIntegrityError,
}));
vi.mock("drizzle-orm/postgres-js/migrator", () => ({ migrate: mocks.migrate }));
vi.mock("@/db/migration-outcome", () => ({
  ensureMigrationRunsTable: mocks.ensureMigrationRunsTable,
  recordMigrationOutcome: mocks.recordMigrationOutcome,
}));
vi.mock("@/server/notification-worker", () => ({ startNotificationWorker: () => mocks.workerCalls.push("notification") }));
vi.mock("@/server/document-worker", () => ({ startDocumentWorker: () => mocks.workerCalls.push("document") }));
vi.mock("@/server/mail-in/imap-ingestion", () => ({ startImapIngestionWorker: () => mocks.workerCalls.push("imap") }));
vi.mock("@/server/mail-in/imap-receipt-worker", () => ({ startImapReceiptWorker: () => mocks.workerCalls.push("receipt") }));
vi.mock("@/server/portable-archive-repository", () => ({
  rollBackUnfinishedPortableImports: mocks.rollBackUnfinishedPortableImports,
}));

import { resetAuthObservabilityForTests } from "@/lib/auth/observability";
/* The real helper: the mock above keeps every export except `log`. */
import { operationalDetail } from "@/lib/logger";
import { holds, until } from "../../scripts/test-wait.mjs";

/* The Next-runtime boundary tests went with `src/instrumentation.ts` (#735):
   there is no Edge runtime to guard against any more, and SvelteKit's `init`
   hook reaches `registerNode` directly. Signal handling still matters — the
   container entrypoint owns termination, not the boot module. */
describe("boot module boundary", () => {
  it("does not intercept termination signals", () => {
    const source = readFileSync(new URL("./boot.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/process\.(once|on)\(\s*["']SIG(?:TERM|INT)/u);
  });
});

describe("strict startup ordering", () => {
  /* registerNode() lazily imports the real logger, auth observability and
     maintenance worker — the modules this file does not mock — so the first
     test paid for transforming that graph inside its own 5 s budget: 1.1 s
     here, over 5 s when the runner shares its lane (#839). Warm the transform
     cache once, outside any test's clock; vi.resetModules() only drops the
     evaluated instances, which cost ~20 ms to rebuild. The hook gets its own
     budget because the transform itself passed 10 s on the runner (pipeline
     483, job 3880) — a starved lane is slow, not stuck. */
  beforeAll(async () => {
    await Promise.all([
      import("./boot"),
      import("@/lib/logger"),
      import("@/lib/auth/observability"),
      import("@/server/maintenance-worker"),
    ]);
  }, 60_000);
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    resetAuthObservabilityForTests();
    /* A ready scanner, so starting the server starts no real-clock retry loop
       whose pings would land in the scanner tests below (#2060). */
    mocks.pingClamAv.mockReset();
    mocks.pingClamAv.mockResolvedValue(true);
    mocks.workerCalls.length = 0;
    mocks.otherStarts.length = 0;
    mocks.keyProblem = null;
    mocks.instanceKeyRows = [];
    mocks.unwrapMetadataKey.mockReset();
    mocks.unwrapMetadataKey.mockImplementation(() => Buffer.alloc(32, 7));
    mocks.sendKeyAlert.mockReset();
    mocks.sendKeyAlert.mockResolvedValue(undefined);
    mocks.sendKeyRestoredNotice.mockReset();
    mocks.sendKeyRestoredNotice.mockResolvedValue(undefined);
    mocks.importSending.mockReset();
    mocks.importSending.mockResolvedValue("absent");
    mocks.renderedText.length = 0;
    mocks.renderedJson.length = 0;
    vi.stubEnv("DOCUMENT_KEK", "ab".repeat(32));
    mocks.getDatabaseClient.mockClear();
    mocks.getDb.mockReset();
    /* A statement of any shape answers with the instance key rows. */
    mocks.getDb.mockImplementation(() => {
      const chain: unknown = new Proxy(function chainable() { /* callable target */ }, {
        get(_target, property) {
          if (property === "then") return (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) => Promise.resolve(mocks.instanceKeyRows).then(resolve, reject);
          return () => chain;
        },
        apply: () => chain,
      });
      return { select: () => chain, execute: () => chain, transaction: (callback: (executor: unknown) => unknown) => callback({ select: () => chain, execute: () => chain }) };
    });
    mocks.rollBackUnfinishedPortableImports.mockClear();
    mocks.validateStartupConfiguration.mockReset();
    mocks.verifyMigrationIntegrity.mockReset();
    mocks.verifyMigrationJournalComplete.mockReset();
    mocks.readAppliedMigrationHashes.mockReset();
    mocks.readExpectedMigrationHashes.mockReset();
    mocks.migrate.mockReset();
    mocks.ensureMigrationRunsTable.mockReset();
    mocks.recordMigrationOutcome.mockReset();
    vi.stubEnv("MIGRATE_ON_START", "true");
    vi.stubEnv("WORKER_ENABLED", "true");
    mocks.validateStartupConfiguration.mockImplementation(() => mocks.workerCalls.push("configuration"));
    mocks.getAuthConfig.mockImplementation(() => {
      mocks.workerCalls.push("auth");
      return {};
    });
    mocks.verifyMigrationIntegrity.mockImplementation(() => mocks.workerCalls.push("precheck"));
    mocks.ensureMigrationRunsTable.mockImplementation(() => mocks.workerCalls.push("ensure-outcome-table"));
    mocks.migrate.mockImplementation(() => mocks.workerCalls.push("migrate"));
    mocks.recordMigrationOutcome.mockImplementation(() => mocks.workerCalls.push("record-outcome"));
    mocks.verifyMigrationJournalComplete.mockImplementation(() => mocks.workerCalls.push("postcheck"));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("validates, reports auth, checks and migrates before workers", async () => {
    const { registerNode } = await import("./boot");
    await registerNode();
    expect(mocks.workerCalls).toEqual(["configuration", "auth", "precheck", "ensure-outcome-table", "migrate", "record-outcome", "postcheck", "key-probe", "notification", "document", "imap", "receipt"]);
    expect(mocks.log.info).toHaveBeenCalledWith({ event: "startup.migration", state: "starting", action: "check_migrations" });
    expect(mocks.log.info).not.toHaveBeenCalledWith({ event: "application.startup", state: "ready", action: "none" });
  });

  it("keeps workers bootable while skipping workers for an optional disabled feature", async () => {
    /* #1629: mail is no longer such a feature (see the next case), so the
       mailbox is the example: its two workers are skipped, the rest start. */
    mocks.getConfigurationProblems.mockReturnValue([{
      code: "configuration_optional",
      severity: "warning",
      setting: "imap",
      fallback: "feature_disabled",
      remediation: "repair_configuration",
    }]);
    vi.stubEnv("MIGRATE_ON_START", "false");

    const { registerNode } = await import("./boot");
    await registerNode();

    expect(mocks.workerCalls).toEqual(["configuration", "auth", "key-probe", "notification", "document"]);
    expect(mocks.log.warn).toHaveBeenCalledWith({
      event: "configuration.problem",
      state: "degraded",
      reason: "configuration_optional",
      action: "repair_configuration",
      impact: "application_degraded",
      setting: "imap",
      problemCode: "configuration_optional",
      fallback: "feature_disabled",
    });
  });

  it("starts the reminder and receipt workers with a half-written SMTP_* set, and says once that the lines are incomplete and ignored (#1629)", async () => {
    /* ADR-0017 amendment: "From then on the SMTP_* values are ignored". The
       sending row decides whether mail goes; a held reminder waits for it. */
    mocks.getConfigurationProblems.mockReturnValue([{
      code: "configuration_optional",
      severity: "warning",
      setting: "mail",
      fallback: "feature_disabled",
      remediation: "repair_configuration",
    }]);
    vi.stubEnv("MIGRATE_ON_START", "false");
    vi.stubEnv("SMTP_HOST", "smtp.half-written.example");
    vi.stubEnv("SMTP_USER", "orbit@half-written.example");

    const { registerNode } = await import("./boot");
    await registerNode();

    expect(mocks.workerCalls).toEqual(["configuration", "auth", "key-probe", "notification", "document", "imap", "receipt"]);
    const mailLines = mocks.renderedText.filter((line) => /setting=mail\b/u.test(line));
    expect(mailLines, "expected exactly one line about the SMTP_* lines").toHaveLength(1);
    expect(mailLines[0]).toMatch(/incomplete/iu);
    expect(mailLines[0]).toMatch(/ignored/iu);
  });

  it("fails closed before database access and workers for invalid configuration", async () => {
    mocks.validateStartupConfiguration.mockImplementation(() => { throw new Error("private configuration value"); });
    const { registerNode } = await import("./boot");
    await expect(registerNode()).rejects.toThrow("configuration_invalid");
    expect(mocks.getDatabaseClient).not.toHaveBeenCalled();
    expect(mocks.workerCalls).toEqual([]);
    expect(JSON.stringify(mocks.log.error.mock.calls)).not.toContain("private configuration value");
  });

  it("carries the validator's own remedy into the rendered log line, alongside the unchanged coded fields (#717)", async () => {
    mocks.validateStartupConfiguration.mockImplementation(() => {
      throw new mocks.StartupConfigurationError([{
        field: "authentication",
        code: "configuration_core",
        detail: operationalDetail`SESSION_SECRET must be 64 hexadecimal characters, as produced by openssl rand -hex 32`,
      }]);
    });
    const { registerNode } = await import("./boot");

    await expect(registerNode()).rejects.toThrow("configuration_invalid");

    /* Asserted on the rendered line, not the mock's call arguments, for the
       same reason as the migration test below (#718): the argument can be
       right while the renderer silently drops it. */
    const line = mocks.renderedText.at(-1) ?? "";
    expect(line).toContain("reason=configuration_invalid");
    expect(line).toContain("setting=authentication");
    expect(line).toContain('detail="SESSION_SECRET must be 64 hexadecimal characters, as produced by openssl rand -hex 32"');
    expect(JSON.parse(mocks.renderedJson.at(-1) ?? "{}")).toMatchObject({
      reason: "configuration_invalid",
      setting: "authentication",
      detail: "SESSION_SECRET must be 64 hexadecimal characters, as produced by openssl rand -hex 32",
    });
  });

  it("does not start workers when the migration precheck, migrate, or postcheck fails", async () => {
    const { registerNode } = await import("./boot");
    mocks.verifyMigrationIntegrity.mockRejectedValueOnce(new mocks.MigrationIntegrityError("migration_integrity", "private drift"));
    await expect(registerNode()).rejects.toThrow("migration_integrity");
    expect(mocks.workerCalls).toEqual(["configuration", "auth"]);

    mocks.workerCalls.length = 0;
    mocks.verifyMigrationIntegrity.mockResolvedValue(undefined);
    mocks.migrate.mockRejectedValueOnce(new Error("private SQL"));
    await expect(registerNode()).rejects.toThrow("migration_failed");
    expect(mocks.workerCalls).toEqual(["configuration", "auth", "ensure-outcome-table", "record-outcome"]);

    mocks.workerCalls.length = 0;
    mocks.migrate.mockResolvedValue(undefined);
    mocks.verifyMigrationJournalComplete.mockRejectedValueOnce(new Error("private postcheck"));
    await expect(registerNode()).rejects.toThrow("migration_integrity");
    expect(mocks.workerCalls).toEqual(["configuration", "auth", "ensure-outcome-table", "record-outcome"]);
  });

  it("maps a database authentication failure to the bounded migration code", async () => {
    const { registerNode } = await import("./boot");
    mocks.verifyMigrationIntegrity.mockRejectedValueOnce(new Error("password authentication failed for user orbit"));

    await expect(registerNode()).rejects.toThrow("migration_integrity");
    expect(mocks.workerCalls).toEqual(["configuration", "auth"]);
    expect(mocks.log.error).toHaveBeenCalledWith({
      event: "startup.migration",
      state: "exhausted",
      reason: "migration_integrity",
      action: "check_migrations",
      impact: "migration_blocked",
    });
    expect(JSON.stringify(mocks.log.error.mock.calls)).not.toContain("password authentication");
  });

  it("names a genuine mismatch precisely, and never tells the operator to restart (#437)", async () => {
    const { registerNode } = await import("./boot");
    mocks.verifyMigrationIntegrity.mockRejectedValueOnce(new mocks.MigrationIntegrityError(
      "migration_integrity",
      operationalDetail`applied migration ${25} of ${25} does not match ${"0026_x"}`,
    ));

    await expect(registerNode()).rejects.toThrow("migration_integrity");

    /* Asserted on the rendered line rather than the mock's arguments: the
       argument was already right while the output silently dropped it, so the
       old assertion could not tell the two apart (#718). */
    const line = mocks.renderedText.at(-1) ?? "";
    expect(line).toContain("orbit migrations startup.migration");
    expect(line).toContain("state=exhausted");
    expect(line).toContain("reason=database_mismatch");
    expect(line).toContain("action=attach_matching_database");
    expect(line).toContain("impact=migration_blocked");
    /* The bounded what-disagreed travels to the operator's log (#437) —
       written at the throw site and previously read nowhere (#448). */
    expect(line).toContain('detail="applied migration 25 of 25 does not match 0026_x"');
    expect(line).not.toContain("restart");
    expect(JSON.parse(mocks.renderedJson.at(-1) ?? "{}")).toMatchObject({
      reason: "database_mismatch",
      action: "attach_matching_database",
      detail: "applied migration 25 of 25 does not match 0026_x",
    });
  });

  it("ensures the outcome table before migrate() and records a succeeded run with a null reason (#528)", async () => {
    const { registerNode } = await import("./boot");
    await registerNode();

    expect(mocks.ensureMigrationRunsTable).toHaveBeenCalledTimes(1);
    expect(mocks.recordMigrationOutcome).toHaveBeenCalledTimes(1);
    const [, run] = mocks.recordMigrationOutcome.mock.calls[0] as [unknown, {
      startedAt: Date;
      finishedAt: Date;
      outcome: string;
      reason: string | null;
    }];
    expect(run.outcome).toBe("succeeded");
    expect(run.reason).toBeNull();
    expect(run.startedAt).toBeInstanceOf(Date);
    expect(run.finishedAt).toBeInstanceOf(Date);
    expect(run.finishedAt.getTime()).toBeGreaterThanOrEqual(run.startedAt.getTime());
  });

  it("records a failed run with reason=migration_failed when migrate() throws, and still exits fatally (#528)", async () => {
    const { registerNode } = await import("./boot");
    mocks.migrate.mockRejectedValueOnce(new Error("private SQL detail"));

    await expect(registerNode()).rejects.toThrow("migration_failed");

    expect(mocks.recordMigrationOutcome).toHaveBeenCalledTimes(1);
    const [, run] = mocks.recordMigrationOutcome.mock.calls[0] as [unknown, {
      outcome: string;
      reason: string | null;
    }];
    expect(run.outcome).toBe("failed");
    expect(run.reason).toBe("migration_failed");
    expect(mocks.log.error).toHaveBeenCalledWith({
      event: "startup.migration",
      state: "exhausted",
      reason: "migration_failed",
      action: "check_migrations",
      impact: "migration_blocked",
      // #1151 A4-R1: some bounded word for what failed, never the driver's
      // own message (asserted below) -- `readAppliedMigrationHashes` is not
      // mocked on this suite's `@/db/migration-integrity`, so this is the
      // helper's own fallback, exactly as a dead connection would hit too.
      detail: "migration failed, sqlstate unknown",
    });
    expect(JSON.stringify(mocks.log.error.mock.calls)).not.toContain("private SQL detail");
  });

  it("says what failed when the outcome bookkeeping fails, not just that it did (#1288)", async () => {
    const { registerNode } = await import("./boot");
    class OutcomeTableError extends Error {
      code = "42P01";
    }
    mocks.ensureMigrationRunsTable.mockRejectedValueOnce(new OutcomeTableError("relation missing"));
    mocks.recordMigrationOutcome.mockRejectedValueOnce(new TypeError("write failed"));

    await registerNode();

    const lines = mocks.renderedText.filter((line) => line.includes("impact=none"));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('detail="error_class=OutcomeTableError code=42P01"');
    expect(lines[1]).toContain('detail="error_class=TypeError"');
  });

  it("names the class when recording a failed run also fails (#1288)", async () => {
    const { registerNode } = await import("./boot");
    mocks.migrate.mockRejectedValueOnce(new Error("migration broke"));
    mocks.recordMigrationOutcome.mockRejectedValueOnce(new RangeError("write failed"));

    await expect(registerNode()).rejects.toThrow("migration_failed");

    expect(mocks.renderedText.some((line) => line.includes('impact=none') && line.includes('detail="error_class=RangeError"'))).toBe(true);
  });

  it("does not log a bookkeeping error's message when it carries a connection string (#1288)", async () => {
    const { registerNode } = await import("./boot");
    const url = "postgres://orbit:hunter2@db.internal:5432/orbit";
    mocks.ensureMigrationRunsTable.mockRejectedValueOnce(new Error(`connect failed for ${url}`));

    await registerNode();

    const rendered = [...mocks.renderedText, ...mocks.renderedJson].join("\n");
    expect(rendered).not.toContain("hunter2");
    expect(rendered).not.toContain("postgres://");
    expect(mocks.renderedText.some((line) => line.includes('detail="error_class=Error"'))).toBe(true);
  });

  it("names which migration and its sqlstate when the journal can say so (#1151 A4-R1)", async () => {
    const { registerNode } = await import("./boot");
    const failure = Object.assign(new Error("duplicate key value violates unique constraint \"users_email_key\""), {
      code: "23505",
    });
    mocks.migrate.mockRejectedValueOnce(failure);
    // The journal shows two migrations applied; the third -- the one
    // migrate() was presumably mid-way through -- is what the operator
    // needs named.
    mocks.readAppliedMigrationHashes.mockResolvedValueOnce(["hash-a", "hash-b"]);
    mocks.readExpectedMigrationHashes.mockResolvedValueOnce([
      { tag: "0001_a", hash: "hash-a" },
      { tag: "0002_b", hash: "hash-b" },
      { tag: "0003_c", hash: "hash-c" },
    ]);

    await expect(registerNode()).rejects.toThrow("migration_failed");

    expect(mocks.log.error).toHaveBeenCalledWith({
      event: "startup.migration",
      state: "exhausted",
      reason: "migration_failed",
      action: "check_migrations",
      impact: "migration_blocked",
      detail: "migration 0003_c failed, sqlstate 23505",
    });
    // Never the raw constraint-violation message or the email it names.
    expect(JSON.stringify(mocks.log.error.mock.calls)).not.toContain("users_email_key");
  });

  it("still runs and completes migrate() when ensuring the outcome table fails, without masking success", async () => {
    const { registerNode } = await import("./boot");
    mocks.ensureMigrationRunsTable.mockRejectedValueOnce(new Error("permission denied for schema drizzle"));

    await expect(registerNode()).resolves.toBeUndefined();

    expect(mocks.migrate).toHaveBeenCalledTimes(1);
    expect(mocks.workerCalls).toContain("document");
    expect(JSON.stringify(mocks.log.error.mock.calls) + JSON.stringify(mocks.log.warn.mock.calls))
      .not.toContain("permission denied for schema drizzle");
  });

  it("still exits with the original migration_failed error when recording the outcome row itself fails", async () => {
    const { registerNode } = await import("./boot");
    mocks.migrate.mockRejectedValueOnce(new Error("private SQL detail"));
    mocks.recordMigrationOutcome.mockRejectedValueOnce(new Error("connection refused at 10.0.0.5"));

    await expect(registerNode()).rejects.toThrow("migration_failed");

    expect(mocks.log.error).toHaveBeenCalledWith({
      event: "startup.migration",
      state: "exhausted",
      reason: "migration_failed",
      action: "check_migrations",
      impact: "migration_blocked",
      detail: "migration failed, sqlstate unknown",
    });
    expect(JSON.stringify(mocks.log.error.mock.calls) + JSON.stringify(mocks.log.warn.mock.calls))
      .not.toContain("connection refused at 10.0.0.5");
    expect(JSON.stringify(mocks.log.error.mock.calls)).not.toContain("private SQL detail");
  });

  it("still starts workers when recording a succeeded outcome row fails", async () => {
    const { registerNode } = await import("./boot");
    mocks.recordMigrationOutcome.mockRejectedValueOnce(new Error("connection refused at 10.0.0.5"));

    await expect(registerNode()).resolves.toBeUndefined();

    expect(mocks.workerCalls).toContain("document");
    expect(JSON.stringify(mocks.log.error.mock.calls) + JSON.stringify(mocks.log.warn.mock.calls))
      .not.toContain("connection refused at 10.0.0.5");
  });

  /*
   * The boot phase (#869): `GET /api/auth/availability`'s `phase` field is
   * this flag read straight through, which is what lets the sign-in door
   * stop inferring boot from a content-free `degraded` readiness answer.
   * `vi.resetModules()` in the outer `beforeEach` gives every test in this
   * file a fresh module instance, so `getBootPhase()` starting at
   * "starting" here is the same fresh-process guarantee a real server gets.
   */
  it("starts at \"starting\" and flips to \"running\" only once registerNode's full sequence completes", async () => {
    const { registerNode, getBootPhase } = await import("./boot");
    expect(getBootPhase()).toBe("starting");

    await registerNode();

    expect(getBootPhase()).toBe("running");
  });

  it("leaves the boot phase at \"starting\" when registerNode fails closed (the process exits instead, #717)", async () => {
    mocks.validateStartupConfiguration.mockImplementation(() => { throw new Error("private configuration value"); });
    const { registerNode, getBootPhase } = await import("./boot");

    await expect(registerNode()).rejects.toThrow("configuration_invalid");

    expect(getBootPhase()).toBe("starting");
  });

  /*
   * #1405: no usable encryption key puts Orbit into maintenance. Boot takes
   * the verdict once, after the database is migrated and any half-done import
   * is rolled back and before a single worker starts; with no key it starts
   * only the scheduled-maintenance worker (which needs none), tells the
   * operator in the log, and sends the alert once the server is answering.
   * The real key-state module runs here against a stand-in database and
   * settings, so what is asserted is what its verdict really does to boot.
   */
  describe("no usable encryption key (#1405)", () => {
    const KEK_HEX = "ab".repeat(32);
    const STORED_ID = "0123456789abcdef01234567";
    const lineFor = (event: string) => mocks.renderedText.filter((line) => line.includes(event));
    beforeEach(() => {
      /* an earlier test in this file leaves a mail problem recorded */
      mocks.getConfigurationProblems.mockReturnValue([]);
    });

    it("takes the verdict after migrations and the import rollback, and before any worker, while the phase is still starting", async () => {
      mocks.rollBackUnfinishedPortableImports.mockImplementation(async () => { mocks.workerCalls.push("rollback"); });
      const boot = await import("./boot");
      let phaseAtProbe: string | undefined;
      const callsAtProbe: string[] = [];
      const original = mocks.workerCalls.push.bind(mocks.workerCalls);
      mocks.workerCalls.push = (...items: string[]) => {
        if (items[0] === "key-probe") {
          phaseAtProbe = boot.getBootPhase();
          callsAtProbe.push(...mocks.workerCalls);
        }
        return original(...items);
      };

      await boot.registerNode();

      expect(callsAtProbe).toEqual(["configuration", "auth", "precheck", "ensure-outcome-table", "migrate", "record-outcome", "postcheck", "rollback"]);
      expect(phaseAtProbe).toBe("starting");
      expect(boot.getBootPhase()).toBe("running");
      expect(mocks.workerCalls.indexOf("key-probe")).toBeLessThan(mocks.workerCalls.indexOf("notification"));
    });

    it("holds the verdict in the process, as unusable, so every gate can read it without asking again", async () => {
      mocks.keyProblem = "missing";
      const { registerNode } = await import("./boot");
      const { getKeyState } = await import("./key-state");

      await registerNode();

      expect(getKeyState()).toMatchObject({ verdict: "unusable", reason: "missing" });
    });

    it("starts only the scheduled-maintenance worker, and says once that the others were held back", async () => {
      mocks.keyProblem = "missing";
      const { registerNode } = await import("./boot");

      await registerNode();

      expect(mocks.workerCalls.filter((call) => ["notification", "document", "imap", "receipt"].includes(call))).toEqual([]);
      expect(mocks.otherStarts).toEqual(["maintenance"]);
      const held = mocks.log.warn.mock.calls.filter(([entry]) =>
        entry.event === "application.startup" && entry.state === "blocked" && entry.reason === "key_unavailable");
      expect(held).toHaveLength(1);
      expect(held[0][0]).toMatchObject({
        action: "check_configuration",
        impact: "application_unavailable",
      });
    });

    it("starts every worker when the key is usable (nothing about the normal start changed)", async () => {
      const { registerNode } = await import("./boot");

      await registerNode();

      expect(mocks.workerCalls.filter((call) => ["notification", "document", "imap", "receipt"].includes(call)))
        .toEqual(["notification", "document", "imap", "receipt"]);
      expect(mocks.otherStarts).toEqual(["maintenance"]);
      expect(mocks.log.warn.mock.calls.filter(([entry]) => entry.reason === "key_unavailable")).toEqual([]);
    });

    it("says once, naming the key, that the SMTP_* lines could not be copied while the key is unusable (#1629)", async () => {
      mocks.keyProblem = "missing";
      mocks.importSending.mockResolvedValue("key_unavailable");
      vi.stubEnv("SMTP_HOST", "smtp.legacy.example");
      vi.stubEnv("SMTP_USER", "orbit@legacy.example");
      vi.stubEnv("SMTP_PASSWORD", "fake-legacy-pass");
      const { registerNode } = await import("./boot");

      await registerNode();

      const lines = mocks.log.warn.mock.calls.filter(([entry]) => entry.event === "delivery.smtp");
      expect(lines, "expected one warning about the SMTP_* import").toHaveLength(1);
      expect(JSON.stringify(lines[0][0])).toMatch(/key_unavailable/u);
      expect(JSON.stringify(mocks.log.warn.mock.calls)).not.toContain("fake-legacy-pass");
    });

    it("says once, naming why, that an unusable SMTP_* set could not be copied (#1629)", async () => {
      mocks.importSending.mockResolvedValue("lines_unusable");
      const { registerNode } = await import("./boot");

      await registerNode();

      const lines = mocks.log.warn.mock.calls.filter(([entry]) => entry.event === "delivery.smtp");
      expect(lines, "expected one warning about the SMTP_* import").toHaveLength(1);
      expect(JSON.stringify(lines[0][0])).toMatch(/unusable/iu);
    });

    it("sends the alert once, only after the phase has flipped to running, with the verdict", async () => {
      mocks.keyProblem = "missing";
      const boot = await import("./boot");
      let phaseAtSend: string | undefined;
      mocks.sendKeyAlert.mockImplementation(async () => { phaseAtSend = boot.getBootPhase(); });

      await boot.registerNode();
      await until("waiting for mocks.sendKeyAlert).toHaveBeenCalledTimes(1)", holds(() => expect(mocks.sendKeyAlert).toHaveBeenCalledTimes(1)));

      expect(phaseAtSend).toBe("running");
      expect(mocks.sendKeyAlert).toHaveBeenCalledWith(expect.objectContaining({ verdict: "unusable", reason: "missing" }));
      expect(mocks.sendKeyRestoredNotice).not.toHaveBeenCalled();
    });

    it("does not fail the start because the alert could not be sent", async () => {
      mocks.keyProblem = "missing";
      mocks.sendKeyAlert.mockRejectedValue(new Error("smtp down at 10.0.0.5"));
      const boot = await import("./boot");

      await expect(boot.registerNode()).resolves.toBeUndefined();
      await until("waiting for mocks.sendKeyAlert).toHaveBeenCalledTimes(1)", holds(() => expect(mocks.sendKeyAlert).toHaveBeenCalledTimes(1)));

      expect(boot.getBootPhase()).toBe("running");
      expect(JSON.stringify(mocks.log.error.mock.calls) + JSON.stringify(mocks.log.warn.mock.calls)).not.toContain("10.0.0.5");
    });

    it("looks for a recovery notice, and sends no alert, when the key is usable", async () => {
      const { registerNode } = await import("./boot");

      await registerNode();
      await until("waiting for mocks.sendKeyRestoredNotice).toHaveBeenCalledTimes(1)", holds(() => expect(mocks.sendKeyRestoredNotice).toHaveBeenCalledTimes(1)));

      expect(mocks.sendKeyAlert).not.toHaveBeenCalled();
    });

    it("states the fault for a missing key in the log, once, without the key or any path", async () => {
      mocks.keyProblem = "missing";
      vi.stubEnv("DOCUMENT_KEK_FILE", "/run/secrets/orbit-kek-private-path");
      const { registerNode } = await import("./boot");

      await registerNode();

      const lines = lineFor("encryption.key");
      expect(lines.filter((line) => line.includes("state=blocked"))).toHaveLength(1);
      const line = lines.find((entry) => entry.includes("state=blocked")) ?? "";
      expect(line).toContain("ERROR");
      expect(line).toContain("reason=key_unavailable");
      expect(line).toContain("action=check_configuration");
      expect(line).toContain("impact=application_unavailable");
      expect(line).toContain("missing");
      expect(line).toContain("DOCUMENT_KEK");
      expect(line).toContain("restart");
      const everything = [...mocks.renderedText, ...mocks.renderedJson].join("\n");
      expect(everything).not.toContain(KEK_HEX);
      expect(everything).not.toContain("orbit-kek-private-path");
      const record = JSON.parse(mocks.renderedJson.find((entry) => entry.includes("encryption.key") && entry.includes("blocked")) ?? "{}");
      expect(record).toMatchObject({ event: "encryption.key", state: "blocked", reason: "key_unavailable" });
    });

    it("names both key ids in the log for a key that is not the database's, and still not the key", async () => {
      mocks.instanceKeyRows = [{
        keyId: STORED_ID, key_id: STORED_ID,
        wrappedDek: "wrapped", wrapped_dek: "wrapped", wrapIv: "iv", wrap_iv: "iv", wrapAuthTag: "tag", wrap_auth_tag: "tag",
      }];
      const { registerNode } = await import("./boot");
      const { getKeyState } = await import("./key-state");

      await registerNode();

      expect(getKeyState()).toMatchObject({ verdict: "unusable", reason: "mismatch", heldKeyId: mocks.config.keyId, storedKeyId: STORED_ID });
      const line = lineFor("encryption.key").find((entry) => entry.includes("state=blocked")) ?? "";
      expect(line).toContain(mocks.config.keyId);
      expect(line).toContain(STORED_ID);
      expect(line).toContain("reason=key_unavailable");
      expect(line).toContain("action=check_configuration");
      expect(line).toContain("impact=application_unavailable");
      expect([...mocks.renderedText, ...mocks.renderedJson].join("\n")).not.toContain(KEK_HEX);
    });

    it("points at the backup, not the configuration, when the held key's own row is damaged", async () => {
      mocks.instanceKeyRows = [{
        keyId: mocks.config.keyId, key_id: mocks.config.keyId,
        wrappedDek: "wrapped", wrapped_dek: "wrapped", wrapIv: "iv", wrap_iv: "iv", wrapAuthTag: "tag", wrap_auth_tag: "tag",
      }];
      mocks.unwrapMetadataKey.mockImplementation(() => { throw new Error("Unsupported state or unable to authenticate data"); });
      const { registerNode } = await import("./boot");

      await registerNode();

      const line = lineFor("encryption.key").find((entry) => entry.includes("state=blocked")) ?? "";
      expect(line).toContain("action=restore_backup");
      expect(line).toContain("reason=key_unavailable");
    });

    it("says which key it holds when the key is usable, and nothing is blocked", async () => {
      const { registerNode } = await import("./boot");

      await registerNode();

      const lines = lineFor("encryption.key");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("state=ready");
      expect(lines[0]).toContain("action=none");
      expect(lines[0]).toContain(mocks.config.keyId);
      expect(lines[0]).not.toContain("ERROR");
      expect([...mocks.renderedText, ...mocks.renderedJson].join("\n")).not.toContain(KEK_HEX);
    });
  });
});

describe("scanner readiness diagnostics", () => {
  let reportAuthConfigurationReadinessNode: () => Promise<void>;
  let reportScannerReadinessNode: () => Promise<void>;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    mocks.config.scanMode = "required";
    resetAuthObservabilityForTests();
    vi.resetModules();

    const nodeModule = await import("./boot");
    reportAuthConfigurationReadinessNode = nodeModule.reportAuthConfigurationReadiness;
    reportScannerReadinessNode = nodeModule.reportScannerReadiness;
  });

  afterEach(() => {
    vi.useRealTimers();
    resetAuthObservabilityForTests();
  });

  it("reports ready authentication configuration without delaying startup", async () => {
    mocks.getAuthConfig.mockReturnValue({});

    await expect(reportAuthConfigurationReadinessNode()).resolves.toBeUndefined();

    expect(mocks.log.info).toHaveBeenCalledWith({ event: "auth.configuration", state: "ready" });
    expect(mocks.log.info).toHaveBeenCalledTimes(1);
    expect(mocks.log.error).not.toHaveBeenCalled();
  });

  it("reports invalid authentication configuration without throwing or exposing validation details", async () => {
    const secret = "startup-client-secret-sentinel";
    mocks.getAuthConfig.mockImplementation(() => {
      throw new Error(`OIDC_CLIENT_SECRET ${secret} failed validation`);
    });

    await expect(reportAuthConfigurationReadinessNode()).resolves.toBeUndefined();

    expect(mocks.log.error).toHaveBeenCalledWith({
      event: "auth.configuration",
      state: "invalid",
      reason: "configuration_invalid",
      action: "check_configuration",
      impact: "sign_in_blocked",
    });
    expect(mocks.log.error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mocks.log.error.mock.calls)).not.toContain(secret);
  });

  it("reports readiness without disclosing scanner connection details", async () => {
    mocks.pingClamAv.mockResolvedValue(true);

    await reportScannerReadinessNode();

    expect(mocks.log.info).toHaveBeenCalledWith({ event: "document.scanner", state: "ready", action: "none" });
    expect(JSON.stringify(mocks.log.info.mock.calls)).not.toContain(mocks.config.clamAv.host);
    expect(JSON.stringify(mocks.log.info.mock.calls)).not.toContain(String(mocks.config.clamAv.port));
  });

  it("reports a failed first ping as starting and temporarily blocks uploads", async () => {
    mocks.pingClamAv.mockResolvedValueOnce(false).mockResolvedValueOnce(true);

    await reportScannerReadinessNode();

    expect(mocks.log.info).toHaveBeenCalledWith({
      event: "document.scanner",
      state: "starting",
      reason: "dependency_unavailable",
      action: "check_scanner",
      impact: "document_upload_blocked",
    });
    expect(mocks.log.error).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(5_000);

    expect(mocks.pingClamAv).toHaveBeenCalledTimes(2);
    expect(mocks.log.info).toHaveBeenCalledWith({ event: "document.scanner", state: "recovered", action: "none" });
    expect(JSON.stringify(mocks.log.info.mock.calls)).not.toContain(mocks.config.clamAv.host);
    expect(JSON.stringify(mocks.log.info.mock.calls)).not.toContain(String(mocks.config.clamAv.port));
  });

  it("reports unreachable only after the bounded startup window is exhausted", async () => {
    mocks.pingClamAv.mockResolvedValue(false);

    await reportScannerReadinessNode();

    expect(mocks.log.info).toHaveBeenCalledWith({
      event: "document.scanner",
      state: "starting",
      reason: "dependency_unavailable",
      action: "check_scanner",
      impact: "document_upload_blocked",
    });

    await vi.advanceTimersByTimeAsync(180_000);

    expect(mocks.log.error).toHaveBeenCalledWith({
      event: "document.scanner",
      state: "exhausted",
      reason: "scanner_unavailable",
      action: "check_scanner",
      impact: "document_upload_blocked",
    });
    expect(mocks.log.error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mocks.log.error.mock.calls)).not.toContain(mocks.config.clamAv.host);
    expect(JSON.stringify(mocks.log.error.mock.calls)).not.toContain(String(mocks.config.clamAv.port));
  });

  it("treats a thrown ping as a temporary startup failure", async () => {
    mocks.pingClamAv.mockRejectedValueOnce(new Error("private scanner details")).mockResolvedValueOnce(true);

    await reportScannerReadinessNode();

    expect(mocks.log.info).toHaveBeenCalledWith({
      event: "document.scanner",
      state: "starting",
      reason: "dependency_unavailable",
      action: "check_scanner",
      impact: "document_upload_blocked",
    });
    expect(mocks.log.error).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(5_000);

    expect(mocks.log.info).toHaveBeenCalledWith({ event: "document.scanner", state: "recovered", action: "none" });
  });

  it("does not probe a scanner when scanning is disabled", async () => {
    mocks.config.scanMode = "disabled";

    await reportScannerReadinessNode();

    expect(mocks.pingClamAv).not.toHaveBeenCalled();
  });

  // #1170: scanning off is allowed, but the operator is told once, at warn,
  // how to turn it back on.
  it("logs exactly one warning with the remedy when scanning is disabled (#1170)", async () => {
    mocks.config.scanMode = "disabled";

    await reportScannerReadinessNode();

    const scannerWarnings = mocks.log.warn.mock.calls.filter(([entry]) => entry?.event === "document.scanner");
    expect(scannerWarnings).toHaveLength(1);
    expect(scannerWarnings[0][0]).toMatchObject({
      event: "document.scanner",
      state: "disabled",
      reason: "scan_mode_disabled",
      action: "enable_scanner",
      setting: "documents",
      detail: operationalDetail`virus scanning is off by choice; recommended: scripts/configure.sh --set-scanner on`,
    });
    expect(mocks.log.info.mock.calls.filter(([entry]) => entry?.event === "document.scanner")).toEqual([]);
  });

  it("logs no scanner warning when scanning is required and the scanner is ready (#1170)", async () => {
    mocks.config.scanMode = "required";
    mocks.pingClamAv.mockResolvedValue(true);

    await reportScannerReadinessNode();

    expect(mocks.log.warn.mock.calls.filter(([entry]) => entry?.event === "document.scanner")).toEqual([]);
    expect(mocks.log.info).toHaveBeenCalledWith({ event: "document.scanner", state: "ready", action: "none" });
  });
});

describe("kek rotation visibility at startup (#956)", () => {
  let reportKekRotationInProgressNode: () => Promise<void>;

  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.renderedText.length = 0;
    mocks.renderedJson.length = 0;
    mocks.config.nextKeyId = null;
    mocks.recordRotationStarted.mockReset();
    resetAuthObservabilityForTests();
    vi.resetModules();

    const nodeModule = await import("./boot");
    reportKekRotationInProgressNode = nodeModule.reportKekRotationInProgress;
  });

  afterEach(() => {
    mocks.config.nextKeyId = null;
  });

  it("says nothing when no second key is loaded", async () => {
    await expect(reportKekRotationInProgressNode()).resolves.toBeUndefined();

    expect(mocks.recordRotationStarted).not.toHaveBeenCalled();
    expect(mocks.log.warn).not.toHaveBeenCalled();
    expect(mocks.log.info).not.toHaveBeenCalled();
  });

  it("records the start once and warns with how long the rotation has been open", async () => {
    mocks.config.nextKeyId = "incoming-next-key-id";
    // eslint-disable-next-line no-restricted-syntax -- makes data: a timestamp this far in the past, not a measurement of time passing
    const startedAt = new Date(Date.now() - 3 * 60 * 60 * 1_000);
    mocks.recordRotationStarted.mockResolvedValue({
      startedAt,
      previousKeyId: "live-current-key-id",
      nextKeyId: "incoming-next-key-id",
    });

    await expect(reportKekRotationInProgressNode()).resolves.toBeUndefined();

    expect(mocks.recordRotationStarted).toHaveBeenCalledWith({
      previousKeyId: "live-current-key-id",
      nextKeyId: "incoming-next-key-id",
    });
    expect(mocks.log.warn).toHaveBeenCalledWith(expect.objectContaining({
      event: "document.kek_rotation",
      state: "starting",
      action: "inspect_admin_diagnostics",
      impact: "none",
      durationMs: expect.any(Number),
    }));
    const [event] = mocks.log.warn.mock.calls[0] as [{ durationMs: number }];
    expect(event.durationMs).toBeGreaterThanOrEqual(3 * 60 * 60 * 1_000);
    /* What the operator actually sees names both keys and the remedy. */
    const rendered = mocks.renderedText.join("\n");
    expect(rendered).toContain("rotation in progress from key live-current-key-id to incoming-next-key-id");
    expect(rendered).toContain("finish the rewrap and remove DOCUMENT_KEK_NEXT");
  });

  it("still warns, without a duration, when the started row cannot be written", async () => {
    mocks.config.nextKeyId = "incoming-next-key-id";
    mocks.recordRotationStarted.mockRejectedValue(new Error("database unavailable"));

    await expect(reportKekRotationInProgressNode()).resolves.toBeUndefined();

    expect(mocks.log.warn).toHaveBeenCalledWith({
      event: "document.kek_rotation",
      state: "degraded",
      reason: "unexpected_failure",
      action: "inspect_admin_diagnostics",
      impact: "none",
    });
    const inProgress = (mocks.log.warn.mock.calls as Array<[{ state: string; durationMs?: number }]>)
      .map(([event]) => event)
      .find((event) => event.state === "starting");
    expect(inProgress).toBeDefined();
    expect(inProgress?.durationMs).toBeUndefined();
    expect(mocks.renderedText.join("\n")).toContain("rotation in progress from key live-current-key-id");
  });

  it("stays silent when document configuration itself is invalid — that path has its own reporting", async () => {
    /* Scoped to this test's fresh module registry rather than a shared
       mutable flag, so an earlier test's still-in-flight startup probe can
       never observe a throwing config and log noise into someone else's
       assertions. */
    vi.resetModules();
    vi.doMock("@/server/documents/config", () => ({
      getDocumentConfig: () => { throw new Error("document configuration invalid"); },
    }));
    try {
      const { reportKekRotationInProgress } = await import("./boot");
      await expect(reportKekRotationInProgress()).resolves.toBeUndefined();

      expect(mocks.recordRotationStarted).not.toHaveBeenCalled();
      expect(mocks.log.warn).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock("@/server/documents/config");
    }
  });
});

/* #1450 (Orbit ruling, 2026-11-17): the claim notice waits for the start-up
   reports on a condition, with a time limit. It goes ahead as soon as every
   report has logged its lines; 10 s is only the upper bound for a hung one. */
describe("start-up reports wait (#1450)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("goes ahead as soon as every report has settled, long before the limit", async () => {
    vi.useFakeTimers();
    const { settleWithin } = await import("@/server/boot");
    let done = false;
    // eslint-disable-next-line no-restricted-syntax -- a fake-clock timer: the test advances the clock; nothing waits on real time
    const slow = new Promise<void>((resolve) => setTimeout(resolve, 200));
    void settleWithin([Promise.resolve(), slow], 10_000).then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(199);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
  });

  it("gives up on a hung report after the 10 s limit, and never rejects", async () => {
    vi.useFakeTimers();
    const { settleWithin, STARTUP_REPORTS_WAIT_MS } = await import("@/server/boot");
    expect(STARTUP_REPORTS_WAIT_MS).toBe(10_000);
    let done = false;
    void settleWithin([new Promise<void>(() => {}), Promise.reject(new Error("report failed"))], STARTUP_REPORTS_WAIT_MS).then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
  });
});
