import { createHash, randomBytes, randomUUID } from "node:crypto";
import { open as openFile, readdir, readFile, readlink, stat, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { auditLog, documents, dueEvents, items, portableArchiveImports, portableArchives, sections } from "@/db/schema";
import { sealedArchive } from "../support/sealed-archive";
import { openDocumentDownload } from "@/server/document-repository";
import { V1_MAX_ARCHIVE_BYTES, V1_MAX_ARCHIVE_CIPHERTEXT_CHARACTERS } from "@/server/portable-archive-limits";
import { createPortableArchive, importPortableArchive, openPortableArchiveDownload, previewPortableImport, readPortableArchive, rollBackUnfinishedPortableImports } from "@/server/portable-archive-repository";
import { openMetadataReader } from "@/server/metadata/fields";
import { readUploadLimitSettings, setUploadLimit } from "@/server/upload-limit";
import { applyWorkspaceCommand, readWorkspace } from "@/server/workspace-repository";
import { until } from "../../scripts/test-wait.mjs";
import { cleanupIntegrationEnvironment, createIntegrationFixture, type IntegrationFixture } from "./support/fixtures";
import { archiveStream } from "./support/portable-archive-upload";
import { seedStoredDocuments } from "./support/stored-documents";
import { paddedPdfOfSize } from "../support/large-pdf";
import { textPagesPdf } from "../support/pdf-measure/fixtures";
import { NEEDS_POPPLER, popplerIt } from "../support/poppler-sandbox";
import { readV2Header, v2FileBytes, v2PayloadOf } from "../support/portable-archive-v2";

// The export streams each document through openDocumentDownload (#1390). The
// real one needs the stored, encrypted file; the size tests below only need
// bytes of the size the row claims, so they swap in a stand-in and count the calls.
vi.mock("@/server/document-repository", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/document-repository")>();
  return { ...actual, openDocumentDownload: vi.fn(actual.openDocumentDownload) };
});

const passphrase = "correct-horse-battery-staple";

/** A stand-in document body: `sizeBytes` of zeros, in 64 KiB pieces. */
function zeroBody(sizeBytes: number): ReadableStream<Uint8Array> {
  let left = sizeBytes;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (left === 0) { controller.close(); return; }
      const piece = Math.min(left, 65_536);
      left -= piece;
      controller.enqueue(new Uint8Array(piece));
    },
  });
}

function archivePayload(overrides: { sectionId: string; itemId: string; notes?: string }) {
  return {
    format: "orbit-portable-archive" as const,
    version: 1 as const,
    exportedAt: new Date().toISOString(),
    household: { name: "Imported household" },
    sections: [{
      id: overrides.sectionId,
      slug: `imported-${overrides.sectionId.slice(0, 8)}`,
      name: "Imported section",
      icon: "home",
      accent: "blue",
      position: 0,
      visible: true,
    }],
    items: [{
      id: overrides.itemId,
      sectionId: overrides.sectionId,
      title: "Imported item",
      currency: "GBP",
      status: "active" as const,
      notes: overrides.notes,
    }],
    dueEvents: [],
    reminderRules: [],
    documents: [],
  };
}

afterAll(async () => {
  await cleanupIntegrationEnvironment();
});

describe("portable archive import field bounds (#383 finding 2)", () => {
  it("rejects an archive whose item field exceeds the workspace reader's caps, instead of writing a row the reader will 422 on forever", async () => {
    const fixture = await createIntegrationFixture("portable-archive-import-poisoned");
    const sectionId = randomUUID();
    const itemId = randomUUID();
    // workspaceItemSchema (src/lib/workspace.ts) caps notes at 2,000
    // characters; a length just over that is exactly the shape of archive
    // this schema must now reject before ever writing the row.
    const poisoned = archivePayload({ sectionId, itemId, notes: "x".repeat(2_001) });
    const encrypted = await sealedArchive(Buffer.from(JSON.stringify(poisoned)), passphrase);

    await expect(importPortableArchive({
      userId: fixture.users.owner.id,
      householdId: fixture.household.id,
      archive: archiveStream(encrypted),
      passphrase,
      conflictItemIds: [],
    })).rejects.toMatchObject({ code: "archive_invalid", status: 422 });

    // The household must not be left bricked: no row was written at all.
    // (Import always assigns its own row id rather than reusing the
    // archive's item id, so the household's whole item list is the handle.)
    // (The household holds only the fixture's own item.)
    expect(await getDb().select({ id: items.id }).from(items)
      .where(eq(items.householdId, fixture.household.id)))
      .toEqual([{ id: fixture.item.id }]);

    // The same shape, within the reader's bound, must still import cleanly:
    // the fix tightens the cap, it does not regress ordinary imports.
    const valid = archivePayload({ sectionId, itemId, notes: "x".repeat(2_000) });
    const validEncrypted = await sealedArchive(Buffer.from(JSON.stringify(valid)), passphrase);
    const result = await importPortableArchive({
      userId: fixture.users.owner.id,
      householdId: fixture.household.id,
      archive: archiveStream(validEncrypted),
      passphrase,
      conflictItemIds: [],
    });
    expect(result.importedItems).toBe(1);
    // Notes are Tier 1 now (ADR-0024): the import writes the envelope and
    // clears the plaintext, so the cap is asserted on the decrypted value.
    // Found by its own encrypted notes rather than by title: `items.title` is
    // Tier 2 ciphertext since #963, so a SQL equality on it matches nothing.
    const [stored] = await getDb().select({ id: items.id, notesEnc: items.notesEnc }).from(items)
      .where(and(eq(items.householdId, fixture.household.id), isNotNull(items.notesEnc)));
    const metadata = await openMetadataReader(fixture.household.id);
    expect(metadata.text("items.notes", stored.id, { encrypted: stored.notesEnc }).value)
      .toHaveLength(2_000);
  });

  it("rejects out-of-range costMinor and recurrenceMonths the same way", async () => {
    const fixture = await createIntegrationFixture("portable-archive-import-poisoned-numeric");
    const negativeCost = archivePayload({ sectionId: randomUUID(), itemId: randomUUID() });
    (negativeCost.items[0] as Record<string, unknown>).costMinor = -1;
    delete (negativeCost.items[0] as Record<string, unknown>).notes;
    const encryptedNegativeCost = await sealedArchive(Buffer.from(JSON.stringify(negativeCost)), passphrase);
    await expect(importPortableArchive({
      userId: fixture.users.owner.id,
      householdId: fixture.household.id,
      archive: archiveStream(encryptedNegativeCost),
      passphrase,
      conflictItemIds: [],
    })).rejects.toMatchObject({ code: "archive_invalid", status: 422 });

    const excessiveRecurrence = archivePayload({ sectionId: randomUUID(), itemId: randomUUID() });
    (excessiveRecurrence.items[0] as Record<string, unknown>).recurrenceMonths = 999;
    delete (excessiveRecurrence.items[0] as Record<string, unknown>).notes;
    const encryptedRecurrence = await sealedArchive(Buffer.from(JSON.stringify(excessiveRecurrence)), passphrase);
    await expect(importPortableArchive({
      userId: fixture.users.owner.id,
      householdId: fixture.household.id,
      archive: archiveStream(encryptedRecurrence),
      passphrase,
      conflictItemIds: [],
    })).rejects.toMatchObject({ code: "archive_invalid", status: 422 });
  });
});

