import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SESSION_FIXTURE } from "../../web/src/lib/data/fixtures/workspace.js";
import { answerWith } from "../../web/src/lib/data/answer-with.js";

/*
 * #1384 (ruling, note 72326): an error names only what Orbit saw. This file
 * holds (a) the wording check of section 3: no reader-facing string in
 * web/src or web/static may carry a phrase that names a cause Orbit did not
 * observe, and (b) the plain-module assertions of section 4 (5 to 7, 9, 10):
 * the words of json(), unsavedWords, the held-scanner line, the relay's
 * unavailable state and ROTATE_UNKNOWN. The offline page, the home banner and
 * the relay panel are mounted in their own files.
 */

const ROOT = join(import.meta.dirname, "../..");

/** The ruling's forbidden phrases, lower case, with the typographic apostrophe folded to a straight one. */
export const FORBIDDEN = [
  "needs a connection",
  "check the connection",
  "check your connection",
  "when it is back",
  "could not be reached (",
  "have been notified",
  "has been notified",
  "it's not you",
  "reach your relay",
];

/**
 * Allowed phrases per file (path from the repo root, forward slashes).
 * door-state.js keeps "It's not you, it's us." for FAILED, the door state said
 * when something answered: #1978 (the door's UNREACHED state) landed, and the
 * ruling keeps the FAILED words as they are, so this entry stays.
 */
export const ALLOWED = {
  "web/src/lib/flight/door-state.js": ["it's not you"],
};

/** Source with comments removed: `<!-- -->`, `/* *​/`, and `//` that starts a comment (not the one in `https://`). @param {string} source */
export function stripComments(source) {
  return source
    .replace(/<!--[\s\S]*?-->/gu, (m) => m.replace(/[^\n]/gu, " "))
    .replace(/\/\*[\s\S]*?\*\//gu, (m) => m.replace(/[^\n]/gu, " "))
    .replace(/(^|\s)\/\/[^\n]*/gu, "$1");
}

/**
 * Every forbidden phrase in the text of a file, with its 1-based line.
 * @param {string} source
 * @param {string[]} [allowed]
 * @returns {{ line: number, phrase: string }[]}
 */
export function findForbidden(source, allowed = []) {
  const found = [];
  const lines = stripComments(source).replace(/[’‘]/gu, "'").toLowerCase().split("\n");
  lines.forEach((text, index) => {
    for (const phrase of FORBIDDEN) {
      if (allowed.includes(phrase)) continue;
      if (text.includes(phrase)) found.push({ line: index + 1, phrase });
    }
  });
  return found;
}

/** @param {string} dir @param {string[]} out */
function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      const rel = relative(ROOT, full).split(sep).join("/");
      if (rel === "web/src/lib/data/fixtures" || rel === "web/src/lib/tour") continue;
      walk(full, out);
    } else if (/\.(js|svelte|html)$/u.test(name) && !/\.test\./u.test(name)) {
      out.push(full);
    }
  }
  return out;
}

describe("the wording check (#1384 section 3)", () => {
  it("reports a forbidden phrase with its file and line", () => {
    const hits = findForbidden('const a = 1;\nconst words = "not saved — check your connection and try again";\n');
    expect(hits).toEqual([{ line: 2, phrase: "check your connection" }]);
    expect(`web/src/fixture.js:${hits[0].line}: ${hits[0].phrase}`).toBe("web/src/fixture.js:2: check your connection");
  });

  it("folds the typographic apostrophe, and ignores comments", () => {
    expect(findForbidden("const a = \"It’s not you, it’s us.\";")).toHaveLength(1);
    expect(findForbidden("// needs a connection\n/* check the connection */\n<!-- when it is back -->")).toEqual([]);
    expect(findForbidden('const u = "https://example.test/ needs a connection";')).toHaveLength(1);
  });

  it("honours a per-file allowance for one phrase only", () => {
    expect(findForbidden("It's not you", ["it's not you"])).toEqual([]);
    expect(findForbidden("It's not you. check the connection", ["it's not you"])).toEqual([{ line: 1, phrase: "check the connection" }]);
  });

  it("finds nothing in web/src or web/static beyond the allowlist", () => {
    const files = [...walk(join(ROOT, "web/src")), ...walk(join(ROOT, "web/static"))];
    expect(files.length).toBeGreaterThan(50);
    const report = [];
    for (const file of files) {
      const rel = relative(ROOT, file).split(sep).join("/");
      for (const hit of findForbidden(readFileSync(file, "utf8"), ALLOWED[rel])) report.push(`${rel}:${hit.line}: ${hit.phrase}`);
    }
    expect(report).toEqual([]);
  });

  it("the allowlist entry is needed: door-state.js still says it for FAILED", () => {
    const hits = findForbidden(readFileSync(join(ROOT, "web/src/lib/flight/door-state.js"), "utf8"));
    expect(hits.map((hit) => hit.phrase)).toContain("it's not you");
  });
});

