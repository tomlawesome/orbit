import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SESSION_FIXTURE } from "../../web/src/lib/data/fixtures/workspace.js";
import { answerWith } from "../../web/src/lib/data/answer-with.js";

/*
 * #1459: Orbit knows when document reading is off (no TIKA_URL). The browser
 * is told by a capability flag, `documentReading`, and passes it to
 * readPickedDocument as `{ documentReading }`. Off: the inspection route is
 * never called, the page-one preview and its virus scan still are, and the
 * read settles as "attached, nothing read" rather than "could not read".
 * On (or not stated): nothing changes.
 */

const file = () => new File([new Uint8Array([37, 80, 68, 70])], "policy.pdf", { type: "application/pdf" });

/** @type {string[]} */
let posted = [];

function stubFetch() {
  posted = [];
  vi.stubGlobal("fetch", vi.fn(async (url, init) => {
    const href = String(url);
    if (href.includes("/api/auth/session")) {
      return new Response(JSON.stringify(answerWith(SESSION_FIXTURE, { csrfToken: "t" })), { status: 200 });
    }
    if (init?.method === "POST") {
      posted.push(href);
      if (href.includes("item-document-inspection")) {
        return new Response(JSON.stringify({ extracted: true, suggestions: [], attachmentDisposition: "attachable" }), {
          status: 200, headers: { "content-type": "application/json" },
        });
      }
      return new Response("nope", { status: 500 });
    }
    throw new Error(`unexpected fetch: ${href}`);
  }));
}

beforeEach(() => { vi.resetModules(); stubFetch(); });
afterEach(() => vi.unstubAllGlobals());

const inspections = () => posted.filter((href) => href.includes("item-document-inspection"));

describe("#1459: readPickedDocument and the documentReading flag", () => {
  it("sends no read request when document reading is off, and the outcome is not a failed read", async () => {
    const { readPickedDocument, CAP_UNREAD, CAP_ATTACHED, captionOf } = await import("../../web/src/lib/data/document-read.js");
    const { read } = readPickedDocument("h1", file(), { documentReading: false });
    const outcome = await read;

    expect(inspections()).toHaveLength(0);
    expect(outcome.kind).not.toBe("unread");
    expect(outcome.kind).not.toBe("refused");
    expect(JSON.stringify(outcome)).not.toContain(CAP_UNREAD);
    /* T-Q3 (#1463): and it settles as attached, worded as such. */
    expect(outcome.kind).toBe("attached");
    expect(captionOf(outcome)).toBe(CAP_ATTACHED);
  });

  it("still asks for page one (which carries the virus scan) when document reading is off", async () => {
    const { readPickedDocument } = await import("../../web/src/lib/data/document-read.js");
    const { page, read } = readPickedDocument("h1", file(), { documentReading: false });
    await Promise.all([page, read]);
    expect(posted.some((href) => href.includes("item-document-preview"))).toBe(true);
  });

  it("sends the read request when document reading is on", async () => {
    const { readPickedDocument } = await import("../../web/src/lib/data/document-read.js");
    const { read } = readPickedDocument("h1", file(), { documentReading: true });
    const outcome = await read;
    expect(inspections()).toHaveLength(1);
    expect(outcome.kind).toBe("read");
  });

  it("sends the read request when the flag is not stated, as before", async () => {
    const { readPickedDocument } = await import("../../web/src/lib/data/document-read.js");
    const { read } = readPickedDocument("h1", file());
    await read;
    expect(inspections()).toHaveLength(1);
  });
});

describe("#1459: the drop zone copy", () => {
  const page = readFileSync(resolve(import.meta.dirname, "../../web/src/routes/create/+page.svelte"), "utf8");

  it("says the file is attached as it is, for an install with reading off", () => {
    expect(page).toContain("The file is attached to the item as it is.");
  });

  it("with reading on, the main line says exactly 'drop a document' and the about-to-drop line exactly 'nothing is saved until you say'", () => {
    const main = page.slice(page.indexOf('class="dz-main"'), page.indexOf('class="dz-hint'));
    expect(main).toMatch(/<span data-when="rest">drop a document<\/span>/u);
    expect(main).not.toContain("we'll read");
    expect(page).toMatch(/<span data-when="lock">nothing is saved until you say<\/span>/u);
    expect(page).not.toContain("orbit will read what it can");
  });

  it("no line of the drop zone markup says 'read what'", () => {
    const zone = page.slice(page.indexOf('id="dropzone"'), page.indexOf('class="dz-held"'));
    expect(zone.length).toBeGreaterThan(200);
    expect(zone).toContain("dz-main");
    expect(zone).toContain('data-when="lock"');
    expect(zone).not.toContain("read what");
  });

  it("with reading on, the hint at rest and while dragging is exactly 'PDF or photo' and never says email, with no line about what is read", () => {
    expect(page).toMatch(/data-when="rest">PDF or photo<\/span>/u);
    expect(page).toMatch(/data-when="arm">PDF or photo<\/span>/u);
    // Only the hint line under the zone; the main line and the reading-off
    // hint are other spans with the same data-when values.
    const hintBlock = page.slice(page.indexOf('class="dz-hint'), page.indexOf('class="dz-held"'));
    expect(hintBlock).not.toMatch(/email/iu);
    expect(page).not.toContain("extracted automatically");
    expect(page).not.toContain("bring it to this box");
    expect(page).not.toContain("PDF or email");
  });
});

describe("#1459: the home page drop zone copy", () => {
  const home = readFileSync(resolve(import.meta.dirname, "../../web/src/routes/home/+page.svelte"), "utf8");
  const line = home.split("\n").find((one) => one.includes('id="cdrop"')) ?? "";

  it("says the file is attached as it is when reading is off", () => {
    expect(line).toContain("documentReading === false");
    expect(line).toContain('"drop a document here — it is attached as it is"');
  });

  it("with reading on, says exactly 'drop a document here' and promises no reading", () => {
    expect(line).toContain('"drop a document here"');
    expect(line).not.toContain("read what");
    expect(line).not.toContain("we'll read");
  });
});

describe("#1459: the lane does not claim a read when reading is off", () => {
  const src = (p) => readFileSync(resolve(import.meta.dirname, "../../web/src/routes/create", p), "utf8");

  it("the desk lane starts with a checking heading, why-text and the attached caption", () => {
    const lane = src("create.behaviour.js");
    expect(lane).toContain("resetLane(file, documentReading)");
    expect(lane).toContain("reading ? READING_HEAD : CHECKING_HEAD");
    expect(lane).toContain("reading ? CAP_READING : CAP_ATTACHED");
  });

  it("the pocket's first picked state and its heading follow the flag", () => {
    const pocket = src("pocket.svelte");
    expect(pocket).toContain("documentReading ? undefined : CHECKING_HEAD");
    expect(pocket).toContain("documentReading ? CAP_READING : CAP_ATTACHED");
    expect(src("EntryForm.svelte")).toContain("picked.head ?? READING_HEAD");
  });

  it("the checking words promise no reading", async () => {
    const { CHECKING_HEAD, WHY_CHECKING, CAP_ATTACHED } = await import("../../web/src/lib/data/document-read.js");
    expect(`${CHECKING_HEAD} ${WHY_CHECKING} ${CAP_ATTACHED}`).not.toMatch(/reading|read\b/iu);
  });
});