describe("portable archive export access and document selection (#1049)", () => {
  it("refuses a non-owner member with owner_required, but still lets the owner export", async () => {
    const fixture = await createIntegrationFixture("portable-archive-export-owner-only");

    await expect(createPortableArchive({
      userId: fixture.users.member.id,
      householdId: fixture.household.id,
      passphrase,
      includeDocuments: false,
    })).rejects.toMatchObject({ code: "owner_required", status: 403 });

    const archive = await createPortableArchive({
      userId: fixture.users.owner.id,
      householdId: fixture.household.id,
      passphrase,
      includeDocuments: false,
    });
    expect(archive.id).toBeTruthy();
  });

  it("gives an archive's download to an owner and an administrator, and refuses a member with owner_required (#2151 API-R2)", async () => {
    const fixture = await createIntegrationFixture("portable-archive-download-owner-only");
    const archive = await createPortableArchive({
      userId: fixture.users.owner.id,
      householdId: fixture.household.id,
      passphrase,
      includeDocuments: false,
    });

    const refused = await readPortableArchive(fixture.users.member.id, archive.id).then(() => null, (error: unknown) => error);
    expect(refused).toMatchObject({ code: "owner_required", status: 403 });
    const refusedStream = await openPortableArchiveDownload(fixture.users.member.id, archive.id).then(() => null, (error: unknown) => error);
    expect(refusedStream).toMatchObject({ code: "owner_required", status: 403 });
    const [afterRefusal] = await getDb().select({ downloadedAt: portableArchives.downloadedAt }).from(portableArchives).where(eq(portableArchives.id, archive.id));
    expect(afterRefusal.downloadedAt).toBeNull();

    const byOwner = await readPortableArchive(fixture.users.owner.id, archive.id);
    expect(byOwner.bytes.length).toBeGreaterThan(0);
    const byAdministrator = await readPortableArchive(fixture.users.admin.id, archive.id);
    expect(byAdministrator.bytes.length).toBeGreaterThan(0);
    const streamed = await openPortableArchiveDownload(fixture.users.owner.id, archive.id);
    await streamed.stream.cancel();
    expect(streamed.sizeBytes).toBe(byOwner.bytes.length);
  });

  it("refuses a non-owner member's import with owner_required, writing nothing and opening no import row (#1316, owner 2026-10-14)", async () => {
    const fixture = await createIntegrationFixture("portable-archive-import-owner-only");
    const encrypted = await sealedArchive(
      Buffer.from(JSON.stringify(archivePayload({ sectionId: randomUUID(), itemId: randomUUID() }))),
      passphrase,
    );

    await expect(importPortableArchive({
      userId: fixture.users.member.id,
      householdId: fixture.household.id,
      archive: archiveStream(encrypted),
      passphrase,
      conflictItemIds: [],
    })).rejects.toMatchObject({ code: "owner_required", status: 403 });

    expect(await getDb().select({ id: portableArchiveImports.id }).from(portableArchiveImports)
      .where(eq(portableArchiveImports.householdId, fixture.household.id))).toEqual([]);
    expect(await getDb().select({ id: items.id }).from(items)
      .where(eq(items.householdId, fixture.household.id)))
      .toEqual([{ id: fixture.item.id }]);
  });

  it("refuses a non-owner member's import preview with owner_required (#1316, owner 2026-10-14)", async () => {
    const fixture = await createIntegrationFixture("portable-archive-preview-owner-only");
    const encrypted = await sealedArchive(
      Buffer.from(JSON.stringify(archivePayload({ sectionId: randomUUID(), itemId: randomUUID() }))),
      passphrase,
    );

    await expect(previewPortableImport(fixture.users.member.id, fixture.household.id, archiveStream(encrypted), passphrase))
      .rejects.toMatchObject({ code: "owner_required", status: 403 });
    await expect(previewPortableImport(fixture.users.owner.id, fixture.household.id, archiveStream(encrypted), passphrase))
      .resolves.toMatchObject({ items: 1 });
  });

  it("excludes a pending_deletion document from the export, keeping an available one", async () => {
    const fixture = await createIntegrationFixture("portable-archive-export-lifecycle");
    const [pendingDeletion] = await getDb().insert(documents).values({
      householdId: fixture.household.id,
      itemId: fixture.item.id,
      uploadedByUserId: fixture.users.owner.id,
      displayName: "pending-deletion-document.pdf",
      mediaType: "application/pdf",
      sizeBytes: 128,
      contentSha256: createHash("sha256").update(`${fixture.household.id}-pending-deletion`).digest("hex"),
      lifecycle: "pending_deletion",
      scanStatus: "skipped",
      availableAt: new Date(),
      deleteAfter: new Date(Date.now() + 86_400_000),
    }).returning({ id: documents.id, displayName: documents.displayName });

    const archive = await createPortableArchive({
      userId: fixture.users.owner.id,
      householdId: fixture.household.id,
      passphrase,
      includeDocuments: false,
    });
    const { bytes } = await readPortableArchive(fixture.users.owner.id, archive.id);
    const payload = v2PayloadOf(Buffer.from(bytes), passphrase);
    const exportedIds = (payload.documents as Array<{ id: string }>).map((document) => document.id);
    expect(exportedIds).toContain(fixture.document.id);
    expect(exportedIds).not.toContain(pendingDeletion.id);
  });

  describe("an item field whose ciphertext fails its integrity check", () => {
    // Every file the export has written under the archive store. Compared
    // before and after a refused export: a refusal must leave no file behind.
    async function archiveFiles(): Promise<string[]> {
      try {
        return (await readdir(join(process.env.DOCUMENTS_ROOT!, "portable-archives"), { recursive: true })).sort();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
    }

    async function archiveRows(householdId: string) {
      return getDb().select({ id: portableArchives.id }).from(portableArchives)
        .where(eq(portableArchives.householdId, householdId));
    }

    async function expectDamagedRefusal(label: string, column: "titleEnc" | "providerEnc") {
      const fixture = await createIntegrationFixture(label);
      // Random bytes in place of the envelope: the same corruption
      // mail-relay-sender-read.test.ts writes over address_enc.
      await getDb().update(items)
        .set({ [column]: randomBytes(48).toString("base64") })
        .where(eq(items.id, fixture.item.id));
      const rowsBefore = await archiveRows(fixture.household.id);
      const filesBefore = await archiveFiles();

      const refusal = await createPortableArchive({
        userId: fixture.users.owner.id,
        householdId: fixture.household.id,
        passphrase,
        includeDocuments: false,
      }).then(() => null, (error: unknown) => error);

      expect(refusal).toMatchObject({ code: "archive_metadata_damaged", status: 409 });
      expect(await archiveRows(fixture.household.id)).toEqual(rowsBefore);
      expect(await archiveFiles()).toEqual(filesBefore);
    }

    it("refuses the export with archive_metadata_damaged (409) when an item's title is unreadable, writing no archive row or file", async () => {
      await expectDamagedRefusal("portable-archive-export-damaged-title", "titleEnc");
    });

    it("refuses the export with archive_metadata_damaged (409) when an item's provider is unreadable, writing no archive row or file", async () => {
      await expectDamagedRefusal("portable-archive-export-damaged-provider", "providerEnc");
    });

    it("still exports an untouched household, and that archive imports into a fresh household", async () => {
      const source = await createIntegrationFixture("portable-archive-export-undamaged");
      const target = await createIntegrationFixture("portable-archive-export-undamaged-target");

      const archive = await createPortableArchive({
        userId: source.users.owner.id,
        householdId: source.household.id,
        passphrase,
        includeDocuments: false,
      });
      const { bytes } = await readPortableArchive(source.users.owner.id, archive.id);
      const encrypted = Buffer.from(bytes);

      const result = await importPortableArchive({
        userId: target.users.owner.id,
        householdId: target.household.id,
        archive: archiveStream(encrypted),
        passphrase,
        conflictItemIds: [],
      });
      expect(result.importedItems).toBe(1);
    });
  });
});

describe("portable archive import whose closing write fails, and rollback of touched items (#1316, owner decision 2026-10-14)", () => {
  // importPortableArchive commits the items, restores documents, then writes
  // finished_at / outcome 'completed' last. If that write fails the import must
  // fail whole while the administrator is present: roll back and refuse. A row
  // left open must never later delete items members have since edited or
  // completed, at boot or before the household's next import.
  type Fixture = Awaited<ReturnType<typeof createIntegrationFixture>>;

  async function exportedArchive(source: Fixture) {
    const archive = await createPortableArchive({
      userId: source.users.owner.id,
      householdId: source.household.id,
      passphrase,
      includeDocuments: false,
    });
    const { bytes } = await readPortableArchive(source.users.owner.id, archive.id);
    return Buffer.from(bytes);
  }

  async function insertOpenImport(fixture: Fixture, startedAt: Date) {
    const importId = randomUUID();
    await getDb().insert(portableArchiveImports).values({
      id: importId,
      householdId: fixture.household.id,
      actorUserId: fixture.users.owner.id,
      startedAt,
      finishedAt: null,
      createdSectionIds: [],
      createdItemIds: [fixture.item.id],
    });
    return importId;
  }

  async function importRow(importId: string) {
    const [row] = await getDb().select().from(portableArchiveImports).where(eq(portableArchiveImports.id, importId));
    return row;
  }

  async function itemExists(itemId: string) {
    return (await getDb().select({ id: items.id }).from(items).where(eq(items.id, itemId))).length === 1;
  }

  // A member edited the item since the import: its version moved past 1.
  async function editItem(itemId: string) {
    await getDb().update(items).set({ version: 2 }).where(eq(items.id, itemId));
  }

  // A member completed the item's open due event since the import.
  async function completeDueEvent(fixture: Fixture) {
    await getDb().insert(dueEvents).values({
      householdId: fixture.household.id,
      itemId: fixture.item.id,
      kind: "renewal",
      dueDate: "2027-01-01",
      completedAt: new Date(),
      completedByUserId: fixture.users.member.id,
    });
  }

  // eslint-disable-next-line no-restricted-syntax -- makes data: a timestamp this far in the past, not a measurement of time passing
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);

  it("fails the whole import with archive_import_failed (422) when the closing write fails, rolling the items back and closing the row as rolled_back", async () => {
    const source = await createIntegrationFixture("portable-archive-closing-write-source");
    const target = await createIntegrationFixture("portable-archive-closing-write-target");
    const encrypted = await exportedArchive(source);
    const suffix = randomUUID().replaceAll("-", "");
    const fn = `fail_closing_write_${suffix}`;
    const trigger = `fail_closing_write_trg_${suffix}`;
    const db = getDb();

    await db.execute(sql.raw(`create function ${fn}() returns trigger language plpgsql as $$ begin raise exception 'simulated closing write failure'; end $$`));
    await db.execute(sql.raw(`create trigger ${trigger} before update on portable_archive_imports for each row when (new.outcome = 'completed' and new.household_id = '${target.household.id}') execute function ${fn}()`));
    let refusal: unknown = null;
    try {
      refusal = await importPortableArchive({
        userId: target.users.owner.id,
        householdId: target.household.id,
        archive: archiveStream(encrypted),
        passphrase,
        conflictItemIds: [],
      }).then(() => null, (error: unknown) => error);
    } finally {
      await db.execute(sql.raw(`drop trigger if exists ${trigger} on portable_archive_imports`));
      await db.execute(sql.raw(`drop function if exists ${fn}()`));
    }

    expect(refusal).toMatchObject({ code: "archive_import_failed", status: 422 });
    const rows = await db.select().from(portableArchiveImports).where(eq(portableArchiveImports.householdId, target.household.id));
    expect(rows).toHaveLength(1);
    expect(rows[0].finishedAt).not.toBeNull();
    expect(rows[0].outcome).toBe("rolled_back");
    expect(rows[0].createdItemIds).toHaveLength(1);
    expect(await db.select({ id: items.id }).from(items).where(inArray(items.id, rows[0].createdItemIds))).toEqual([]);
    const audit = await db.select({ id: auditLog.id }).from(auditLog).where(and(
      eq(auditLog.householdId, target.household.id),
      eq(auditLog.action, "portable_archive_import_rolled_back"),
      eq(auditLog.entityId, rows[0].id),
    ));
    expect(audit).toHaveLength(1);
  });

  it("keeps an item edited since the import (version 2) when the boot-time sweep finds its import row open, leaving the row open", async () => {
    const fixture = await createIntegrationFixture("portable-archive-sweep-edited");
    const importId = await insertOpenImport(fixture, minutesAgo(5));
    await editItem(fixture.item.id);
    try {
      await rollBackUnfinishedPortableImports();

      expect(await itemExists(fixture.item.id)).toBe(true);
      expect((await importRow(importId)).finishedAt).toBeNull();
    } finally {
      await getDb().delete(portableArchiveImports).where(eq(portableArchiveImports.id, importId));
    }
  });

  it("keeps an item whose due event was completed since the import (version 1) when the boot-time sweep finds its import row open", async () => {
    const fixture = await createIntegrationFixture("portable-archive-sweep-completed");
    const importId = await insertOpenImport(fixture, minutesAgo(5));
    await completeDueEvent(fixture);
    try {
      await rollBackUnfinishedPortableImports();

      expect(await itemExists(fixture.item.id)).toBe(true);
      expect((await importRow(importId)).finishedAt).toBeNull();
    } finally {
      await getDb().delete(portableArchiveImports).where(eq(portableArchiveImports.id, importId));
    }
  });

  it("keeps an edited item when the pre-import sweep meets a two-hour-old open row, and the new import succeeds", async () => {
    const fixture = await createIntegrationFixture("portable-archive-pre-import-sweep");
    const importId = await insertOpenImport(fixture, minutesAgo(120));
    await editItem(fixture.item.id);
    const archive = await sealedArchive(
      Buffer.from(JSON.stringify(archivePayload({ sectionId: randomUUID(), itemId: randomUUID() }))),
      passphrase,
    );
    try {
      const result = await importPortableArchive({
        userId: fixture.users.owner.id,
        householdId: fixture.household.id,
        archive: archiveStream(archive),
        passphrase,
        conflictItemIds: [],
      });

      expect(result.importedItems).toBe(1);
      expect(await itemExists(fixture.item.id)).toBe(true);
    } finally {
      await getDb().delete(portableArchiveImports).where(eq(portableArchiveImports.id, importId));
    }
  });

  it("guard: still rolls back an untouched item (version 1, no completed event) from an open row, closing it as rolled_back", async () => {
    const fixture = await createIntegrationFixture("portable-archive-sweep-untouched");
    const importId = await insertOpenImport(fixture, minutesAgo(5));

    await rollBackUnfinishedPortableImports();

    expect(await itemExists(fixture.item.id)).toBe(false);
    const row = await importRow(importId);
    expect(row.finishedAt).not.toBeNull();
    expect(row.outcome).toBe("rolled_back");
  });
});

