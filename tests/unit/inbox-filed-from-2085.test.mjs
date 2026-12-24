import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { Window } from "happy-dom";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { nextTurn } from "../../scripts/test-wait.mjs";
import { svelteCompile } from "../support/svelte-compiled.mjs";

/*
 * #2085: a filed entry in the Inbox names the document it came from.
 *
 * The server sends `documentName` (first filed document, or null) and
 * `documentCount` per filed entry (src/server/mail-in/imap-inbox.ts, the
 * MailFiledItem rows). The page must print, after "from":
 *   - one document: its name;
 *   - several: the first name and "+ N more" (N = documentCount - 1);
 *   - none: "forwarded email".
 * The entries here are server-shaped ({itemId, householdId, title, itemStatus,
 * documentName, documentCount, filedAt}), not the old fixture's
 * `sourceDocument`, so the fixture cannot hide the gap again.
 *
 * Mounts the real inbox/+page.svelte in happy-dom exactly as
 * inbox-screens-landed-then-reread.test.mjs does (stand-ins for the
 * server-reading module and browser-only parts).
 */

const ROOT = path.resolve(import.meta.dirname, "../..");
const web = createRequire(path.join(ROOT, "web/package.json"));
const compile = await svelteCompile({ compiler: true });
const url = (/** @type {string} */ file) => pathToFileURL(file).href;
// chunk-inputs: web/src/routes/inbox/+page.svelte pnpm-lock.yaml
const nativeImport = (/** @type {string} */ specifier) => import(/* @vite-ignore */ specifier);

const DOM_GLOBALS = [
  "window", "document", "Node", "Element", "HTMLElement", "SVGElement", "DocumentFragment", "Text", "Comment",
  "HTMLTemplateElement", "HTMLInputElement", "HTMLButtonElement", "HTMLAnchorElement", "Event", "CustomEvent",
  "MouseEvent", "KeyboardEvent", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame",
  "MutationObserver", "navigator", "location", "history", "sessionStorage", "localStorage", "customElements", "NodeFilter", "Range", "ShadowRoot",
  "matchMedia", "ResizeObserver", "IntersectionObserver", "PointerEvent", "FocusEvent", "AbortController",
];
const win = new Window({ url: "http://orbit.invalid/inbox" });
for (const key of Object.getOwnPropertyNames(win)) if (/^(HTML|SVG)\w*Element$/u.test(key)) DOM_GLOBALS.push(key);
for (const key of DOM_GLOBALS) {
  const value = /** @type {any} */ (win)[key];
  if (value === undefined) continue;
  Object.defineProperty(globalThis, key, { value: typeof value === "function" && !/^[A-Z]/u.test(key) ? value.bind(win) : value, configurable: true, writable: true });
}
Object.defineProperty(globalThis, "window", { value: globalThis, configurable: true, writable: true });
for (const key of ["addEventListener", "removeEventListener", "dispatchEvent"]) {
  Object.defineProperty(globalThis, key, { value: /** @type {any} */ (win)[key].bind(win), configurable: true, writable: true });
}

const SRC = path.join(ROOT, "web/src");

/** @type {string} */
let dir;
/** @type {typeof import("svelte").mount} */
let mount;
/** @type {typeof import("svelte").flushSync} */
let flushSync;
/** @type {typeof import("svelte").unmount} */
let unmount;
/** @type {any} */
let Page;

/** The stand-ins, by the module the sources import ("$lib/..." from web/src/lib). */
const STUBS = {
  "$lib/data/workspace.js": `
    export const readInboxScreen = () => globalThis.__readInbox();
    export const dismissReceipt = (id) => globalThis.__dismissReceipt(id);
    export const approveWithOperation = () => { throw new Error("not under test"); };
    export const wordsOf = (error, fallback) => (error instanceof Error ? error.message : fallback);`,
  "$lib/Chrome.svelte": `<script>let { user = null, current = "", household = null } = $props();</script>`,
  "$lib/sky.js": `export const fillStarTiles = () => {}; export const seededRng = () => () => 0.5; export const TILED_LAYERS = []; export const TILED_SEED = 1;`,
  "$lib/motion.js": `export const prefersReducedMotion = () => true; export const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";`,
  "$lib/pocket/wake.js": `export const wake = (...args) => { globalThis.__wakes.push(args); };`,
  "$lib/pocket/ReviewSheet.svelte": `<script>let { open = $bindable(false) } = $props();</script>`,
  "$lib/pocket/Sheet.svelte": `<script>let { open = $bindable(false) } = $props();</script>`,
  "$lib/pocket/StagedPage.svelte": `<script>let { href = "" } = $props();</script>`,
  "$lib/pocket/Sky.svelte": `<script></script>`,
  "$app/paths": `export const resolve = (p) => p;`,
};