/* ---------------------------------------------------------- json() (5) */

/** @param {{ ok: boolean, status: number, body?: unknown, parseFails?: boolean }} shape */
const fakeResponse = ({ ok, status, body, parseFails = false }) => ({
  ok,
  status,
  json: async () => {
    if (parseFails) throw new SyntaxError("Unexpected token < in JSON");
    return body;
  },
});

describe("json() wording (#1384 rows 3 and 4)", () => {
  it("a 502 with no body says it answered and did not say why", async () => {
    const { WorkspaceError, json } = await import("../../web/src/lib/data/workspace.js");
    const thrown = await json(fakeResponse({ ok: false, status: 502, parseFails: true })).then(() => null, (e) => e);
    expect(thrown).toBeInstanceOf(WorkspaceError);
    expect(thrown.message).toBe("Orbit answered 502 but didn't say why");
    expect(thrown.status).toBe(502);
  });

  it("a 200 whose body is <!doctype html> says the answer could not be read", async () => {
    const { WorkspaceError, json } = await import("../../web/src/lib/data/workspace.js");
    const thrown = await json(fakeResponse({ ok: true, status: 200, parseFails: true })).then(() => null, (e) => e);
    expect(thrown).toBeInstanceOf(WorkspaceError);
    expect(thrown.message).toBe("Orbit's answer couldn't be read (200)");
    expect(thrown.status).toBe(200);
  });

  it("a real Response with an html body is the same unreadable answer", async () => {
    const { json } = await import("../../web/src/lib/data/workspace.js");
    const thrown = await json(new Response("<!doctype html><title>x</title>", { status: 200 })).then(() => null, (e) => e);
    expect(thrown?.message).toBe("Orbit's answer couldn't be read (200)");
  });

  it("the 413 case and the envelope message are unchanged", async () => {
    const { json } = await import("../../web/src/lib/data/workspace.js");
    await expect(json(fakeResponse({ ok: false, status: 413, parseFails: true }))).rejects.toMatchObject({
      message: "That file is larger than this Orbit accepts", status: 413, code: "document_too_large",
    });
    await expect(json(fakeResponse({ ok: false, status: 422, body: { error: { message: "That name is taken", code: "name_taken" } } })))
      .rejects.toMatchObject({ message: "That name is taken", status: 422, code: "name_taken" });
  });
});

/* ---------------------------------------------------------- unsavedWords (6) */

describe("unsavedWords (#1384 row 5)", () => {
  const WORDS = "not saved — Orbit didn't answer; try again";

  it("a plain TypeError (a rejected fetch) and a 2xx WorkspaceError say Orbit did not answer", async () => {
    const { WorkspaceError, unsavedWords, UNREACHED_WORDS } = await import("../../web/src/lib/data/workspace.js");
    expect(UNREACHED_WORDS).toBe(WORDS);
    expect(unsavedWords(new TypeError("Failed to fetch"))).toBe(WORDS);
    expect(unsavedWords(new WorkspaceError("Orbit's answer couldn't be read (200)", { status: 200 }))).toBe(WORDS);
  });

  it("5xx and 4xx are unchanged", async () => {
    const { WorkspaceError, unsavedWords, notSavedWords, SERVER_FAULT_WORDS } = await import("../../web/src/lib/data/workspace.js");
    expect(unsavedWords(new WorkspaceError("boom", { status: 500 }))).toBe(SERVER_FAULT_WORDS);
    expect(SERVER_FAULT_WORDS).toBe("not saved — Orbit had a problem; try again");
    const coded = new WorkspaceError("boom", { status: 500, code: "some_code" });
    expect(unsavedWords(coded)).toBe(notSavedWords(coded));
    expect(unsavedWords(new WorkspaceError("nope", { status: 422, code: "name_taken" }))).toBeNull();
  });
});