describe("portable archive import section bounds (#1316)", () => {
  // The workspace reader (householdWorkspaceSchema, src/lib/workspace.ts)
  // allows 1 to 12 sections per household and re-validates every stored
  // section, so an import that pushes the total past that, or that stores a
  // section name or icon the reader rejects, leaves a household that
  // readWorkspace refuses to read forever. Owner decision (2026-10-12): refuse
  // up front with a 422 naming the limit; never merge by name.
  const SECTION_LIMIT = 12;

  function archiveWithSections(sectionOverrides: Array<Record<string, unknown>>) {
    const base = archivePayload({ sectionId: randomUUID(), itemId: randomUUID() });
    const archiveSections = sectionOverrides.map((overrides, index) => {
      const id = randomUUID();
      return {
        id,
        slug: `imported-bound-${index}-${id.slice(0, 8)}`,
        name: `Imported section ${index}`,
        icon: "home",
        accent: "blue",
        position: index + 1,
        visible: true,
        ...overrides,
      };
    });
    return {
      ...base,
      sections: archiveSections,
      items: [{ ...base.items[0], sectionId: archiveSections[0].id }],
    };
  }

  async function sectionCount(householdId: string) {
    return (await getDb().select({ id: sections.id }).from(sections).where(eq(sections.householdId, householdId))).length;
  }

  async function importedItemCount(householdId: string) {
    return (await getDb().select({ id: items.id }).from(items)
      .where(and(eq(items.householdId, householdId), isNotNull(items.titleEnc), eq(items.status, "active")))).length;
  }

  it("refuses with a 422 naming the section limit when the import would take the household past it, writing nothing", async () => {
    const fixture = await createIntegrationFixture("portable-archive-import-section-limit");
    // The fixture household already has one section; bring it to nine.
    await getDb().insert(sections).values(Array.from({ length: 8 }, (_, index) => ({
      householdId: fixture.household.id,
      slug: `existing-${index}-${randomUUID().slice(0, 8)}`,
      name: `Existing ${index}`,
      position: index + 1,
    })));
    expect(await sectionCount(fixture.household.id)).toBe(9);
    const itemsBefore = await importedItemCount(fixture.household.id);

    // 9 existing + 4 new = 13, one over the limit of 12.
    const archive = archiveWithSections([{}, {}, {}, {}]);
    const encrypted = await sealedArchive(Buffer.from(JSON.stringify(archive)), passphrase);

    const failure = await importPortableArchive({
      userId: fixture.users.owner.id,
      householdId: fixture.household.id,
      archive: archiveStream(encrypted),
      passphrase,
      conflictItemIds: [],
    }).then(() => null, (error: unknown) => error);

    expect(failure).toMatchObject({ status: 422 });
    const message = (failure as Error).message;
    expect(message).toMatch(/section/i);
    expect(message).toContain(String(SECTION_LIMIT));

    // Refused before writing anything: no section, no item.
    expect(await sectionCount(fixture.household.id)).toBe(9);
    expect(await importedItemCount(fixture.household.id)).toBe(itemsBefore);

    // And the household is not bricked.
    const session = await fixture.session("member");
    const workspace = await readWorkspace(fixture.users.member.id, session.sessionId);
    expect(workspace).toBeTruthy();
  });

  it("refuses an archive section whose name is 31 characters or more, at parse, as an unsupported archive", async () => {
    const fixture = await createIntegrationFixture("portable-archive-import-section-name");
    const before = await sectionCount(fixture.household.id);
    const archive = archiveWithSections([{ name: "n".repeat(31) }]);
    const encrypted = await sealedArchive(Buffer.from(JSON.stringify(archive)), passphrase);

    await expect(importPortableArchive({
      userId: fixture.users.owner.id,
      householdId: fixture.household.id,
      archive: archiveStream(encrypted),
      passphrase,
      conflictItemIds: [],
    })).rejects.toMatchObject({ code: "archive_invalid", status: 422 });
    expect(await sectionCount(fixture.household.id)).toBe(before);
  });

  it("refuses an archive section whose icon is not one of the workspace's icons, at parse, as an unsupported archive", async () => {
    const fixture = await createIntegrationFixture("portable-archive-import-section-icon");
    const before = await sectionCount(fixture.household.id);
    const archive = archiveWithSections([{ icon: "not-a-workspace-icon" }]);
    const encrypted = await sealedArchive(Buffer.from(JSON.stringify(archive)), passphrase);

    await expect(importPortableArchive({
      userId: fixture.users.owner.id,
      householdId: fixture.household.id,
      archive: archiveStream(encrypted),
      passphrase,
      conflictItemIds: [],
    })).rejects.toMatchObject({ code: "archive_invalid", status: 422 });
    expect(await sectionCount(fixture.household.id)).toBe(before);
  });

  it("still imports a section with a 30-character name and a workspace icon, within the limit", async () => {
    const fixture = await createIntegrationFixture("portable-archive-import-section-ok");
    const before = await sectionCount(fixture.household.id);
    const archive = archiveWithSections([{ name: "n".repeat(30), icon: "kite" }]);
    const encrypted = await sealedArchive(Buffer.from(JSON.stringify(archive)), passphrase);

    const result = await importPortableArchive({
      userId: fixture.users.owner.id,
      householdId: fixture.household.id,
      archive: archiveStream(encrypted),
      passphrase,
      conflictItemIds: [],
    });
    expect(result.importedItems).toBe(1);
    expect(await sectionCount(fixture.household.id)).toBe(before + 1);
    const session = await fixture.session("member");
    await expect(readWorkspace(fixture.users.member.id, session.sessionId)).resolves.toBeTruthy();
  });
});

