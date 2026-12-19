import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { getDb } from "@/db";
import { items } from "@/db/schema";
import { openMetadataReader } from "@/server/metadata/fields";
import { cleanupIntegrationEnvironment, createIntegrationFixture } from "./support/fixtures";
import { callRouteForSession, loadRoute } from "./support/request-event";

/* #1977: the create form answers a lost save answer by sending the same draft
   id again. The server rules it relies on, proved against the real repository:
   a repeated create is refused as version_required and changes nothing; the
   same id is then accepted as an edit at version 2; a stale version is refused
   as version_conflict and changes nothing; current + 1 is accepted. */

const { POST: applyWorkspaceCommand } = await loadRoute("workspace/commands");

afterAll(async () => {
  await cleanupIntegrationEnvironment();
});

const commandUrl = "http://127.0.0.1:3000/api/workspace/commands";
type Fixture = Awaited<ReturnType<typeof createIntegrationFixture>>;
type Session = Awaited<ReturnType<Fixture["session"]>>;

function send(session: Session, body: Record<string, unknown>) {
  return callRouteForSession(applyWorkspaceCommand, session, {
    url: commandUrl,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** An item.upsert; a create when `version` is omitted, an edit when given. */
function upsert(fixture: Fixture, itemId: string, title: string, version?: number) {
  return {
    type: "item.upsert",
    householdId: fixture.household.id,
    item: {
      id: itemId, sectionId: fixture.section.id, title, currency: "GBP",
      dueDate: "2026-11-02", recurrenceMonths: 12, importance: "normal",
      ...(version === undefined ? {} : { version }),
    },
  };
}

/** The stored title (decrypted the way the existing item tests do) and version. */
async function stored(householdId: string, id: string) {
  const [found] = await getDb().select({ titleEnc: items.titleEnc, version: items.version })
    .from(items).where(eq(items.id, id));
  const reader = await openMetadataReader(householdId);
  return { title: reader.text("items.title", id, { encrypted: found?.titleEnc ?? null }).value, version: found?.version };
}

async function setup(label: string) {
  const fixture = await createIntegrationFixture(label);
  const member = await fixture.session("owner");
  return { fixture, member, itemId: randomUUID() };
}

describe("a retried create is refused, then accepted as an edit (#1977)", () => {
  it("1. the first create is stored as version 1 with the first title", async () => {
    const { fixture, member, itemId } = await setup("retry-edit-create");
    const response = await send(member, upsert(fixture, itemId, "First title"));
    expect(response.status).toBe(200);
    expect(await stored(fixture.household.id, itemId)).toEqual({ title: "First title", version: 1 });
  });

  it("2. the same create sent again is refused 409 version_required and changes nothing", async () => {
    const { fixture, member, itemId } = await setup("retry-edit-refused");
    expect((await send(member, upsert(fixture, itemId, "First title"))).status).toBe(200);

    const again = await send(member, upsert(fixture, itemId, "Second title"));
    expect(again.status).toBe(409);
    expect((await again.json()).error).toMatchObject({ code: "version_required" });
    expect(await stored(fixture.household.id, itemId)).toEqual({ title: "First title", version: 1 });
  });

  it("3. after the refusal, the same id sent as an edit at version 2 is accepted", async () => {
    const { fixture, member, itemId } = await setup("retry-edit-accepted");
    expect((await send(member, upsert(fixture, itemId, "First title"))).status).toBe(200);
    expect((await send(member, upsert(fixture, itemId, "Second title"))).status).toBe(409);

    const edit = await send(member, upsert(fixture, itemId, "Edited title", 2));
    expect(edit.status).toBe(200);
    expect(await stored(fixture.household.id, itemId)).toEqual({ title: "Edited title", version: 2 });
  });

  it("4. a send at version 2 when the item is already at version 2 is refused 409 version_conflict", async () => {
    const { fixture, member, itemId } = await setup("retry-edit-conflict");
    expect((await send(member, upsert(fixture, itemId, "First title"))).status).toBe(200);
    expect((await send(member, upsert(fixture, itemId, "Landed edit", 2))).status).toBe(200);

    const stale = await send(member, upsert(fixture, itemId, "Refused edit", 2));
    expect(stale.status).toBe(409);
    expect((await stale.json()).error).toMatchObject({ code: "version_conflict" });
    expect(await stored(fixture.household.id, itemId)).toEqual({ title: "Landed edit", version: 2 });
  });

  it("5. after that conflict, a send at current + 1 (version 3) is accepted and stored", async () => {
    const { fixture, member, itemId } = await setup("retry-edit-current-plus-one");
    expect((await send(member, upsert(fixture, itemId, "First title"))).status).toBe(200);
    expect((await send(member, upsert(fixture, itemId, "Landed edit", 2))).status).toBe(200);
    expect((await send(member, upsert(fixture, itemId, "Refused edit", 2))).status).toBe(409);

    const next = await send(member, upsert(fixture, itemId, "Third title", 3));
    expect(next.status).toBe(200);
    expect(await stored(fixture.household.id, itemId)).toEqual({ title: "Third title", version: 3 });
  });
});
