import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

/*
 * #1774 (ADR-0047): the export job's worker seam, with the database, the
 * archive slot, the job runner and the outbound mail replaced. Each statement
 * the seam sends is rendered to SQL and recognised by what it does, so the
 * tests read the job's life as the worker drives it: nothing due, the slot not
 * coming (deferred, no attempt counted), a claim run to completion (one ready
 * notice), a failed or crashed job (no notice, the slot always released), the
 * boot requeue (never the job this process is writing; once per process,
 * tried again after a failure) and the loop (one per process, woken by
 * `notifyExportWorker`). No clock: the loop's idle sleep is far beyond the
 * test, and each pass is awaited through the statements it sends.
 */

type Statement = { text: string; params: unknown[] };

const mocks = vi.hoisted(() => ({
  statements: [] as Array<{ text: string; params: unknown[] }>,
  dueIds: [] as Array<string | undefined>,
  claimed: [] as unknown[],
  executeError: null as Error | null,
  onStatement: [] as Array<(statement: { text: string; params: unknown[] }) => void>,
  userRows: [] as Array<{ emailEnc: unknown }>,
  slot: { result: "granted" as "granted" | "timeout", releases: 0, waits: 0 },
  runJob: vi.fn(),
  sendBoundedMail: vi.fn(),
  cipher: { locked: false, address: "member@example.test" as string | null },
  logWarn: vi.fn(),
  logError: vi.fn(),
}));

const dialect = new PgDialect();

function kind(statement: Statement): "due" | "claim" | "defer" | "requeue" | "sweep-keys" | "sweep-rows" | "other" {
  const text = statement.text.replace(/\s+/g, " ");
  if (text.includes("for update of job skip locked")) return "claim";
  if (text.startsWith(" select job.id from portable_archive_exports")) return "due";
  if (text.includes("set status = 'retry'")) return "defer";
  if (text.includes("where status = 'processing'")) return "requeue";
  if (text.includes("set salt = null")) return "sweep-keys";
  if (text.includes("delete from portable_archive_exports")) return "sweep-rows";
  return "other";
}

vi.mock("@/db", () => {
  const select = () => {
    const builder: Record<string, unknown> & PromiseLike<unknown[]> = {
      from: () => builder,
      where: () => builder,
      limit: () => builder,
      then: (onFulfilled: (rows: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) =>
        Promise.resolve(mocks.userRows).then(onFulfilled, onRejected),
    } as never;
    return builder;
  };
  return {
    getDb: () => ({
      select,
      async execute(query: SQL) {
        const rendered = dialect.sqlToQuery(query);
        const statement = { text: rendered.sql, params: rendered.params };
        mocks.statements.push(statement);
        for (const listener of mocks.onStatement) listener(statement);
        if (mocks.executeError) throw mocks.executeError;
        switch (kind(statement)) {
          case "due": {
            const id = mocks.dueIds.shift();
            return id === undefined ? [] : [{ id }];
          }
          case "claim": {
            const row = mocks.claimed.shift();
            return row === undefined ? [] : [row];
          }
          default:
            return [];
        }
      },
    }),
  };
});

vi.mock("@/server/archive-slot", () => ({
  awaitArchiveSlot: async () => {
    mocks.slot.waits += 1;
    if (mocks.slot.result === "timeout") return null;
    return { release: () => { mocks.slot.releases += 1; } };
  },
}));

vi.mock("@/server/portable-archive-repository", () => ({
  EXPORT_MAX_ATTEMPTS: 3,
  EXPORT_KEY_RETENTION: { queryChunks: [] },
  runPortableArchiveExportJob: mocks.runJob,
}));

vi.mock("@/server/invitations/send", async (importActual) => ({
  ...(await importActual<typeof import("@/server/invitations/send")>()),
  sendBoundedMail: mocks.sendBoundedMail,
}));

vi.mock("@/server/metadata/fields", () => ({
  openInstanceMetadataReader: async () => ({
    locked: mocks.cipher.locked,
    text: () => ({ value: mocks.cipher.address }),
  }),
}));

vi.mock("@/lib/logger", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/logger")>()),
  log: { info: vi.fn(), warn: mocks.logWarn, error: mocks.logError, debug: vi.fn() },
}));

const exportJobs = await import("@/server/document-maintenance/export-jobs");

const HOUSEHOLD = "6d1f4a8e-0c37-4b8f-9a51-2f0e7c9b1a01";
const JOB = "0b5e1c2d-3f4a-4b6c-8d7e-9f0a1b2c3d4e";
const OTHER_JOB = "1c6f2d3e-4a5b-4c7d-9e8f-0a1b2c3d4e5f";
const REQUESTER = "2d7a3e4f-5b6c-4d8e-8f9a-1b2c3d4e5f60";