describe("portable archive document-inclusive export size (#1316, owner decision 2026-10-12)", () => {
  const MIB = 1_048_576;
  const realOpenDocumentDownload = vi.mocked(openDocumentDownload).getMockImplementation()!;

  afterEach(() => {
    vi.mocked(openDocumentDownload).mockReset();
    vi.mocked(openDocumentDownload).mockImplementation(realOpenDocumentDownload);
  });

  /** Available documents on the fixture's item, each row claiming `sizeBytes`. */
  async function addAvailableDocuments(fixture: Awaited<ReturnType<typeof createIntegrationFixture>>, count: number, sizeBytes: number) {
    const sizes = new Map<string, number>();
    for (let index = 0; index < count; index += 1) {
      const [row] = await getDb().insert(documents).values({
        householdId: fixture.household.id,
        itemId: fixture.item.id,
        uploadedByUserId: fixture.users.owner.id,
        displayName: `size-test-${index}.pdf`,
        mediaType: "application/pdf",
        sizeBytes,
        contentSha256: createHash("sha256").update(randomUUID()).digest("hex"),
        lifecycle: "available",
        scanStatus: "skipped",
        availableAt: new Date(),
      }).returning({ id: documents.id });
      sizes.set(row.id, sizeBytes);
    }
    // A fresh stream per call; the fixture's own document is 128 bytes.
    vi.mocked(openDocumentDownload).mockImplementation(async (_userId, documentId) => {
      const sizeBytes = sizes.get(documentId) ?? 128;
      return { body: zeroBody(sizeBytes), sizeBytes, displayName: "size-test.pdf", mediaType: "application/pdf" };
    });
  }

  it("keeps the v1 archive limit at 256 MiB, which the v1 cipher-text and file limits follow", () => {
    expect(V1_MAX_ARCHIVE_BYTES).toBe(256 * MIB);
    expect(V1_MAX_ARCHIVE_CIPHERTEXT_CHARACTERS).toBe(Math.ceil((256 * MIB) / 3) * 4);
  });

  it("exports a household whose available documents total about 80 MiB, and the import pre-check accepts the written file", async () => {
    const fixture = await createIntegrationFixture("portable-archive-export-80-mib");
    await addAvailableDocuments(fixture, 10, 8 * MIB);

    // Today this is refused after encryption with "That export exceeds Orbit's
    // portable archive limit": 80 MiB of documents is about 107 MiB as base64,
    // and the finished file is about 143 MiB, over the 128 MiB cap.
    const archive = await createPortableArchive({
      userId: fixture.users.owner.id,
      householdId: fixture.household.id,
      passphrase,
      includeDocuments: true,
    });
    expect(archive.includesDocuments).toBe(true);

    const { bytes } = await readPortableArchive(fixture.users.owner.id, archive.id);
    const encrypted = Buffer.from(bytes);
    // A v2 file (#1390): its header names the plaintext it holds, and the
    // file is that plaintext plus the header and one tag per segment.
    const header = readV2Header(encrypted);
    expect(encrypted.length).toBe(v2FileBytes(Number(header.plaintextBytes)));
    const preview = await previewPortableImport(fixture.users.owner.id, fixture.household.id, archiveStream(encrypted), passphrase);
    // Ten rows added here, plus the fixture's own document.
    expect(preview.documents).toBe(11);
  }, 180_000);

  it("exports a household whose documents total about 200 MiB: the 192 MiB export refusal is gone (#1390)", async () => {
    const fixture = await createIntegrationFixture("portable-archive-export-200-mib");
    // Under v1 this was refused before any document was read, naming about
    // 192 MiB. Under v2 the archive is the household, which is already within
    // its document quota, so the export streams every document (design §3).
    await addAvailableDocuments(fixture, 4, 50 * MIB);

    const archive = await createPortableArchive({
      userId: fixture.users.owner.id,
      householdId: fixture.household.id,
      passphrase,
      includeDocuments: true,
    });
    expect(archive.includesDocuments).toBe(true);
    // Four 50 MiB documents plus the fixture's own.
    expect(openDocumentDownload).toHaveBeenCalledTimes(5);
    const [row] = await getDb().select({ sizeBytes: portableArchives.sizeBytes }).from(portableArchives)
      .where(eq(portableArchives.id, archive.id));
    expect(row.sizeBytes).toBeGreaterThan(200 * MIB);
  }, 180_000);
});

