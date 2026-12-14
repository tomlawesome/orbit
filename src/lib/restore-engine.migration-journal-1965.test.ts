import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { CORRESPONDENCE_QUERIES, type CorrespondenceReports, RestoreEngineRefusal, preflightValidateBundle } from "./restore-engine";

// #1965: a backup made by a newer Orbit is refused at the restore preflight,
// not only at boot (src/db/migration-integrity.ts:102).
//
// SEAM CHOSEN BY THE TEST AUTHOR (the builder may rename, then edit this file):
//   - PreflightValidateBundleOptions.imageMigrationHashes: string[]  -- this
//     image's expected migration hashes, in order (injected by the caller).
//   - adapter.queryAppliedMigrations(database): string[]  -- the staged
//     database's applied journal hashes, in order. It throws, or returns
//     null, when the journal table is missing or unreadable.
// The check runs after the staged dump is restored, before any live step.

const STORAGE_KEY = "ab".repeat(32);
const DOCUMENT_ID = "11111111-1111-4111-8111-111111111111";
const IMAGE = ["h1", "h2", "h3"];

const NEWER_LINE =
  "preflight/migrations failed; this backup was made by a newer Orbit than this one. Update Orbit to the release that made the backup, or newer, then restore again. Nothing was changed.";
const MISMATCH_LINE =
  "preflight/migrations failed; this backup's database history doesn't match this Orbit's. Restore it with the Orbit release that made it. Nothing was changed.";
const UNREADABLE_LINE = "preflight/migrations failed; the backup's migration record couldn't be read. Nothing was changed.";

const sandboxes: string[] = [];
afterEach(() => {
  for (const sandbox of sandboxes.splice(0)) rmSync(sandbox, { recursive: true, force: true });
});

function stagedTree(): string {
  const root = mkdtempSync(join(tmpdir(), "orbit-migration-journal-1965-"));
  sandboxes.push(root);
  mkdirSync(join(root, "objects", STORAGE_KEY.slice(0, 2), STORAGE_KEY.slice(2, 4)), { recursive: true });
  writeFileSync(join(root, "objects", STORAGE_KEY.slice(0, 2), STORAGE_KEY.slice(2, 4), `${STORAGE_KEY}.bin`), "x".repeat(10));
  return root;
}

const healthyReports: CorrespondenceReports = {
  crypto: `${DOCUMENT_ID}|${STORAGE_KEY}|10|available\n`,
  visible: `${DOCUMENT_ID}|available|${STORAGE_KEY}|10\n`,
  attachments: "",
  staging: "",
  documentStaging: "",
  transientCount: "0\n",
};

type Journal = string[] | null | Error;

/** A fake adapter that records every call; any method outside the preflight's own set fails loudly. */
function fakeAdapter(journal: Journal) {
  const calls: string[] = [];
  const byQuery = new Map<string, keyof CorrespondenceReports>(Object.entries(CORRESPONDENCE_QUERIES).map(([name, query]) => [query, name as keyof CorrespondenceReports]));
  const adapter = {
    createStageDatabase: (name: string) => void calls.push(`create:${name}`),
    dropStageDatabase: (name: string) => void calls.push(`drop:${name}`),
    restoreDumpToDatabase: (name: string) => {
      calls.push(`restore:${name}`);
      return true;
    },
    queryAppliedMigrations: (name: string) => {
      calls.push(`journal:${name}`);
      if (journal instanceof Error) throw journal;
      return journal;
    },
    queryReport: (_name: string, query: string) => {
      const report = byQuery.get(query);
      if (!report) return ""; // a journal read routed through queryReport is the builder's choice; stay inert
      calls.push("correspondence");
      return healthyReports[report];
    },
  };
  const guarded = new Proxy(adapter, {
    get(target, prop) {
      if (prop in target) return (target as Record<string | symbol, unknown>)[prop];
      if (typeof prop === "symbol" || prop === "then") return undefined;
      return () => {
        calls.push(`UNEXPECTED:${String(prop)}`);
        throw new Error(`preflight touched ${String(prop)}`);
      };
    },
  });
  return { adapter: guarded as unknown as Parameters<typeof preflightValidateBundle>[0]["adapter"], calls };
}