/* ---------------------------------------------------------- document-read (7) */

describe("the held-scanner line (#1384 row 6)", () => {
  beforeEach(() => vi.resetModules());
  afterEach(() => vi.unstubAllGlobals());

  const file = () => new File([new Uint8Array([37, 80, 68, 70])], "policy.pdf", { type: "application/pdf" });
  const refusal = (code) => () => new Response(JSON.stringify({ error: { code, message: "scanner" } }), { status: 503, headers: { "content-type": "application/json" } });
  const stub = (answer) => vi.stubGlobal("fetch", vi.fn(async (url, init) => {
    if (String(url).includes("/api/auth/session")) return new Response(JSON.stringify(answerWith(SESSION_FIXTURE, { csrfToken: "t" })), { status: 200 });
    if (init?.method === "POST") return answer();
    throw new Error(`unexpected fetch: ${String(url)}`);
  }));

  it("document_scanner_unreachable says the file is held until the scanner is back, and never 'notified'", async () => {
    stub(refusal("document_scanner_unreachable"));
    const { readPickedDocument } = await import("../../web/src/lib/data/document-read.js");
    const page = await readPickedDocument("h1", file()).page;
    expect(page.why).toBe("The scanner couldn't be reached. The file is held until it's back.");
    expect(page.why).not.toContain("notified");
  });

  it("document_scanner_timeout is unchanged (WHY_SLOW)", async () => {
    stub(refusal("document_scanner_timeout"));
    const { readPickedDocument, WHY_SLOW } = await import("../../web/src/lib/data/document-read.js");
    expect((await readPickedDocument("h1", file()).page).why).toBe(WHY_SLOW);
  });
});

/* ---------------------------------------------------------- relay words (9, 10) */

describe("the relay's unavailable state (#1384 row 9)", () => {
  beforeEach(() => vi.resetModules());
  afterEach(() => vi.unstubAllGlobals());

  it("a failed relay read is drawn 'relay not read', in the shape and in the long line", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const href = String(url);
      if (href.includes("/api/auth/session")) return new Response("", { status: 503 });
      if (href.includes("/api/workspace")) return new Response(JSON.stringify({ workspace: { households: [], activeHouseholdId: null, fixtureToday: "2026-10-03" } }), { status: 200 });
      if (href.includes("/api/imap-inbox")) return new Response(JSON.stringify({ receipts: [] }), { status: 200 });
      return new Response("{}", { status: 503 });
    }));
    const { readSettingsScreen } = await import("../../web/src/lib/data/workspace.js");
    const { relayShape, RELAY_NOT_READ } = await import("../../web/src/routes/settings/relay-shape.js");
    const { relay } = await readSettingsScreen();
    expect(relay.status).toBe("relay not read");
    const shape = relayShape(relay);
    expect(shape.unavailable).toBe(true);
    expect(shape.status).toBe("relay not read");
    expect(RELAY_NOT_READ).toContain("couldn't read your relay");
    expect(RELAY_NOT_READ).not.toMatch(/unavailable|could not reach/u);
  });

  it("relayShape with unavailable: true yields the status it is given, 'relay not read'", async () => {
    const { relayShape } = await import("../../web/src/routes/settings/relay-shape.js");
    expect(relayShape(/** @type {any} */ ({ unavailable: true, status: "relay not read", address: "", ingest: "enabled" })).status).toBe("relay not read");
  });
});

describe("ROTATE_UNKNOWN (#1384 row 8)", () => {
  it("says Orbit did not answer, not that Orbit could not reach the relay", async () => {
    const { ROTATE_UNKNOWN } = await import("../../web/src/lib/data/workspace.js");
    expect(ROTATE_UNKNOWN).toBe("rotate not confirmed — Orbit didn't answer. reload to see your address");
  });
});