describe("portable archive download is streamed from disk and still refuses a tampered file (#1428, part of #1316)", () => {
  const MIB = 1_048_576;
  const realOpenDocumentDownload = vi.mocked(openDocumentDownload).getMockImplementation()!;

  afterEach(() => {
    vi.mocked(openDocumentDownload).mockReset();
    vi.mocked(openDocumentDownload).mockImplementation(realOpenDocumentDownload);
  });

  type Fixture = Awaited<ReturnType<typeof createIntegrationFixture>>;

  /** Extra available documents on the fixture's item, each read back as `sizeBytes` of zeros. */
  async function addAvailableDocuments(fixture: Fixture, count: number, sizeBytes: number) {
    const sizes = new Map<string, number>();
    for (let index = 0; index < count; index += 1) {
      const [row] = await getDb().insert(documents).values({
        householdId: fixture.household.id,
        itemId: fixture.item.id,
        uploadedByUserId: fixture.users.owner.id,
        displayName: `stream-test-${index}.pdf`,
        mediaType: "application/pdf",
        sizeBytes,
        contentSha256: createHash("sha256").update(randomUUID()).digest("hex"),
        lifecycle: "available",
        scanStatus: "skipped",
        availableAt: new Date(),
      }).returning({ id: documents.id });
      sizes.set(row.id, sizeBytes);
    }
    vi.mocked(openDocumentDownload).mockImplementation(async (_userId, documentId) => {
      const sizeBytes = sizes.get(documentId) ?? 128;
      return { body: zeroBody(sizeBytes), sizeBytes, displayName: "stream-test.pdf", mediaType: "application/pdf" };
    });
  }

  /** The one stored file for an archive: the file under the document root whose path carries its storage key. */
  async function storedFilePath(archiveId: string): Promise<string> {
    const [row] = await getDb().select({ storageKey: portableArchives.storageKey }).from(portableArchives)
      .where(eq(portableArchives.id, archiveId));
    const root = process.env.DOCUMENTS_ROOT!;
    for (const entry of await readdir(root, { recursive: true })) {
      if (!entry.includes(row.storageKey)) continue;
      const path = join(root, entry);
      if ((await stat(path)).isFile()) return path;
    }
    throw new Error(`no stored file found for archive ${archiveId}`);
  }

  async function smallArchive(fixture: Fixture) {
    return createPortableArchive({
      userId: fixture.users.owner.id,
      householdId: fixture.household.id,
      passphrase,
      includeDocuments: false,
    });
  }

  it("returns exactly the stored file's bytes, in more than one chunk and none over 1 MiB, with sizeBytes equal to their length", async () => {
    const fixture = await createIntegrationFixture("portable-archive-download-stream");
    await addAvailableDocuments(fixture, 3, 2 * MIB);
    const archive = await createPortableArchive({
      userId: fixture.users.owner.id,
      householdId: fixture.household.id,
      passphrase,
      includeDocuments: true,
    });
    const whole = (await readPortableArchive(fixture.users.owner.id, archive.id)).bytes;
    expect(whole.length).toBeGreaterThan(MIB);

    const { stream, sizeBytes } = await openPortableArchiveDownload(fixture.users.owner.id, archive.id);
    const chunks: Uint8Array[] = [];
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }

    expect(sizeBytes).toBe(whole.length);
    expect(Buffer.concat(chunks).equals(whole)).toBe(true);
    expect(chunks.length).toBeGreaterThan(1);
    expect(Math.max(...chunks.map((chunk) => chunk.byteLength))).toBeLessThanOrEqual(MIB);
  }, 120_000);

  it("refuses with archive_integrity_failed (503) when one byte of the stored file was changed", async () => {
    const fixture = await createIntegrationFixture("portable-archive-download-tampered");
    const archive = await smallArchive(fixture);
    const path = await storedFilePath(archive.id);
    const stored = await readFile(path);
    stored[Math.floor(stored.length / 2)] ^= 0xff;
    await writeFile(path, stored);

    await expect(openPortableArchiveDownload(fixture.users.owner.id, archive.id))
      .rejects.toMatchObject({ code: "archive_integrity_failed", status: 503 });
  });

  it("refuses another household's member with archive_not_found (404)", async () => {
    const fixture = await createIntegrationFixture("portable-archive-download-other-household");
    const archive = await smallArchive(fixture);

    await expect(openPortableArchiveDownload(fixture.users.secondOwner.id, archive.id))
      .rejects.toMatchObject({ code: "archive_not_found", status: 404 });
  });

  it("records downloadedAt and one portable_archive_downloaded audit row after a successful open", async () => {
    const fixture = await createIntegrationFixture("portable-archive-download-recorded");
    const archive = await smallArchive(fixture);
    const [before] = await getDb().select({ downloadedAt: portableArchives.downloadedAt }).from(portableArchives)
      .where(eq(portableArchives.id, archive.id));
    expect(before.downloadedAt).toBeNull();

    const { stream } = await openPortableArchiveDownload(fixture.users.owner.id, archive.id);
    await stream.cancel();

    const [after] = await getDb().select({ downloadedAt: portableArchives.downloadedAt }).from(portableArchives)
      .where(eq(portableArchives.id, archive.id));
    expect(after.downloadedAt).not.toBeNull();
    const audit = await getDb().select({ id: auditLog.id }).from(auditLog).where(and(
      eq(auditLog.householdId, fixture.household.id),
      eq(auditLog.action, "portable_archive_downloaded"),
    ));
    expect(audit).toHaveLength(1);
  });
  /** The descriptors this process holds open on `path`; entries that close while the directory is listed are skipped. */
  async function handlesOpenTo(path: string): Promise<string[]> {
    const open: string[] = [];
    for (const fd of await readdir("/proc/self/fd")) {
      try {
        if ((await readlink(`/proc/self/fd/${fd}`)) === path) open.push(fd);
      } catch {
        // closed between the listing and the read
      }
    }
    return open.sort();
  }

  /**
   * Notes every FileHandle a read stream is made from, and the descriptors that then get an explicit close
   * (the handle's 'close' event). A handle the garbage collector closes emits no such event, so it never
   * counts: the polling window alone cannot tell the two apart, because the collector closes a leaked handle
   * inside it. (`close` is an own property of each handle, not on the prototype, so the prototype's
   * createReadStream is the place to reach them.)
   */
  async function recordExplicitHandleCloses() {
    const probe = await openFile(process.execPath, "r");
    const prototype = Object.getPrototypeOf(probe) as FileHandle;
    await probe.close();
    const original = prototype.createReadStream;
    const seen = new Set<FileHandle>();
    const closedDescriptors: string[] = [];
    const spy = vi.spyOn(prototype, "createReadStream").mockImplementation(function (this: FileHandle, ...args: Parameters<FileHandle["createReadStream"]>) {
      if (!seen.has(this)) {
        seen.add(this);
        const descriptor = String(this.fd);
        (this as unknown as NodeJS.EventEmitter).once("close", () => closedDescriptors.push(descriptor));
      }
      return original.apply(this, args);
    });
    return { closedDescriptors, stop: () => spy.mockRestore() };
  }

  async function documentArchive(fixture: Fixture) {
    await addAvailableDocuments(fixture, 3, 2 * MIB);
    return createPortableArchive({
      userId: fixture.users.owner.id,
      householdId: fixture.household.id,
      passphrase,
      includeDocuments: true,
    });
  }

  async function tamper(archiveId: string) {
    const path = await storedFilePath(archiveId);
    const stored = await readFile(path);
    stored[Math.floor(stored.length / 2)] ^= 0xff;
    await writeFile(path, stored);
  }

  it("holds one handle on the stored file while streaming and none once the stream is read to its end, closed explicitly rather than by the garbage collector", async () => {
    const fixture = await createIntegrationFixture("portable-archive-download-fd-end");
    const archive = await documentArchive(fixture);
    const path = await storedFilePath(archive.id);
    expect(await handlesOpenTo(path)).toEqual([]);

    const closes = await recordExplicitHandleCloses();
    try {
      const { stream } = await openPortableArchiveDownload(fixture.users.owner.id, archive.id);
      const reader = stream.getReader();
      let chunks = 0;
      let held: string[] = [];
      for (;;) {
        const { done } = await reader.read();
        if (done) break;
        chunks += 1;
        if (chunks === 1) {
          held = await handlesOpenTo(path);
          expect(held).toHaveLength(1);
        }
      }

      expect(chunks).toBeGreaterThan(1);
      await until("the stored file has no open handle", async () => (await handlesOpenTo(path)).length === 0);
      expect(closes.closedDescriptors).toContain(held[0]);
    } finally {
      closes.stop();
    }
  }, 120_000);

  it("holds one handle on the stored file after the first chunk and none once the stream is cancelled, closed explicitly rather than by the garbage collector", async () => {
    const fixture = await createIntegrationFixture("portable-archive-download-fd-cancel");
    const archive = await documentArchive(fixture);
    const path = await storedFilePath(archive.id);
    expect(await handlesOpenTo(path)).toEqual([]);

    const closes = await recordExplicitHandleCloses();
    try {
      const { stream } = await openPortableArchiveDownload(fixture.users.owner.id, archive.id);
      const reader = stream.getReader();
      const first = await reader.read();
      expect(first.done).toBe(false);
      const held = await handlesOpenTo(path);
      expect(held).toHaveLength(1);
      await reader.cancel();

      await until("the stored file has no open handle", async () => (await handlesOpenTo(path)).length === 0);
      expect(closes.closedDescriptors).toContain(held[0]);
    } finally {
      closes.stop();
    }
  }, 120_000);

  it("holds no handle on the stored file once a tampered file is refused", async () => {
    const fixture = await createIntegrationFixture("portable-archive-download-fd-refused");
    const archive = await smallArchive(fixture);
    await tamper(archive.id);
    const path = await storedFilePath(archive.id);
    expect(await handlesOpenTo(path)).toEqual([]);

    await expect(openPortableArchiveDownload(fixture.users.owner.id, archive.id))
      .rejects.toMatchObject({ code: "archive_integrity_failed", status: 503 });

    // The refusal awaits the close before it rejects, so no waiting is allowed here: a handle left to the
    // garbage collector would also vanish within a polling window and hide the fault.
    expect(await handlesOpenTo(path)).toEqual([]);
  });

  it("records no download time and no audit row when a tampered file is refused", async () => {
    const fixture = await createIntegrationFixture("portable-archive-download-tampered-unrecorded");
    const archive = await smallArchive(fixture);
    await tamper(archive.id);

    await expect(openPortableArchiveDownload(fixture.users.owner.id, archive.id))
      .rejects.toMatchObject({ code: "archive_integrity_failed", status: 503 });

    const [row] = await getDb().select({ downloadedAt: portableArchives.downloadedAt }).from(portableArchives)
      .where(eq(portableArchives.id, archive.id));
    expect(row.downloadedAt).toBeNull();
    const audit = await getDb().select({ id: auditLog.id }).from(auditLog).where(and(
      eq(auditLog.householdId, fixture.household.id),
      eq(auditLog.action, "portable_archive_downloaded"),
    ));
    expect(audit).toHaveLength(0);
  });

  it("reports sizeBytes equal to the stored file's length and streams bytes that hash to the stored contentSha256", async () => {
    const fixture = await createIntegrationFixture("portable-archive-download-size-hash");
    const archive = await documentArchive(fixture);
    const path = await storedFilePath(archive.id);
    const [row] = await getDb().select({ contentSha256: portableArchives.contentSha256 }).from(portableArchives)
      .where(eq(portableArchives.id, archive.id));

    const { stream, sizeBytes } = await openPortableArchiveDownload(fixture.users.owner.id, archive.id);
    const hash = createHash("sha256");
    let streamed = 0;
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      hash.update(value);
      streamed += value.byteLength;
    }

    expect(sizeBytes).toBe((await stat(path)).size);
    expect(streamed).toBe(sizeBytes);
    expect(hash.digest("hex")).toBe(row.contentSha256);
  }, 120_000);
});

