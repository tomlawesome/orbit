import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { operationalDetail, type OperationalDetail } from "../lib/logger";

export type SqlClient = { unsafe(query: string): Promise<Array<Record<string, unknown>>> };

export type MigrationIntegrityCode = "migration_integrity";

export class MigrationIntegrityError extends Error {
  readonly code: MigrationIntegrityCode;
  /**
   * A bounded description of what disagreed, for the operator's log (#437).
   * Refusing to start is correct; refusing without saying which migration
   * disagreed leaves nothing to act on. Its type is the log's own
   * `OperationalDetail` (#718), so it can only be written as a source literal
   * with tags and counts interpolated - never SQL, connection details or
   * credentials - and it reaches the rendered log line unchanged.
   */
  readonly detail?: OperationalDetail;

  constructor(code: MigrationIntegrityCode, detail?: OperationalDetail) {
    super("Orbit migration integrity check failed");
    this.name = "MigrationIntegrityError";
    this.code = code;
    this.detail = detail;
  }
}

export function canonicalMigrationChecksum(content: string | Buffer): string {
  return createHash("sha256").update(content.toString().replace(/\r\n/gu, "\n"), "utf8").digest("hex");
}

/** The image's migration tags, in journal order; throws MigrationIntegrityError on a malformed journal. */
function expectedMigrationTags(journalText: string): string[] {
  const journal = JSON.parse(journalText) as { entries?: Array<{ tag?: string }> };
  if (!Array.isArray(journal.entries)) throw new MigrationIntegrityError("migration_integrity");
  return journal.entries.map((entry) => {
    if (typeof entry.tag !== "string" || !/^[0-9]{4}_[A-Za-z0-9_-]+$/u.test(entry.tag)) {
      throw new MigrationIntegrityError("migration_integrity");
    }
    return entry.tag;
  });
}

export async function readExpectedMigrationHashes(folder: string): Promise<Array<{ tag: string; hash: string }>> {
  try {
    const tags = expectedMigrationTags(await readFile(join(folder, "meta", "_journal.json"), "utf8"));
    return await Promise.all(tags.map(async (tag) => ({ tag, hash: canonicalMigrationChecksum(await readFile(join(folder, `${tag}.sql`), "utf8")) })));
  } catch (error) {
    if (error instanceof MigrationIntegrityError) throw error;
    throw new MigrationIntegrityError("migration_integrity");
  }
}

/**
 * The same list as readExpectedMigrationHashes, read synchronously, for the
 * restore engine's synchronous preflight (#1965): one parser and one checksum,
 * so restore and boot can never read a different image list.
 */
export function readExpectedMigrationHashesSync(folder: string): Array<{ tag: string; hash: string }> {
  try {
    const tags = expectedMigrationTags(readFileSync(join(folder, "meta", "_journal.json"), "utf8"));
    return tags.map((tag) => ({ tag, hash: canonicalMigrationChecksum(readFileSync(join(folder, `${tag}.sql`), "utf8")) }));
  } catch (error) {
    if (error instanceof MigrationIntegrityError) throw error;
    throw new MigrationIntegrityError("migration_integrity");
  }
}

/** The applied journal, in order: the one query both boot and the restore preflight (#1965) read it with. */
export const APPLIED_MIGRATIONS_QUERY = 'SELECT "hash" FROM "drizzle"."__drizzle_migrations" ORDER BY "id"';

/**
 * The index of the first applied migration that is not this image's at the
 * same position, or -1 when the applied list is a prefix of (or equal to) the
 * image's. An entry past the image's end counts as divergent. Boot and the
 * restore preflight (#1965) both decide with this, so they cannot disagree.
 */
export function firstMigrationDivergence(applied: readonly string[], expected: readonly string[]): number {
  return applied.findIndex((hash, index) => expected[index] !== hash);
}

async function hasExistingProductTables(client: SqlClient): Promise<boolean> {
  const rows = await client.unsafe(
    `SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name IN ('users', 'households', 'memberships', 'sessions', 'documents')) AS present`,
  );
  return rows[0]?.present === true || rows[0]?.present === "true";
}

export async function readAppliedMigrationHashes(client: SqlClient): Promise<string[]> {
  const rows = await client.unsafe(APPLIED_MIGRATIONS_QUERY);
  return rows.map((row) => String(row.hash));
}

/** Confirms that the database journal is an exact expected prefix before migrate(). */
export async function verifyMigrationIntegrity(client: SqlClient, folder: string): Promise<void> {
  const expected = await readExpectedMigrationHashes(folder);
  let applied: string[];
  try {
    applied = await readAppliedMigrationHashes(client);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "42P01") {
      // A genuinely fresh database has neither the journal nor the product
      // schema. Existing product data without a journal cannot be safely
      // classified and therefore fails closed.
      if (await hasExistingProductTables(client)) {
        throw new MigrationIntegrityError(
          "migration_integrity",
          operationalDetail`database has product tables but no migration journal`,
        );
      }
      return;
    }
    // Anything else here -- a wrong password, a refused connection, a
    // timeout -- is not a proven fact about the schema, so it must not be
    // relabelled as one. Rethrow the original error unwrapped: boot.ts's own
    // catch (src/server/boot.ts) only assigns the precise "database_mismatch"
    // wording to an actual MigrationIntegrityError, and falls back to the
    // generic "migration_integrity" reason for anything else. Wrapping a
    // connection/auth failure in MigrationIntegrityError here defeated that
    // distinction and is what made repair_journeys' credential-drift check
    // intermittently see "database-schema-mismatch" instead of
    // "database-credential-mismatch" (#822).
    throw error;
  }
  if (applied.length === 0 && await hasExistingProductTables(client)) {
    throw new MigrationIntegrityError(
      "migration_integrity",
      operationalDetail`database has product tables but no migration journal`,
    );
  }
  const divergence = firstMigrationDivergence(applied, expected.map((entry) => entry.hash));
  if (divergence >= 0) {
    /* A tag, not a sentence: the detail helper accepts bounded tokens only,
       so the "we do not know which" case has to be one too. */
    const divergentTag = expected[divergence]?.tag ?? "unknown_migration";
    throw new MigrationIntegrityError(
      "migration_integrity",
      operationalDetail`applied migration ${divergence + 1} of ${applied.length} does not match ${divergentTag}; this database was migrated by a different build`,
    );
  }
}

/** Confirms the post-migration journal is exactly the image's full sequence. */
export async function verifyMigrationJournalComplete(client: SqlClient, folder: string): Promise<void> {
  const expected = await readExpectedMigrationHashes(folder);
  let applied: string[];
  try {
    applied = await readAppliedMigrationHashes(client);
  } catch {
    throw new MigrationIntegrityError("migration_integrity");
  }
  if (applied.length !== expected.length || applied.some((hash, index) => hash !== expected[index]?.hash)) {
    throw new MigrationIntegrityError("migration_integrity");
  }
}
