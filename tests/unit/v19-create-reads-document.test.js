// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextTurn } from "../../scripts/test-wait.mjs";
import { SESSION_FIXTURE } from "../../web/src/lib/data/fixtures/workspace.js";
import { answerWith } from "../../web/src/lib/data/answer-with.js";

/*
 * #1245, the other half: a document picked on the desk's /create is read
 * the moment it is picked, the way design/v19/create-v3.html's `doc` → `snap`
 * walk and design/owner-decisions.md §14 ratified — the lanes split, "Focusing
 * on the anomaly" breathes, and page one lands on the top sheet as soon as it
 * is drawn, while the inspection (scan + extraction) runs alongside. The sheet
 * used to be a sketched British Gas placeholder that nothing ever reached.
 *
 * The two client helpers are driven here with a stubbed fetch, the way
 * v19-create-attaches-document.test.js drives `attachItemDocument`; the form
 * has no import surface a plain test can mount, so its behaviour is pinned
 * against the file's own text and tests/e2e/v19-create.spec.ts proves the
 * journey.
 */

/* The desk form's own behaviour module is mounted in the last describe below
   on a minimal copy of its markup, with the read's outcome handed in by the
   test: only readPickedDocument is replaced, and only while a test sets
   `nextReads`; every other test in this file meets the real helper. */
/** @type {Array<{ page: unknown, read: unknown }>} */
const nextReads = [];
vi.mock("$app/navigation", () => ({ goto: async () => {} }));
vi.mock("$lib/data/workspace.js", async (importOriginal) => ({
  ...(await importOriginal()),
  activeHousehold: async () => ({ id: "hh-1", currency: "GBP", sections: [{ id: "s-home", name: "Home", accent: "a", visible: true }] }),
  checkDraftCommand: async () => null,
  readReminders: async () => ({ firstWarningDays: null, finalWarningDays: null }),
}));
vi.mock("$lib/data/document-read.js", async (importOriginal) => {
  const real = /** @type {Record<string, unknown>} */ (await importOriginal());
  return {
    ...real,
    readPickedDocument: (/** @type {unknown[]} */ ...args) =>
      nextReads.length ? nextReads.shift() : /** @type {Function} */ (real.readPickedDocument)(...args),
  };
});

const here = (/** @type {string} */ rel) => readFileSync(resolve(import.meta.dirname, rel), "utf8");

/** @type {{ url: string, init: RequestInit }[]} */
let posts = [];

/** @param {(href: string) => Response} answer */
function stubFetch(answer) {
  posts = [];
  vi.stubGlobal("fetch", vi.fn(async (url, init) => {
    const href = String(url);
    if (href.includes("/api/auth/session")) {
      return new Response(JSON.stringify(answerWith(SESSION_FIXTURE, { csrfToken: `t${posts.length}` })), { status: 200 });
    }
    if (init?.method === "POST") {
      posts.push({ url: href, init });
      return answer(href);
    }
    throw new Error(`unexpected fetch: ${href}`);
  }));
}

const file = () => new File([new Uint8Array([37, 80, 68, 70])], "my policy.pdf", { type: "application/pdf" });

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: vi.fn(() => "blob:page-one"), revokeObjectURL: vi.fn() }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * The preview route's NDJSON answer (ADR-0033 step 5): the scan's line, then
 * the picture's (or an error line).
 * @param {unknown[]} events
 */
const ndjson = (events) => new Response(events.map((one) => `${JSON.stringify(one)}\n`).join(""), {
  status: 200, headers: { "content-type": "application/x-ndjson; charset=utf-8" },
});
const b64 = (/** @type {number[]} */ bytes) => Buffer.from(bytes).toString("base64");