function claimedJob(id = JOB) {
  return {
    id, householdId: HOUSEHOLD, requestedByUserId: REQUESTER, includeDocuments: true, attempts: 1,
    leaseToken: "lease-1", salt: Buffer.alloc(16, 1), keyWrapped: null, keyId: "k1",
  };
}

function kinds(): string[] {
  return mocks.statements.map(kind);
}

const state = globalThis as typeof globalThis & {
  __orbitExportWorkerStarted?: boolean;
  __orbitExportWorkerWake?: () => void;
  __orbitExportsInFlight?: Set<string>;
  __orbitExportsBootRequeue?: Promise<void>;
};

function resetProcessState() {
  delete state.__orbitExportWorkerStarted;
  delete state.__orbitExportWorkerWake;
  delete state.__orbitExportsInFlight;
  delete state.__orbitExportsBootRequeue;
}

const savedAppUrl = process.env.APP_URL;

beforeEach(() => {
  resetProcessState();
  mocks.statements.length = 0;
  mocks.dueIds.length = 0;
  mocks.claimed.length = 0;
  mocks.onStatement.length = 0;
  mocks.executeError = null;
  mocks.userRows = [{ emailEnc: { ciphertext: "sealed" } }];
  mocks.slot.result = "granted";
  mocks.slot.releases = 0;
  mocks.slot.waits = 0;
  mocks.cipher.locked = false;
  mocks.cipher.address = "member@example.test";
  mocks.runJob.mockReset();
  mocks.sendBoundedMail.mockReset();
  mocks.sendBoundedMail.mockResolvedValue({ sentAt: new Date(0), sendError: null, mayHaveReached: true });
  mocks.logWarn.mockReset();
  mocks.logError.mockReset();
  process.env.APP_URL = "https://orbit.example.test";
});

afterEach(() => {
  // Stop any loop a test started from claiming again: it sleeps until woken.
  delete state.__orbitExportWorkerWake;
  if (savedAppUrl === undefined) delete process.env.APP_URL;
  else process.env.APP_URL = savedAppUrl;
});

describe("runExportWorkerOnce (#1774 export job pass)", () => {
  it("takes nothing and waits for no slot when no export is due", async () => {
    await expect(exportJobs.runExportWorkerOnce()).resolves.toBe(0);
    expect(kinds()).toEqual(["due"]);
    expect(mocks.slot.waits).toBe(0);
    expect(mocks.runJob).not.toHaveBeenCalled();
  });

  it("puts a due export back a minute, without claiming it or counting an attempt, when the archive slot does not come", async () => {
    mocks.dueIds.push(JOB);
    mocks.slot.result = "timeout";

    await expect(exportJobs.runExportWorkerOnce()).resolves.toBe(0);

    expect(kinds()).toEqual(["due", "defer"]);
    const defer = mocks.statements[1];
    // The deferral names the due job, a minute out; no claim ran, so attempts stand.
    expect(defer.params).toContain(JOB);
    expect(defer.params).toContain("60 seconds");
    expect(defer.text).not.toMatch(/attempts/);
    expect(mocks.runJob).not.toHaveBeenCalled();
  });

  it("runs a claimed export to completion, releases the slot and sends one ready notice linking only to the household", async () => {
    mocks.dueIds.push(JOB);
    mocks.claimed.push(claimedJob());
    mocks.runJob.mockResolvedValue({ status: "completed", archiveId: "archive-1" });

    await expect(exportJobs.runExportWorkerOnce()).resolves.toBe(1);

    expect(kinds()).toEqual(["due", "claim"]);
    expect(mocks.runJob).toHaveBeenCalledWith(expect.objectContaining({ id: JOB, householdId: HOUSEHOLD }));
    expect(mocks.slot.releases).toBe(1);
    expect(mocks.sendBoundedMail).toHaveBeenCalledTimes(1);
    const [address, message] = mocks.sendBoundedMail.mock.calls[0];
    expect(address).toBe("member@example.test");
    expect(message.subject).toBe("Your Orbit export is ready");
    expect(message.text).toContain(`https://orbit.example.test/household/${HOUSEHOLD}`);
    // No download link and nothing that names the archive.
    expect(message.text).not.toContain("/api/");
    expect(message.text).not.toContain("archive-1");
  });

  it("sends no notice when the job fails or goes back to retry, and still releases the slot", async () => {
    for (const status of ["failed", "retry", "lease_lost"] as const) {
      mocks.dueIds.push(JOB);
      mocks.claimed.push(claimedJob());
      mocks.runJob.mockResolvedValueOnce({ status });
      await expect(exportJobs.runExportWorkerOnce()).resolves.toBe(1);
    }
    expect(mocks.slot.releases).toBe(3);
    expect(mocks.sendBoundedMail).not.toHaveBeenCalled();
  });

  it("releases the slot and takes nothing when another worker claimed the job first", async () => {
    mocks.dueIds.push(JOB);

    await expect(exportJobs.runExportWorkerOnce()).resolves.toBe(0);

    expect(kinds()).toEqual(["due", "claim"]);
    expect(mocks.slot.releases).toBe(1);
    expect(mocks.runJob).not.toHaveBeenCalled();
  });

  it("rethrows a crash, releases the slot, and leaves the job requeueable once this process stops writing it", async () => {
    mocks.dueIds.push(JOB);
    mocks.claimed.push(claimedJob());
    const crash = new Error("the export process died");
    mocks.runJob.mockRejectedValue(crash);

    await expect(exportJobs.runExportWorkerOnce()).rejects.toBe(crash);
    expect(mocks.slot.releases).toBe(1);
    expect(mocks.sendBoundedMail).not.toHaveBeenCalled();

    mocks.statements.length = 0;
    await exportJobs.requeueInterruptedExports();
    // No job is in flight any more: every processing row is requeued.
    expect(mocks.statements[0].params).not.toContain(JOB);
    expect(mocks.statements[0].text).not.toMatch(/not in/);
  });
});