describe("bringing an archive into a second household where an item clashes (#1612, from tests/e2e/v19-archive.spec.ts:201)", () => {
  type Fixture = Awaited<ReturnType<typeof createIntegrationFixture>>;

  async function addItem(fixture: Fixture, title: string) {
    const [section] = await getDb().select({ id: items.sectionId }).from(items).where(eq(items.id, fixture.item.id));
    await applyWorkspaceCommand(fixture.users.owner.id, "portable-archive-clash-test", {
      type: "item.upsert",
      householdId: fixture.household.id,
      item: { id: randomUUID(), sectionId: section.id, title, currency: "GBP", importance: "normal" },
    });
  }

  async function titlesIn(householdId: string) {
    const rows = await getDb().select({ id: items.id, titleEnc: items.titleEnc }).from(items).where(eq(items.householdId, householdId));
    const metadata = await openMetadataReader(householdId);
    return rows.map((row) => metadata.text("items.title", row.id, { encrypted: row.titleEnc }).value).sort();
  }

  it("names the clash in the preview (conflicts), refuses an unresolved one, and leaves the clashing item out when it is skipped", async () => {
    const source = await createIntegrationFixture("portable-archive-clash-source");
    const target = await createIntegrationFixture("portable-archive-clash-target");
    await addItem(source, "Boiler service");
    // The clash is by title, case-insensitively (existingItemTitles / duplicatesExistingItem).
    await addItem(target, "BOILER service");
    const sourceTitles = await titlesIn(source.household.id);
    expect(sourceTitles).toHaveLength(2);
    const [otherTitle] = sourceTitles.filter((title) => title !== "Boiler service");

    const archive = await createPortableArchive({
      userId: source.users.owner.id,
      householdId: source.household.id,
      passphrase,
      includeDocuments: false,
    });
    const { bytes } = await readPortableArchive(source.users.owner.id, archive.id);
    const encrypted = Buffer.from(bytes);

    // The preview is what the screen's "already here · stays out" list is drawn from.
    const preview = await previewPortableImport(target.users.owner.id, target.household.id, archiveStream(encrypted), passphrase);
    expect(preview.items).toBe(2);
    expect(preview.conflicts).toHaveLength(1);
    expect(preview.conflicts[0]).toMatchObject({ title: "Boiler service" });
    expect(preview.conflicts[0].id).toEqual(expect.any(String));

    // Left unresolved, the clash refuses the import and writes nothing.
    const before = await titlesIn(target.household.id);
    await expect(importPortableArchive({
      userId: target.users.owner.id,
      householdId: target.household.id,
      archive: archiveStream(encrypted),
      passphrase,
      conflictItemIds: [],
    })).rejects.toMatchObject({ code: "archive_conflict_unresolved", status: 409 });
    expect(await titlesIn(target.household.id)).toEqual(before);

    // Skipping the clash brings in the one that is not a clash, and only that one.
    const result = await importPortableArchive({
      userId: target.users.owner.id,
      householdId: target.household.id,
      archive: archiveStream(encrypted),
      passphrase,
      conflictItemIds: preview.conflicts.map((clash) => clash.id),
    });
    expect(result.importedItems).toBe(1);
    const after = await titlesIn(target.household.id);
    expect(after).toEqual([...before, otherTitle].sort());
    expect(after.filter((title) => title?.toLowerCase() === "boiler service")).toEqual(["BOILER service"]);
  });
});