describe("#1245: previewPickedDocument draws page one of a picked file before any item exists", () => {
  it("posts the bytes to the household's pre-attachment preview route and hands back a picture", async () => {
    stubFetch(() => ndjson([
      { stage: "scanned", scanned: true },
      { stage: "preview", mediaType: "image/jpeg", bytes: b64([0xff, 0xd8, 0xff]) },
    ]));
    const { previewPickedDocument } = await import("../../web/src/lib/data/workspace.js");
    const picked = file();
    const preview = await previewPickedDocument("h 1", picked);

    expect(preview).toEqual({ url: "blob:page-one", scanned: true });
    const blob = /** @type {Blob} */ (vi.mocked(URL.createObjectURL).mock.calls[0][0]);
    expect(blob.type).toBe("image/jpeg");
    expect([...new Uint8Array(await blob.arrayBuffer())]).toEqual([0xff, 0xd8, 0xff]);
    expect(posts).toHaveLength(1);
    expect(posts[0].url).toBe("/api/households/h%201/item-document-preview");
    expect(posts[0].init.body).toBe(picked);
    expect(posts[0].init.headers).toMatchObject({
      "content-type": "application/pdf",
      "x-csrf-token": "t0",
      "x-orbit-filename": "my%20policy.pdf",
      "x-orbit-declared-bytes": "4",
    });
  });

  it("says when the page was drawn without a scan", async () => {
    stubFetch(() => ndjson([{ stage: "scanned", scanned: false }, { stage: "preview", mediaType: "image/png", bytes: b64([1]) }]));
    const { previewPickedDocument } = await import("../../web/src/lib/data/workspace.js");
    await expect(previewPickedDocument("h1", file())).resolves.toMatchObject({ scanned: false });
  });

  it("throws the server's own refusal, so the lane can say so", async () => {
    stubFetch(() => new Response(JSON.stringify({ error: { code: "document_preview_unsupported", message: "Orbit cannot show a picture of this document" } }), { status: 415 }));
    const { previewPickedDocument } = await import("../../web/src/lib/data/workspace.js");
    await expect(previewPickedDocument("h1", file())).rejects.toMatchObject({ code: "document_preview_unsupported" });
  });
});