describe("the export-ready notice (owner answer 102)", () => {
  async function completeOne() {
    mocks.dueIds.push(JOB);
    mocks.claimed.push(claimedJob());
    mocks.runJob.mockResolvedValue({ status: "completed", archiveId: "archive-1" });
    return exportJobs.runExportWorkerOnce();
  }

  it("sends nothing when the member has no address on file", async () => {
    mocks.userRows = [{ emailEnc: null }];
    await expect(completeOne()).resolves.toBe(1);
    expect(mocks.sendBoundedMail).not.toHaveBeenCalled();
  });

  it("sends nothing while the instance metadata key is locked", async () => {
    mocks.cipher.locked = true;
    await expect(completeOne()).resolves.toBe(1);
    expect(mocks.sendBoundedMail).not.toHaveBeenCalled();
  });

  it("sends nothing when the stored address reads back empty", async () => {
    mocks.cipher.address = null;
    await expect(completeOne()).resolves.toBe(1);
    expect(mocks.sendBoundedMail).not.toHaveBeenCalled();
  });

  it("logs a refused send as delayed mail and does not fail the finished job", async () => {
    mocks.sendBoundedMail.mockResolvedValue({ sentAt: null, sendError: "smtp_rejected", mayHaveReached: false });
    await expect(completeOne()).resolves.toBe(1);
    expect(mocks.logWarn).toHaveBeenCalledWith(expect.objectContaining({ reason: "smtp_rejected", impact: "mail_delivery_delayed" }));
  });

  it("reports an unknown send error as an unexpected failure", async () => {
    mocks.sendBoundedMail.mockResolvedValue({ sentAt: null, sendError: "unknown", mayHaveReached: true });
    await expect(completeOne()).resolves.toBe(1);
    expect(mocks.logWarn).toHaveBeenCalledWith(expect.objectContaining({ reason: "unexpected_failure", action: "check_provider" }));
  });

  it("swallows a mail path that throws (no APP_URL): the job still counts as done", async () => {
    delete process.env.APP_URL;
    await expect(completeOne()).resolves.toBe(1);
    expect(mocks.sendBoundedMail).not.toHaveBeenCalled();
    expect(mocks.logWarn).toHaveBeenCalledWith(expect.objectContaining({ reason: "unexpected_failure", impact: "mail_delivery_delayed" }));
  });
});

describe("requeueInterruptedExports (a restart's dead jobs)", () => {
  it("requeues every processing row except the one this process is writing right now", async () => {
    mocks.dueIds.push(JOB);
    mocks.claimed.push(claimedJob());
    let requeueSeen: Statement | undefined;
    mocks.runJob.mockImplementation(async () => {
      await exportJobs.requeueInterruptedExports();
      requeueSeen = mocks.statements.find((statement) => kind(statement) === "requeue");
      return { status: "retry" };
    });

    await exportJobs.runExportWorkerOnce();

    expect(requeueSeen?.text).toMatch(/and id not in \(\$\d+::uuid\)/);
    expect(requeueSeen?.params).toContain(JOB);
    expect(requeueSeen?.params).not.toContain(OTHER_JOB);
  });

  it("ends a third interruption running as failed in the person's words, and requeues earlier ones due now", async () => {
    await exportJobs.requeueInterruptedExports();
    const [statement] = mocks.statements;
    expect(kind(statement)).toBe("requeue");
    expect(statement.params).toContain(3);
    expect(statement.params).toContain("Orbit restarted while writing this archive; try again");
    expect(statement.text).toMatch(/'failed'::document_job_status else 'retry'::document_job_status/);
  });
});