function preflight(journal: Journal) {
  const fake = fakeAdapter(journal);
  const run = () =>
    preflightValidateBundle({
      adapter: fake.adapter,
      databaseDumpPath: "/unused",
      stagedDocumentsRoot: stagedTree(),
      stagingId: "1_2",
      imageMigrationHashes: IMAGE,
    } as Parameters<typeof preflightValidateBundle>[0]);
  return { ...fake, run };
}

function refusalOf(run: () => void): RestoreEngineRefusal {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(RestoreEngineRefusal);
    return error as RestoreEngineRefusal;
  }
  throw new Error("the preflight did not refuse");
}

function expectRefusedAndCleaned(journal: Journal, code: string, line: string) {
  const { run, calls } = preflight(journal);
  const refusal = refusalOf(run);
  expect(refusal.code).toBe(code);
  expect(refusal.message).toBe(line);
  expect(calls.filter((call) => call.startsWith("UNEXPECTED"))).toEqual([]);
  expect(calls).toContain("drop:orbit_restore_stage_1_2");
  expect(calls[calls.length - 1]).toBe("drop:orbit_restore_stage_1_2");
}

describe("preflight refuses a backup whose migrations the image cannot account for (#1965)", () => {
  it("newer backup: the image's list plus more entries -> backup-newer-than-orbit, exact line, stage dropped", () => {
    expectRefusedAndCleaned([...IMAGE, "h4"], "backup-newer-than-orbit", NEWER_LINE);
  });

  it("newer backup with several extra entries is still the newer-backup refusal", () => {
    expectRefusedAndCleaned([...IMAGE, "h4", "h5"], "backup-newer-than-orbit", NEWER_LINE);
  });

  it("different history: an entry differs at the same position -> backup-migrations-mismatch, exact line, stage dropped", () => {
    expectRefusedAndCleaned(["h1", "other", "h3"], "backup-migrations-mismatch", MISMATCH_LINE);
  });

  it("different history wins over extra entries: a differing entry plus a longer list is a mismatch, not newer", () => {
    expectRefusedAndCleaned(["h1", "other", "h3", "h4"], "backup-migrations-mismatch", MISMATCH_LINE);
  });

  it("no journal: the staged journal read returns nothing -> backup-migrations-unreadable, exact line, stage dropped", () => {
    expectRefusedAndCleaned(null, "backup-migrations-unreadable", UNREADABLE_LINE);
  });

  it("no journal: the staged journal read throws (table missing) -> backup-migrations-unreadable, exact line, stage dropped", () => {
    expectRefusedAndCleaned(new Error('relation "drizzle.__drizzle_migrations" does not exist'), "backup-migrations-unreadable", UNREADABLE_LINE);
  });

  it("an unreadable-journal refusal does not leak the database error text", () => {
    const { run } = preflight(new Error("secret-detail-from-postgres"));
    expect(refusalOf(run).message).not.toContain("secret-detail-from-postgres");
  });
});

describe("preflight lets an older or equal backup through (#1965)", () => {
  it.each([
    ["equal list", [...IMAGE]],
    ["strict prefix", ["h1", "h2"]],
    ["single-entry prefix", ["h1"]],
    ["empty journal (read, no rows)", []],
  ])("%s proceeds, reads the staged journal, and still drops the stage database", (_name, journal) => {
    const { run, calls } = preflight(journal);
    expect(run).not.toThrow();
    expect(calls).toContain("journal:orbit_restore_stage_1_2");
    expect(calls).toContain("drop:orbit_restore_stage_1_2");
    expect(calls.filter((call) => call.startsWith("UNEXPECTED"))).toEqual([]);
  });
});