describe("ADR-0033 step 5: previewPickedDocument reads the preview stream a stage at a time", () => {
  it("reports the scan the moment its line arrives, before the picture", async () => {
    /** @type {(text: string) => void} */
    let push = () => {};
    /** @type {() => void} */
    let end = () => {};
    const body = new ReadableStream({
      start(controller) {
        const encoder = new TextEncoder();
        push = (text) => controller.enqueue(encoder.encode(text));
        end = () => controller.close();
      },
    });
    stubFetch(() => new Response(body, { status: 200, headers: { "content-type": "application/x-ndjson" } }));
    const { previewPickedDocument } = await import("../../web/src/lib/data/workspace.js");
    /** @type {unknown[]} */
    const stages = [];
    /** @type {() => void} */
    let scannedSeen = () => {};
    const seen = new Promise((resolve) => { scannedSeen = () => resolve(undefined); });
    const preview = previewPickedDocument("h1", file(), {
      onStage: (stage, detail) => { stages.push([stage, detail]); scannedSeen(); },
    });

    push('{"stage":"scanned",');
    push('"scanned":true}\n');
    await seen;
    expect(stages).toEqual([["scanned", { scanned: true }]]);
    expect(URL.createObjectURL).not.toHaveBeenCalled();

    push(`${JSON.stringify({ stage: "preview", mediaType: "image/png", bytes: b64([137, 80]) })}\n`);
    end();
    await expect(preview).resolves.toEqual({ url: "blob:page-one", scanned: true });
    expect(stages).toHaveLength(1);
  });

  it("throws the server's own words from an error line after the scan", async () => {
    stubFetch(() => ndjson([
      { stage: "scanned", scanned: true },
      { error: { code: "document_preview_failed", message: "Orbit could not draw that document" } },
    ]));
    const { previewPickedDocument } = await import("../../web/src/lib/data/workspace.js");
    const onStage = vi.fn();
    await expect(previewPickedDocument("h1", file(), { onStage })).rejects.toMatchObject({
      name: "WorkspaceError", code: "document_preview_failed", message: "Orbit could not draw that document",
    });
    expect(onStage).toHaveBeenCalledWith("scanned", { scanned: true });
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it("refuses a picture of any type but PNG, JPEG or SVG", async () => {
    stubFetch(() => ndjson([{ stage: "scanned", scanned: true }, { stage: "preview", mediaType: "text/html", bytes: b64([60]) }]));
    const { previewPickedDocument } = await import("../../web/src/lib/data/workspace.js");
    await expect(previewPickedDocument("h1", file())).rejects.toMatchObject({ code: "document_preview_failed" });
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it("says Orbit could not be reached when the stream ends without a picture, or is not NDJSON", async () => {
    stubFetch(() => ndjson([{ stage: "scanned", scanned: true }]));
    const { previewPickedDocument } = await import("../../web/src/lib/data/workspace.js");
    await expect(previewPickedDocument("h1", file())).rejects.toThrow("Orbit's answer couldn't be read (200)");

    stubFetch(() => new Response("<html>offline</html>", { status: 200, headers: { "content-type": "text/html" } }));
    await expect(previewPickedDocument("h1", file())).rejects.toThrow("Orbit's answer couldn't be read (200)");
  });
});

describe("#1245: inspectPickedDocument starts the read alongside the picture", () => {
  it("posts the same bytes to the household's inspection route and returns its suggestions", async () => {
    stubFetch(() => new Response(JSON.stringify({
      extracted: true, suggestions: [{ field: "provider", value: "Safe Cover", source: "document_text", confidence: "medium" }],
      attachmentDisposition: "attachable", reason: "supported_structure",
    }), { status: 200 }));
    const { inspectPickedDocument } = await import("../../web/src/lib/data/workspace.js");
    const result = await inspectPickedDocument("h1", file());
    expect(result.suggestions).toEqual([{ field: "provider", value: "Safe Cover", source: "document_text", confidence: "medium" }]);
    expect(posts[0].url).toBe("/api/households/h1/item-document-inspection");
    expect(posts[0].init.headers).toMatchObject({ "x-orbit-filename": "my%20policy.pdf", "x-orbit-declared-bytes": "4" });
  });

  it("retries a stale CSRF token once", async () => {
    let first = true;
    stubFetch(() => {
      if (first) { first = false; return new Response("{}", { status: 403 }); }
      return new Response(JSON.stringify({ extracted: false, suggestions: [], attachmentDisposition: "attachable", reason: "supported_structure" }), { status: 200 });
    });
    const { inspectPickedDocument } = await import("../../web/src/lib/data/workspace.js");
    await inspectPickedDocument("h1", file());
    expect(posts).toHaveLength(2);
  });
});

describe("#1245: the desk form reads the document the moment it is picked", () => {
  const behaviour = here("../../web/src/routes/create/create.behaviour.js");
  const page = here("../../web/src/routes/create/+page.svelte");
  const css = here("../../web/src/routes/create/create.css");
  const shared = here("../../web/src/lib/data/document-read.js");
  const takeFile = behaviour.slice(behaviour.indexOf("function takeFile"), behaviour.indexOf('on(dropzone, "click"'));

  it("starts the picture and the inspection together from the pick, not from the save", () => {
    /* #1279: both requests start in $lib/data/document-read.js, shared
       with the phone's form, and the desk calls it from the pick. */
    /* #1354: the desk's read runs in readDocument, through the shared controller. */
    expect(behaviour).toMatch(/reader\.start\(file, \{/u);
    expect(takeFile).toMatch(/readDocument\(file\)/u);
    expect(shared).toMatch(/previewPickedDocument\(/u);
    expect(shared).toMatch(/inspectPickedDocument\(/u);
    const submitHandler = behaviour.slice(behaviour.indexOf('on(card, "submit"'));
    expect(submitHandler).not.toMatch(/readPickedDocument|previewPickedDocument|inspectPickedDocument/u);
  });

  it("lands the top sheet (body.snap, create-v3's own state) when the picture arrives", () => {
    expect(behaviour).toMatch(/classList\.add\("snap"\)/u);
    expect(behaviour).not.toMatch(/`body\.snap` is never\s+added/u);
  });

  it("draws the real page on the sheet, where the sketched placeholder used to sit", () => {
    expect(page).not.toMatch(/sketched placeholder/u);
    expect(page).not.toMatch(/viewBox="0 0 300 424"/u);
    expect(page).toMatch(/<img id="sheet-page"/u);
    /* #1468 (b33986ca): the document sheet's rules skip the chooser card, which also carries `.sheet`. */
    expect(css).toMatch(/\.create-page \.sheet:not\(\.chooser\) img\{/u);
  });

  it("keeps the ratified copy: the lane reads 'Reading your document' until the page is up, then 'Page one'", () => {
    expect(page).toMatch(/>Reading your document</u);
    expect(page).toMatch(/Focusing on the anomaly/u);
    expect(shared).toMatch(/"Page one"/u);
    expect(page).toMatch(/Page one of the file you added/u);
  });

  it("says the virus check is under way, then that the preview is being made (ADR-0033 step 5)", () => {
    expect(shared).toMatch(/"Checking this file for viruses…"/u);
    expect(shared).toMatch(/"No viruses found\. Making a preview…"/u);
    expect(shared).toMatch(/"Making a preview…"/u);
    expect(behaviour).toMatch(/focusline\.textContent = FOCUS_SCANNING;/u);
    expect(behaviour).toMatch(/focusline\.textContent = lineAfterScan\(scanned\);/u);
    expect(behaviour).toMatch(/reader\.start\(file, \{ householdId, documentReading, readAfter: gate\.promise/u);
    expect(here("../../web/src/routes/create/read-controller.svelte.js")).toMatch(/export const lineAfterScan = focusAfterScan;/u);
  });

  it("[1316 W1-F3] a second pick clears the first read's suggestions before the lane resets, as the pocket's does", () => {
    const body = behaviour.slice(behaviour.indexOf("async function readDocument"));
    const cleared = body.indexOf("clearSuggestions()");
    const reset = body.indexOf("resetLane(file, documentReading)");
    expect(reset).toBeGreaterThan(-1);
    expect(cleared).toBeGreaterThan(-1);
    expect(cleared).toBeLessThan(reset);
  });

  it("offers 'not this one', which drops the file and what it suggested", () => {
    expect(page).toMatch(/id="rc-drop"[^>]*>not this one</u);
    expect(behaviour).toMatch(/on\(dropFile, "click"/u);
  });
});

describe("[1316] a suggested value someone has begun editing is theirs, not the document's", () => {
  const MARKUP = `
    <form id="card" novalidate>
      <div id="disclose">
        <div id="types"><button type="button" data-type="service" aria-pressed="false">service</button></div>
        <div id="sections"></div>
        <div id="field-date"><input id="f-date" type="date"></div>
        <div class="f-recur"><select id="f-recur"><option value="0">once</option></select>
          <input id="f-recur-months" hidden></div>
        <div id="field-cost"><input id="f-cost"></div>
        <div id="field-provider"><input id="f-provider"></div>
        <div id="field-ref"><input id="f-ref"></div>
        <textarea id="f-notes"></textarea>
        <select id="f-reminder"><option value="14">14</option></select>
      </div>
      <input id="f-name">
      <div id="dropzone"></div><span id="dz-held-name"></span><span id="dz-held-size"></span><div id="dz-live"></div>
      <div class="save-row"><div class="save-note" id="save-note"></div>
        <button type="submit" class="btn-primary">Add to orbit</button></div>
    </form>
    <div id="readcard"></div><div id="read-head"></div><div id="focusline"></div><div id="focuswhy"></div>
    <img id="sheet-page"><div id="rc-capline"></div><div id="rc-honest"></div><div id="rc-file"></div>
    <div id="rc-size"></div><div id="rc-refused"></div><div id="rc-scan"></div><button id="rc-drop" type="button"></button><div id="docnote"></div>
  `;

  const reads = (/** @type {{ field: string, value: string }[]} */ suggestions) => ({
    page: Promise.resolve({ kind: "up", url: "blob:page-one", scanned: true }),
    read: Promise.resolve({ kind: "read", extracted: true, suggestions, message: "" }),
  });
  const settle = async () => { for (let turn = 0; turn < 20; turn += 1) await nextTurn(); };
  const pick = async (/** @type {string} */ name) => {
    const picker = /** @type {HTMLInputElement} */ (document.querySelector('#card input[type="file"]'));
    Object.defineProperty(picker, "files", { configurable: true, value: [new File([new Uint8Array([37, 80, 68, 70])], name, { type: "application/pdf" })] });
    picker.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
  };

  /** @type {{ teardown: () => void } | null} */
  let mounted = null;
  beforeEach(() => {
    nextReads.length = 0;
    document.body.innerHTML = MARKUP;
  });
  afterEach(() => {
    mounted?.teardown();
    mounted = null;
    document.body.className = "";
  });

  it("keeps what was typed over a suggestion when a second file, with nothing to suggest, is picked", async () => {
    const { mountCreate } = await import("../../web/src/routes/create/create.behaviour.js");
    mounted = mountCreate();
    await settle();
    const field = /** @type {HTMLElement} */ (document.getElementById("field-provider"));
    const provider = /** @type {HTMLInputElement} */ (document.getElementById("f-provider"));

    nextReads.push(reads([{ field: "provider", value: "British Gas" }]));
    await pick("first.pdf");
    expect(provider.value).toBe("British Gas");
    expect(field.classList.contains("sugg")).toBe(true);

    // Someone starts editing the suggestion, without pressing accept.
    provider.value = "British Gas Ltd";
    provider.dispatchEvent(new Event("input", { bubbles: true }));

    nextReads.push(reads([]));
    await pick("second.pdf");
    expect(provider.value).toBe("British Gas Ltd");
    expect(field.classList.contains("sugg")).toBe(false);
  });
});