describe("requeueInterruptedExportsAtBoot (once per process)", () => {
  it("requeues once however many callers ask", async () => {
    await Promise.all([exportJobs.requeueInterruptedExportsAtBoot(), exportJobs.requeueInterruptedExportsAtBoot()]);
    await exportJobs.requeueInterruptedExportsAtBoot();
    expect(kinds()).toEqual(["requeue"]);
  });

  it("tries again for the next caller after a requeue that failed", async () => {
    mocks.executeError = new Error("database unavailable");
    await expect(exportJobs.requeueInterruptedExportsAtBoot()).rejects.toThrow("database unavailable");
    mocks.executeError = null;
    await expect(exportJobs.requeueInterruptedExportsAtBoot()).resolves.toBeUndefined();
    expect(kinds()).toEqual(["requeue", "requeue"]);
  });
});

describe("sweepPortableArchiveExports (retention)", () => {
  it("drops a failed job's key after its retention and deletes only finished jobs after a day", async () => {
    await exportJobs.sweepPortableArchiveExports();
    expect(kinds()).toEqual(["sweep-keys", "sweep-rows"]);
    const [keys, rows] = mocks.statements.map((statement) => statement.text.replace(/\s+/g, " "));
    expect(keys).toContain("where status = 'failed' and key_wrapped is not null");
    expect(rows).toContain("where status in ('completed', 'failed', 'cancelled') and updated_at <= now() - interval '24 hours'");
    expect(rows).not.toMatch(/pending|processing|retry/);
  });
});

describe("startExportWorker (the export loop)", () => {
  /** Resolves when the next statement of `wanted` kind is sent. */
  function next(wanted: string): Promise<Statement> {
    return new Promise((resolve) => {
      const listener = (statement: Statement) => {
        if (kind(statement) !== wanted) return;
        mocks.onStatement.splice(mocks.onStatement.indexOf(listener), 1);
        resolve(statement);
      };
      mocks.onStatement.push(listener);
    });
  }

  /** Lets the loop reach its idle sleep: settles the pending microtasks. */
  async function settle() {
    for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
  }

  it("requeues first, then looks for work, sleeps when idle, and wakes on notifyExportWorker", async () => {
    const firstLook = next("due");
    exportJobs.startExportWorker(1_000_000_000);
    await firstLook;
    await settle();
    expect(kinds()).toEqual(["requeue", "due"]);
    expect(state.__orbitExportWorkerWake).toBeTypeOf("function");

    const secondLook = next("due");
    exportJobs.notifyExportWorker();
    await secondLook;
    // The boot requeue is not repeated on later passes.
    expect(kinds()).toEqual(["requeue", "due", "due"]);
  });

  it("starts one loop per process", async () => {
    const firstLook = next("due");
    exportJobs.startExportWorker(1_000_000_000);
    exportJobs.startExportWorker(1_000_000_000);
    await firstLook;
    await settle();
    expect(kinds()).toEqual(["requeue", "due"]);
  });

  it("goes straight on to the next export after taking one, without sleeping", async () => {
    mocks.dueIds.push(JOB, OTHER_JOB);
    mocks.claimed.push(claimedJob(JOB), claimedJob(OTHER_JOB));
    mocks.runJob.mockResolvedValue({ status: "retry" });
    const thirdLook = (async () => { await next("due"); await next("due"); return next("due"); })();
    exportJobs.startExportWorker(1_000_000_000);
    await thirdLook;
    expect(mocks.runJob).toHaveBeenCalledTimes(2);
    expect(kinds()).toEqual(["requeue", "due", "claim", "due", "claim", "due"]);
  });

  it("logs a failed cycle without its cause and keeps the loop alive", async () => {
    mocks.executeError = new Error("connection refused to /var/run/secret-path");
    const failedRequeue = next("requeue");
    exportJobs.startExportWorker(1_000_000_000);
    await failedRequeue;
    await settle();
    expect(mocks.logError).toHaveBeenCalledWith({ event: "document.worker", state: "retrying", reason: "worker_cycle_failed", action: "inspect_admin_diagnostics", impact: "worker_degraded" });

    mocks.executeError = null;
    const retriedRequeue = next("requeue");
    exportJobs.notifyExportWorker();
    await retriedRequeue;
    await next("due");
  });

  it("notifyExportWorker is harmless where no loop was started", () => {
    expect(() => exportJobs.notifyExportWorker()).not.toThrow();
  });
});
