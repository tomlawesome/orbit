import { readFileSync } from "node:fs";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Per-route request body limits (#1285): adapter-node's BODY_SIZE_LIMIT is
 * one number for every route, and its 512 KB default refused every document
 * over 512 KB with a 500. The image now turns it off (Infinity, #1390), and
 * the request pipeline (web/src/hooks.server.js and the engine's router, through
 * src/server/http/body-limit.ts) holds each route to its own: the document
 * upload routes to the administrator's upload limit, everything else to a
 * small one. An over-limit body is a 413, never a 500.
 */
const COLD_IMPORT_TIMEOUT_MS = 30_000;
const MIB = 1_048_576;

const mocks = vi.hoisted(() => ({ uploadLimit: 50 * 1_048_576, uploadLimitFails: false }));
vi.mock("orbit/server/upload-limit", () => ({
  readEffectiveUploadLimit: async () => {
    if (mocks.uploadLimitFails) throw new Error("database unavailable");
    return mocks.uploadLimit;
  },
}));

import { appErrorResponse } from "orbit/lib/app-error";
import { V1_MAX_ARCHIVE_CIPHERTEXT_CHARACTERS, maxArchiveFileBytes } from "orbit/server/portable-archive-limits";
import {
  SMALL_BODY_LIMIT,
  archiveBodyLimit,
  bodyLimitFor,
  discardBody,
  limitRequestBody,
} from "../../src/server/http/body-limit.ts";
import { until } from "../../scripts/test-wait.mjs";

const PREVIEW = "/api/households/[householdId]/item-document-preview";
const INSPECTION = "/api/households/[householdId]/item-document-inspection";
const ITEM_DOCUMENTS = "/api/households/[householdId]/items/[itemId]/documents";
/* #1316: the stage route for a create's document is an upload route too. */
const STAGE_DOCUMENT = "/api/households/[householdId]/documents";
const readLimit = async () => mocks.uploadLimit;

/** @param {number} size @param {{ declare?: boolean }} [options] */
function post(size, { declare = true } = {}) {
  const bytes = new Uint8Array(size);
  const body = declare ? bytes : new ReadableStream({
    start(controller) {
      for (let at = 0; at < size; at += 64 * 1024) controller.enqueue(bytes.subarray(at, at + 64 * 1024));
      controller.close();
    },
  });
  return new Request("http://127.0.0.1:3000/api/anything", {
    method: "POST",
    headers: declare ? { "content-length": String(size), "content-type": "application/octet-stream" } : { "content-type": "application/octet-stream" },
    body,
    duplex: "half",
  });
}

beforeEach(() => {
  mocks.uploadLimit = 50 * MIB;
  mocks.uploadLimitFails = false;
});

describe("which limit a route gets", () => {
  it("holds every document upload route to the administrator's upload limit", async () => {
    mocks.uploadLimit = 3 * MIB;
    for (const route of [PREVIEW, INSPECTION, ITEM_DOCUMENTS, STAGE_DOCUMENT]) {
      await expect(bodyLimitFor(route, readLimit)).resolves.toMatchObject({ limit: 3 * MIB, code: "document_too_large" });
    }
  });

  it("lets an upload route through to its own check when the limit cannot be read", async () => {
    await expect(bodyLimitFor(PREVIEW, async () => { throw new Error("no database"); }))
      .resolves.toMatchObject({ limit: 100 * MIB, code: "document_too_large" });
  });

  it("gives every route but the upload and archive routes the small limit", async () => {
    await expect(bodyLimitFor("/api/admin/contact", readLimit)).resolves.toMatchObject({ limit: SMALL_BODY_LIMIT, code: "request_too_large" });
    await expect(bodyLimitFor(null, readLimit)).resolves.toMatchObject({ limit: SMALL_BODY_LIMIT });
  });

  it("lets through the largest v1 archive import the import accepts, well past 101 MiB (#1290)", async () => {
    /* The body the import screen sends for an archive at the format's cap:
       the encrypted archive as the export wrote it, at the longest ciphertext
       the import accepts, plus the largest conflict list the route allows. The
       ciphertext is measured, not built: a 171 MiB string proves nothing more. */
    const conflictItemIds = Array.from({ length: 10_000 }, () => "00000000-0000-4000-8000-000000000000");
    const archive = { version: 1, algorithm: "aes-256-gcm", kdf: "scrypt", salt: "s".repeat(22), iv: "i".repeat(16), authTag: "t".repeat(22), ciphertext: "" };
    const envelope = JSON.stringify({ householdId: conflictItemIds[0], archive, passphrase: "p".repeat(256), conflictItemIds, currentPassword: "c".repeat(1_024) });
    const largestBody = Buffer.byteLength(envelope) + V1_MAX_ARCHIVE_CIPHERTEXT_CHARACTERS;
    expect(largestBody).toBeGreaterThan(101 * MIB);
    for (const route of ["/api/portable-archives/import", "/api/portable-archives/preview"]) {
      const rule = await bodyLimitFor(route, readLimit);
      expect(rule.limit).toBeGreaterThanOrEqual(largestBody);
    }
  });

  it("gives the archive routes the largest v2 archive the configuration allows, plus the small limit (#1390)", async () => {
    /* No document key in the unit lane, so the configuration cannot be read
       and the default 5 GiB quota's figure applies. */
    const expected = maxArchiveFileBytes({ householdQuotaBytes: 5 * 1_073_741_824 }) + SMALL_BODY_LIMIT;
    expect(archiveBodyLimit()).toBe(expected);
    for (const route of ["/api/portable-archives/import", "/api/portable-archives/preview"]) {
      await expect(bodyLimitFor(route, readLimit)).resolves.toMatchObject({ limit: expected });
    }
  });

  it("keeps the small limit above the 512 KB every route has run under until now", () => {
    expect(SMALL_BODY_LIMIT).toBeGreaterThan(512 * 1024);
  });

  it("leaves the image's server-wide BODY_SIZE_LIMIT off, so this module is the one gate (#1390)", () => {
    const dockerfile = readFileSync(new URL("../../Dockerfile", import.meta.url), "utf8");
    expect(dockerfile).toMatch(/^ENV BODY_SIZE_LIMIT=Infinity$/m);
  });
});

describe("holding a request to its limit", () => {
  const upload = { limit: 50 * MIB, code: "document_too_large", message: "That document exceeds the configured size limit" };
  const small = { limit: SMALL_BODY_LIMIT, code: "request_too_large", message: "That request is too large" };

  it("passes a 1.5 MB document untouched under the default limit", async () => {
    const request = post(1.5 * MIB);
    expect(limitRequestBody(request, upload)).toBe(request);
  });

  it("refuses a declared upload over the limit with a 413 before reading it", async () => {
    const answer = limitRequestBody(post(2 * MIB), { ...upload, limit: MIB });
    expect(answer).toBeInstanceOf(Response);
    expect(answer.status).toBe(413);
    // The refused body is read and thrown away, not abandoned: no "close" demand on the connection.
    expect(answer.headers.get("connection")).toBeNull();
    await expect(answer.json()).resolves.toMatchObject({ error: { code: "document_too_large" } });
  });

  it("refuses a large declared body to an ordinary route with a 413", async () => {
    const answer = limitRequestBody(post(2 * MIB), small);
    expect(answer.status).toBe(413);
    expect(answer.headers.get("connection")).toBeNull();
    await expect(answer.json()).resolves.toMatchObject({ error: { code: "request_too_large" } });
  });

  it("reads an over-declared body to its end and throws it away after the 413 is returned", async () => {
    const chunks = 6;
    let pulled = 0;
    let closed = false;
    let cancelled = false;
    const body = new ReadableStream({
      pull(controller) {
        if (pulled < chunks) {
          pulled += 1;
          controller.enqueue(new Uint8Array(64 * 1024));
        } else {
          closed = true;
          controller.close();
        }
      },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    const request = new Request("http://127.0.0.1:3000/api/anything", {
      method: "POST",
      headers: { "content-length": String(2 * MIB), "content-type": "application/octet-stream" },
      body,
      duplex: "half",
    });

    const answer = limitRequestBody(request, small);

    expect(answer).toBeInstanceOf(Response);
    expect(answer.status).toBe(413);
    await until("the refused body is drained", () => closed);
    expect(pulled).toBe(chunks);
    expect(closed).toBe(true);
    expect(cancelled).toBe(false);
  });

  it("counts a body with no declared length as it streams, and refuses it at the limit with a 413", async () => {
    const held = limitRequestBody(post(2 * MIB, { declare: false }), small);
    expect(held).toBeInstanceOf(Request);
    const failure = await held.arrayBuffer().then(() => null, (error) => error);
    expect(failure).toMatchObject({ code: "request_too_large", status: 413 });
    expect(appErrorResponse(failure).status).toBe(413);
  });

  it("delivers an undeclared body under the limit in full", async () => {
    const held = limitRequestBody(post(700 * 1024, { declare: false }), small);
    expect((await held.arrayBuffer()).byteLength).toBe(700 * 1024);
  });
});

describe("discarding an unread body", () => {
  const url = "http://127.0.0.1:3000/api/anything";

  it("reads a stream to its end", async () => {
    let pulled = 0;
    let closed = false;
    const body = new ReadableStream({
      pull(controller) {
        if (pulled < 4) {
          pulled += 1;
          controller.enqueue(new Uint8Array(1024));
        } else {
          closed = true;
          controller.close();
        }
      },
    }, { highWaterMark: 0 });
    const request = new Request(url, { method: "POST", body, duplex: "half" });

    await discardBody(request);

    expect(pulled).toBe(4);
    expect(closed).toBe(true);
  });

  it("never rejects, even when the stream errors", async () => {
    let pulls = 0;
    const body = new ReadableStream({
      pull(controller) {
        pulls += 1;
        if (pulls === 1) controller.enqueue(new Uint8Array(1024));
        else controller.error(new Error("the client went away"));
      },
    }, { highWaterMark: 0 });
    const request = new Request(url, { method: "POST", body, duplex: "half" });

    await expect((async () => discardBody(request))()).resolves.not.toThrow();
    expect(pulls).toBeGreaterThanOrEqual(2);
  });

  it("does nothing for a request with no body", async () => {
    const request = new Request(url, { method: "POST" });
    expect(request.body).toBeNull();

    await expect((async () => discardBody(request))()).resolves.not.toThrow();
    expect(request.bodyUsed).toBe(false);
  });
});

describe("the request pipeline (hooks.server.js)", () => {
  /** @type {import("@sveltejs/kit").Handle} */
  let handle;
  beforeAll(async () => {
    ({ handle } = await import("../../web/src/hooks.server.js"));
  }, COLD_IMPORT_TIMEOUT_MS);

  /** @param {string} routeId @param {Request} request */
  async function through(routeId, request) {
    const resolve = vi.fn(async (event) => new Response(String((await event.request.arrayBuffer()).byteLength)));
    const response = await handle({ event: { request, route: { id: routeId }, url: new URL(request.url) }, resolve });
    return { response, resolved: resolve.mock.calls.length > 0 };
  }

  it("lets a 1.5 MB document reach the upload route", async () => {
    const { response, resolved } = await through(ITEM_DOCUMENTS, post(1.5 * MIB));
    expect(resolved).toBe(true);
    expect(await response.text()).toBe(String(1.5 * MIB));
  });

  it("answers 413 document_too_large for an upload over the administrator's limit, without resolving", async () => {
    mocks.uploadLimit = MIB;
    const { response, resolved } = await through(PREVIEW, post(1.5 * MIB));
    expect(resolved).toBe(false);
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "document_too_large" } });
  });

  it("answers 413 for a large body to a route that is not an upload", async () => {
    const { response, resolved } = await through("/api/admin/contact", post(2 * MIB));
    expect(resolved).toBe(false);
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "request_too_large" } });
  });
});