describe("a section's colour travels through the archive (#1466, colour part)", () => {
  type Fixture = Awaited<ReturnType<typeof createIntegrationFixture>>;

  async function colourBySlug(householdId: string): Promise<Record<string, string | null>> {
    const rows = await getDb().execute(sql`select slug, colour from sections where household_id = ${householdId}`);
    return Object.fromEntries((rows as unknown as Array<{ slug: string; colour: string | null }>).map((row) => [row.slug, row.colour]));
  }

  async function exported(source: Fixture) {
    const archive = await createPortableArchive({ userId: source.users.owner.id, householdId: source.household.id, passphrase, includeDocuments: false });
    const { bytes } = await readPortableArchive(source.users.owner.id, archive.id);
    return Buffer.from(bytes);
  }

  it("exports a set colour and null for an unset one, and an import restores both", async () => {
    const source = await createIntegrationFixture("portable-archive-colour-source");
    const target = await createIntegrationFixture("portable-archive-colour-target");
    const [{ id: extra }] = await getDb().insert(sections).values({ householdId: source.household.id, slug: "garden", name: "Garden", position: 1 }).returning({ id: sections.id });
    await getDb().execute(sql`update sections set colour = 'services' where id = ${extra}`);

    const encrypted = await exported(source);
    const payload = v2PayloadOf(encrypted, passphrase) as unknown as { sections: Array<{ slug: string; colour?: string | null }> };
    const garden = payload.sections.find((one) => one.slug === "garden");
    const unset = payload.sections.find((one) => one.slug !== "garden");
    expect(garden?.colour).toBe("services");
    expect(unset?.colour).toBeNull();

    await importPortableArchive({ userId: target.users.owner.id, householdId: target.household.id, archive: archiveStream(encrypted), passphrase, conflictItemIds: [] });
    const imported = await colourBySlug(target.household.id);
    expect(imported.garden).toBe("services");
    expect(imported[unset!.slug]).toBeNull();
  });

  it("reads an archive written before the field (no colour on its sections) as null", async () => {
    const fixture = await createIntegrationFixture("portable-archive-colour-old");
    const archive = archivePayload({ sectionId: randomUUID(), itemId: randomUUID() });
    expect(archive.sections.every((one) => !("colour" in one))).toBe(true);
    await importPortableArchive({ userId: fixture.users.owner.id, householdId: fixture.household.id, archive: archiveStream(await sealedArchive(Buffer.from(JSON.stringify(archive)), passphrase)), passphrase, conflictItemIds: [] });
    const colours = await colourBySlug(fixture.household.id);
    expect(colours[archive.sections[0].slug]).toBeNull();
  });

  /* The rule (#1466 review): on a slug match the import leaves the household's section
     exactly as it is. Its name, icon and accent are not overwritten (the matched section
     is not even updated, only the items are filed in it), so its colour is not either:
     a set colour stays, and an unset one stays null rather than taking the archive's. */
  it("keeps the household's own section as it is on a slug match, colour included, as it does name and icon", async () => {
    const fixture = await createIntegrationFixture("portable-archive-colour-match");
    const archive = archivePayload({ sectionId: randomUUID(), itemId: randomUUID() });
    const [first] = archive.sections;
    const [kept] = await getDb().insert(sections).values({ householdId: fixture.household.id, slug: first.slug, name: "Mine", icon: "kite", position: 5 }).returning({ id: sections.id });
    await getDb().execute(sql`update sections set colour = 'devices' where id = ${kept.id}`);
    const [second] = await getDb().insert(sections).values({ householdId: fixture.household.id, slug: "second-match", name: "Other", position: 6 }).returning({ id: sections.id });
    const withColour = { ...archive, sections: [{ ...first, name: "Theirs", icon: "home", colour: "vehicles" }, { ...first, id: randomUUID(), slug: "second-match", name: "Theirs 2", colour: "services" }], items: [{ ...archive.items[0], sectionId: first.id }] };
    await importPortableArchive({ userId: fixture.users.owner.id, householdId: fixture.household.id, archive: archiveStream(await sealedArchive(Buffer.from(JSON.stringify(withColour)), passphrase)), passphrase, conflictItemIds: [] });
    const rows = await getDb().execute(sql`select id, name, icon, colour from sections where id in (${kept.id}, ${second.id})`) as unknown as Array<{ id: string; name: string; icon: string; colour: string | null }>;
    const byId = Object.fromEntries(rows.map((row) => [row.id, row]));
    expect(byId[kept.id]).toMatchObject({ name: "Mine", icon: "kite", colour: "devices" });
    expect(byId[second.id]).toMatchObject({ name: "Other", colour: null });
  });

  it("refuses an archive section whose colour is not one of the four, at parse, writing nothing", async () => {
    const fixture = await createIntegrationFixture("portable-archive-colour-bad");
    const archive = archivePayload({ sectionId: randomUUID(), itemId: randomUUID() });
    const bad = { ...archive, sections: archive.sections.map((one) => ({ ...one, colour: "sage" })) };
    const before = Object.keys(await colourBySlug(fixture.household.id)).length;
    await expect(importPortableArchive({ userId: fixture.users.owner.id, householdId: fixture.household.id, archive: archiveStream(await sealedArchive(Buffer.from(JSON.stringify(bad)), passphrase)), passphrase, conflictItemIds: [] }))
      .rejects.toMatchObject({ code: "archive_invalid", status: 422 });
    expect(Object.keys(await colourBySlug(fixture.household.id)).length).toBe(before);
  });
});