/** @type {Map<string, string>} source file -> compiled copy */
const built = new Map();
/** @param {string} spec @param {string} from */
function resolveSource(spec, from) {
  if (spec.startsWith("$lib/")) return path.join(SRC, "lib", spec.slice(5));
  return path.resolve(path.dirname(from), spec);
}
/** The stand-in's name for a source the stubs replace, whichever way it was imported. @param {string} resolved */
function stubNameOf(resolved) {
  const name = "$lib/" + path.relative(path.join(SRC, "lib"), resolved).split(path.sep).join("/");
  return name in STUBS ? name : null;
}
const CLIENT = () => url(web.resolve("svelte").replace(/index-server\.js$/u, "index-client.js"));
const SVELTE_SRC = () => path.dirname(web.resolve("svelte"));
const RUNTIME = () => ({
  svelte: CLIENT(),
  "svelte/internal/client": url(web.resolve("svelte/internal/client")),
  "svelte/internal/disclose-version": url(web.resolve("svelte/internal/disclose-version")),
  "svelte/internal/flags/legacy": url(web.resolve("svelte/internal/flags/legacy")),
  "svelte/internal/flags/async": url(web.resolve("svelte/internal/flags/async")),
  /* the browser build: the server build's SvelteMap is not reactive */
  "svelte/reactivity": url(path.join(SVELTE_SRC(), "reactivity/index-client.js")),
  "svelte/animate": url(web.resolve("svelte/animate")),
  "svelte/easing": url(web.resolve("svelte/easing")),
  "svelte/transition": url(web.resolve("svelte/transition")),
});

