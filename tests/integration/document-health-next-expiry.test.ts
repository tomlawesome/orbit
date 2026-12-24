import { createHash, randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { getDb } from "@/db";
import { documents, documentStagingObjects } from "@/db/schema";
import { getDocumentHealth } from "@/server/document-health";
import { cleanupIntegrationEnvironment, createIntegrationFixture } from "./support/fixtures";

/*
 * `scanRecovery.nextExpiryAt` is the soonest `recoveryExpiresAt` of any
 * staging object, taken with a raw `min()`. A raw value has no column decoder,
 * so it came back as text and the answer was always null. Fixed moments, never
 * `now`. The staging table is shared by the whole database and files run one
 * at a time here, so each case first clears it, as the dedicated rows of this
 * file are the only ones that may be there while it is measured.
 */

afterAll(async () => {
  await cleanupIntegrationEnvironment();
});

const nextExpiryAt = async () => JSON.parse(JSON.stringify(await getDocumentHealth())).scanRecovery.nextExpiryAt as string | null;

const stage = async (householdId: string, expiresAt: Date) => {
  const documentId = randomUUID();
  await getDb().insert(documents).values({
    id: documentId, householdId, itemId: null, displayName: `expiry-${documentId}`,
    mediaType: "application/pdf", sizeBytes: 10, contentSha256: createHash("sha256").update(documentId).digest("hex"),
    lifecycle: "scanning", scanStatus: "error",
  });
  await getDb().insert(documentStagingObjects).values({
    documentId, storageKey: `staging/${documentId}`, ciphertextSize: 10, envelopeVersion: 1,
    contentIv: "iv", contentAuthTag: "tag", wrappedDek: "dek", wrapIv: "wiv", wrapAuthTag: "wtag", keyId: "key",
    status: "pending", recoveryExpiresAt: expiresAt,
  });
};

describe("scanRecovery.nextExpiryAt", () => {
  it("is null with no staging object", async () => {
    await getDb().delete(documentStagingObjects);
    expect(await nextExpiryAt()).toBeNull();
  });

  it("is the ISO text of the sooner of two expiries", async () => {
    const fixture = await createIntegrationFixture("health-next-expiry");
    try {
      await getDb().delete(documentStagingObjects);
      await stage(fixture.household.id, new Date("2031-09-09T09:09:09.456Z"));
      await stage(fixture.household.id, new Date("2030-02-03T04:05:06.789Z"));
      expect(await nextExpiryAt()).toBe("2030-02-03T04:05:06.789Z");
    } finally {
      await getDb().delete(documentStagingObjects);
      await fixture.cleanup();
    }
  });
});