describe("the portable archive keeps an item's importance (#1463)", () => {
  type Fixture = Awaited<ReturnType<typeof createIntegrationFixture>>;

  async function addItem(fixture: Fixture, title: string, importance: "low" | "normal" | "high") {
    const [section] = await getDb().select({ id: items.sectionId }).from(items).where(eq(items.id, fixture.item.id));
    await applyWorkspaceCommand(fixture.users.owner.id, "portable-archive-importance-test", {
      type: "item.upsert",
      householdId: fixture.household.id,
      item: { id: randomUUID(), sectionId: section.id, title, currency: "GBP", importance },
    });
  }

  /** [title, importance] for every item in the household, sorted by title. */
  async function importanceByTitle(householdId: string) {
    const rows = await getDb().select({ id: items.id, titleEnc: items.titleEnc, importance: items.importance }).from(items).where(eq(items.householdId, householdId));
    const metadata = await openMetadataReader(householdId);
    return rows
      .map((row) => [metadata.text("items.title", row.id, { encrypted: row.titleEnc }).value, row.importance] as const)
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  }

  it("exports each item's level (and null for one never given one), and an import into a fresh household brings the same levels", async () => {
    const source = await createIntegrationFixture("portable-archive-importance-source");
    const target = await createIntegrationFixture("portable-archive-importance-target");
    await addItem(source, "Importance high", "high");
    await addItem(source, "Importance low", "low");
    const sourceLevels = await importanceByTitle(source.household.id);
    // the fixture's own item was never given one: it must come through as not set
    expect(sourceLevels.map(([, level]) => level).sort()).toEqual(["high", "low", null]);

    const archive = await createPortableArchive({ userId: source.users.owner.id, householdId: source.household.id, passphrase, includeDocuments: false });
    const { bytes } = await readPortableArchive(source.users.owner.id, archive.id);
    const encrypted = Buffer.from(bytes);
    const payload = v2PayloadOf(encrypted, passphrase) as unknown as { items: Array<{ title: string; importance?: string | null }> };
    const exported = Object.fromEntries(payload.items.map((one) => [one.title, one.importance ?? null]));
    expect(exported["Importance high"], "the export carries the level").toBe("high");
    expect(exported["Importance low"]).toBe("low");

    const result = await importPortableArchive({ userId: target.users.owner.id, householdId: target.household.id, archive: archiveStream(encrypted), passphrase, conflictItemIds: [] });
    expect(result.importedItems).toBe(3);
    const targetLevels = (await importanceByTitle(target.household.id)).filter(([title]) => String(title).startsWith("Importance "));
    expect(targetLevels).toEqual([["Importance high", "high"], ["Importance low", "low"]]);
  });
});

describe("an archive restores a document larger than the current upload limit (#1784 FR-1)", () => {
  const MIB = 1_048_576;

  /** Sets the administrator's upload limit, returning a restore for `finally`. */
  async function withUploadLimit(fixture: IntegrationFixture, bytes: number): Promise<() => Promise<void>> {
    const admin = fixture.users.admin.id;
    const before = await readUploadLimitSettings(admin);
    const lowered = await setUploadLimit(admin, before.version, bytes);
    return async () => { await setUploadLimit(admin, lowered.version, before.overrideBytes); };
  }

  it("restores a stored 2 MiB + 5 byte document after the upload limit was lowered to 1 MiB, byte for byte", async () => {
    const source = await createIntegrationFixture("portable-archive-over-upload-limit-source");
    const target = await createIntegrationFixture("portable-archive-over-upload-limit-target");
    // Stored under its own size, as a mail-filed attachment or an upload
    // before the limit was lowered leaves it.
    const bytes = paddedPdfOfSize(2 * MIB + 5);
    await seedStoredDocuments(source, [bytes]);
    const sha = createHash("sha256").update(bytes).digest("hex");
    const restore = await withUploadLimit(source, MIB);
    try {
      const archive = await createPortableArchive({ userId: source.users.owner.id, householdId: source.household.id, passphrase, includeDocuments: true });
      const { bytes: file } = await readPortableArchive(source.users.owner.id, archive.id);
      const encrypted = Buffer.from(file);
      const targetItemsBefore = await getDb().select({ id: items.id }).from(items).where(eq(items.householdId, target.household.id));

      const result = await importPortableArchive({
        userId: target.users.owner.id,
        householdId: target.household.id,
        archive: archiveStream(encrypted),
        passphrase,
        conflictItemIds: [],
      }).catch(async (error: unknown) => {
        const rows = await getDb().select({ outcome: portableArchiveImports.outcome }).from(portableArchiveImports).where(eq(portableArchiveImports.householdId, target.household.id));
        const after = await getDb().select({ id: items.id }).from(items).where(eq(items.householdId, target.household.id));
        throw new Error(`import refused: ${(error as { code?: string; status?: number; message?: string }).code} ${(error as { status?: number }).status} ${(error as Error).message}; import rows ${JSON.stringify(rows)}; target items ${after.length - targetItemsBefore.length} gained`);
      });

      expect(result).toEqual({ importedItems: 1, documentsExcluded: 0 });
      /* #1771: the restored hash is sealed, so the copy is found by its sealed value opening to it. */
      const metadata = await openMetadataReader(target.household.id);
      const restored = (await getDb().select({ id: documents.id, sizeBytes: documents.sizeBytes, contentSha256: documents.contentSha256, contentSha256Sealed: documents.contentSha256Sealed })
        .from(documents).where(eq(documents.householdId, target.household.id)))
        .filter((row) => (row.contentSha256 ?? metadata.text("documents.content_sha256", row.id, { encrypted: row.contentSha256Sealed }).value) === sha)
        .map((row) => ({ sizeBytes: row.sizeBytes }));
      expect(restored).toEqual([{ sizeBytes: 2 * MIB + 5 }]);
    } finally {
      await restore();
    }
  }, 60_000);
});

describe("an archive restores a stored PDF over the current page cap (#1801 A-F14)", () => {
  popplerIt(`restores a stored 101-page PDF, which the 100-page cap for new input would refuse, keeping its page count ${NEEDS_POPPLER}`, async () => {
    const source = await createIntegrationFixture("portable-archive-over-page-cap-source");
    const target = await createIntegrationFixture("portable-archive-over-page-cap-target");
    // Stored as an upload under the 1,000-page cap before #1436 left it: no check ran here.
    await seedStoredDocuments(source, [textPagesPdf(101)]);
    const archive = await createPortableArchive({ userId: source.users.owner.id, householdId: source.household.id, passphrase, includeDocuments: true });
    const { bytes: file } = await readPortableArchive(source.users.owner.id, archive.id);

    const result = await importPortableArchive({
      userId: target.users.owner.id,
      householdId: target.household.id,
      archive: archiveStream(Buffer.from(file)),
      passphrase,
      conflictItemIds: [],
    }).catch((error: unknown) => {
      throw new Error(`import refused: ${(error as { code?: string }).code} ${(error as { status?: number }).status} ${(error as Error).message}`);
    });

    expect(result).toEqual({ importedItems: 1, documentsExcluded: 0 });
    const rows = await getDb().execute(sql`select page_count from documents where household_id = ${target.household.id} and display_name = 'stored-0.pdf'`);
    expect((rows as unknown as Array<{ page_count: number | null }>).map((row) => row.page_count)).toEqual([101]);
  }, 60_000);
});