/** Copy (compiling .svelte) a source file and, recursively, what it imports. @param {string} file */
function load(file) {
  const known = built.get(file);
  if (known) return known;
  const out = path.join(dir, String(built.size) + "-" + path.basename(file).replace(/\.svelte$/u, "") + ".mjs");
  built.set(file, out);
  let code = readFileSync(file, "utf8");
  if (file.endsWith(".svelte")) code = compile(code, { generate: "client", filename: file, dev: false }).js.code;
  const runtime = /** @type {Record<string, string>} */ (RUNTIME());
  code = code.replace(/((?:from|import)\s*\(?\s*)(["'])([^"'\n]+)\2/gu, (whole, lead, quote, spec) => {
    if (spec in runtime) return `${lead}${quote}${runtime[spec]}${quote}`;
    if (spec.endsWith(".css")) return `${lead}${quote}${url(stub("css"))}${quote}`;
    if (spec in STUBS) return `${lead}${quote}${url(stub(spec))}${quote}`;
    if (spec.startsWith("$lib/") || spec.startsWith(".")) {
      const resolved = resolveSource(spec, file);
      const stubbed = stubNameOf(resolved);
      if (stubbed) return `${lead}${quote}${url(stub(stubbed))}${quote}`;
      return `${lead}${quote}${url(load(resolved))}${quote}`;
    }
    return whole;
  });
  writeFileSync(out, code);
  return out;
}
/** @param {string} spec */
function stub(spec) {
  const out = path.join(dir, "stub-" + spec.replace(/[^a-z]+/giu, "-") + (spec.endsWith(".svelte") ? ".svelte.mjs" : ".mjs"));
  const body = /** @type {Record<string, string>} */ (STUBS)[spec] ?? "export {};";
  if (spec.endsWith(".svelte")) {
    writeFileSync(out, compile(body, { generate: "client", filename: "stub.svelte" }).js.code.replace(/(["'])(svelte[^"'\n]*)\1/gu, (w, q, s) => (/** @type {any} */ (RUNTIME())[s] ? JSON.stringify(/** @type {any} */ (RUNTIME())[s]) : w)));
  } else writeFileSync(out, body);
  return out;
}

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "orbit-inbox-landed-"));
  mkdirSync(dir, { recursive: true });
  ({ mount, unmount, flushSync } = await nativeImport(CLIENT()));
  Page = (await nativeImport(url(load(path.join(SRC, "routes/inbox/+page.svelte"))))).default;
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** @type {Array<() => void>} */
let cleanups = [];
beforeEach(() => {
  /** @type {any} */ (globalThis).__wakes = [];
});
afterEach(() => {
  for (const undo of cleanups.splice(0)) undo();
  for (const hook of ["__readInbox", "__dismissReceipt", "__wakes"]) delete (/** @type {any} */ (globalThis))[hook];
  document.body.innerHTML = "";
});


const filedEntry = (/** @type {Record<string, unknown>} */ over) => ({
  itemId: "i1", householdId: "h1", title: "House insurance", itemStatus: "active",
  documentName: "House-Insurance.pdf", documentCount: 1, filedAt: "2026-12-08T09:30:00Z", band: "calm", ...over,
});

/** @param {any[]} filed */
function screen(filed) {
  return {
    filed,
    user: { id: "u1", displayName: "Ada", email: "ada@example.invalid" },
    household: null,
    households: [{ id: "h1", name: "Home", sections: [], items: [] }],
    primary: "h1",
    today: "2026-12-08",
    now: "2026-12-08T12:00:00Z",
    relay: { address: "orbit@example.invalid", status: "listening" },
    retention: { receiptDays: 45 },
    lastCaught: null,
    review: [],
    reading: [],
    failed: [],
    suggestions: [],
  };
}

const FLUSH = async () => { for (let i = 0; i < 8; i += 1) await nextTurn(); };

/** Mount the page on a read that answers `filed`; the filed line of the first entry. @param {any[]} filed */
async function fromLine(filed) {
  /** @type {any} */ (globalThis).__readInbox = async () => screen(filed);
  const target = document.body.appendChild(document.createElement("div"));
  const mounted = mount(Page, { target, props: {} });
  cleanups.push(() => unmount(mounted));
  flushSync();
  await FLUSH();
  flushSync();
  const row = document.querySelector(".inbox-page .column > .filed a.item");
  expect(row, "the filed entry is on screen").not.toBeNull();
  return (row?.querySelector(".flex span")?.textContent ?? "").replace(/\s+/g, " ").trim();
}

describe("inbox filed list: the 'from' line (#2085)", () => {
  it("one document: from its name", async () => {
    const line = await fromLine([filedEntry({})]);
    expect(line).toMatch(/^from House-Insurance\.pdf · added /);
  });

  it("several documents: the first name and + N more", async () => {
    const line = await fromLine([filedEntry({ documentName: "House-Insurance.pdf", documentCount: 3 })]);
    expect(line).toMatch(/^from House-Insurance\.pdf \+ ?2 more · added /);
  });

  it("no document: from forwarded email", async () => {
    const line = await fromLine([filedEntry({ documentName: null, documentCount: 0 })]);
    expect(line).toMatch(/^from forwarded email · added /);
  });
});

/* #1357: the engine sends filedAt null for an entry with no filing date. The
   line then has no "added", on the desk and on the phone, and nothing throws. */
describe("inbox filed list: an entry with no filing date (#1357)", () => {
  /** The phone's filed rows, as their text. */
  const pocketRows = () => [...document.querySelectorAll(".pki-rows .pki-slot")].map((row) => (row.textContent ?? "").replace(/\s+/g, " ").trim());

  it("a null filedAt draws without 'added' and without throwing, on the desk and the phone", async () => {
    const line = await fromLine([filedEntry({ filedAt: null })]);
    expect(line).toBe("from House-Insurance.pdf");
    const rows = pocketRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain("House-Insurance.pdf");
    expect(rows[0]).not.toContain("added");
  });

  it("a dated entry still shows 'added', on the desk and the phone", async () => {
    const line = await fromLine([filedEntry({})]);
    expect(line).toMatch(/ · added /);
    expect(pocketRows()[0]).toContain("added");
  });
});
