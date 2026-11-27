// @vitest-environment happy-dom
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { landOnSettings, settingsAnswer, showOnly } from "./support/settings-relay-mount.mjs";
import { RELAY_FIXTURE } from "../../web/src/lib/data/fixtures/relay.js";

/*
 * #1991 (ruling, note 72611): what the relay's five error lines say. Orbit
 * never asked the relay, so no line says "could not reach your relay". One
 * function, notDoneWords(what, error), picks the words:
 *   1. a WorkspaceError with words: the words, led by "<what> — " unless they
 *      already begin "not <word> —";
 *   2. no words, status below 400 (a 2xx that was not JSON): "Orbit's answer couldn't be read";
 *   3. no words, status 400 or more: "Orbit answered <status> but didn't say why";
 *   4. anything else (a rejected fetch): "Orbit didn't answer".
 * Written from the ruling alone, before the code. The screens are mounted as in
 * v19-mail-sender-rows-1650.test.mjs (real components over a stubbed server).
 */

/* ---- stand-ins for the parts that are not under test ----------------------- */

const media = vi.hoisted(() => ({ pocket: false }));
vi.mock("../../web/src/lib/pocket/media.js", () => ({
  POCKET_QUERY: "(max-width: 839.98px), (max-height: 479.98px)",
  isPocket: () => media.pocket,
}));
const wake = vi.hoisted(() => vi.fn());
vi.mock("../../web/src/lib/pocket/wake.js", () => ({
  WAKE_HOLD_MS: 4000,
  wake: (...args) => wake(...args),
  dismissWake: () => {},
  undoWake: () => {},
  subscribeWake: () => () => {},
}));
vi.mock("../../web/src/lib/backdrops/satellites.js", () => ({ mountSatellites: () => () => {} }));
vi.mock("../../web/src/lib/Chrome.svelte", () => ({ default: () => {} }));
vi.mock("../../web/src/lib/PageSky.svelte", () => ({ default: () => {} }));
vi.mock("../../web/src/lib/pocket/Sheet.svelte", () => ({ default: () => {} }));
vi.mock("../../web/src/lib/tour/watch.js", () => ({ watchTour: () => () => {} }));
vi.mock("../../web/src/lib/push/alerts.js", () => ({ alertsSupported: () => false, syncAlerts: async () => {}, enableAlerts: async () => {}, disableAlerts: async () => {} }));
vi.mock("../../web/src/lib/pocket/Sky.svelte", () => ({ default: () => {} }));
vi.mock("../../web/src/lib/PageSky.svelte", () => ({ default: () => {} }));
/* ArmButton is drawn for real: the phone's remove is one (#1810 W-S). */
vi.mock("../../web/src/lib/pocket/FailedRow.svelte", () => ({ default: () => {} }));

/** The svelte files above, by path under web/src: written into compiled code as they are. */
const STAND_INS = new Set(["lib/Chrome.svelte", "lib/pocket/Sky.svelte", "lib/pocket/FailedRow.svelte", "lib/PageSky.svelte", "lib/PageSky.svelte", "lib/pocket/Sheet.svelte"]);

/* ---- compiling the screen -------------------------------------------------- */

const web = resolve(import.meta.dirname, "../../web");
const svelteSrc = join(web, "node_modules/svelte/src");
const quoted = (/** @type {string} */ path) => JSON.stringify(path);
/** @type {string} */
let compiledDir;
/** @type {string} */
let compiledPage;
/** @type {Map<string, string>} */
const compiledFiles = new Map();
/** @type {(source: string, options: object) => { js: { code: string } }} */
let compile;

/** Where Svelte's own runtime lives, for the specifiers compiled code uses. */
function svelteTarget(/** @type {string} */ spec) {
  if (spec === "svelte") return join(svelteSrc, "index-client.js");
  if (spec.startsWith("svelte/internal/")) {
    const rest = spec.slice("svelte/internal/".length);
    return join(svelteSrc, "internal", rest === "client" ? "client/index.js" : `${rest}.js`);
  }
  if (spec === "svelte/reactivity" || spec === "svelte/store") return join(svelteSrc, spec.slice("svelte/".length), "index-client.js");
  return join(svelteSrc, spec.slice("svelte/".length), "index.js");
}

/** Points every import in compiled code at a file the test can load. */
function relink(/** @type {string} */ code, /** @type {string} */ fromFile) {
  return code.replace(/(\bfrom\s*|\bimport\s*)(["'])([^"'\n]+)\2/gu, (whole, lead, _quote, spec) => {
    if (spec === "$app/navigation") return `${lead}${quoted(join(compiledDir, "navigation.mjs"))}`;
    if (spec === "$app/paths") return `${lead}${quoted(join(compiledDir, "paths.mjs"))}`;
    if (spec === "$app/state") return `${lead}${quoted(join(compiledDir, "state.mjs"))}`;
    if (spec === "svelte" || spec.startsWith("svelte/")) return `${lead}${quoted(svelteTarget(spec))}`;
    if (spec.endsWith(".css")) return `${lead}${quoted(join(compiledDir, "empty.mjs"))}`;
    const target = spec.startsWith("$lib/")
      ? join(web, "src/lib", spec.slice("$lib/".length))
      : spec.startsWith(".") ? resolve(dirname(fromFile), spec) : null;
    if (target === null) return whole;
    if (!target.endsWith(".svelte")) return `${lead}${quoted(target)}`;
    return `${lead}${quoted(STAND_INS.has(target.slice(join(web, "src/").length)) ? target : compileSvelte(target))}`;
  });
}

function compileSvelte(/** @type {string} */ file) {
  const known = compiledFiles.get(file);
  if (known) return known;
  const out = join(compiledDir, `${compiledFiles.size}-${basename(file).replace(/[^\w.]/gu, "_")}.mjs`);
  compiledFiles.set(file, out);
  const code = compile(readFileSync(file, "utf8"), { filename: file, generate: "client", dev: false }).js.code;
  writeFileSync(out, relink(code, file));
  return out;
}

beforeAll(async () => {
  ({ compile } = await import(pathToFileURL(join(svelteSrc, "compiler/index.js")).href));
  /* Inside the checkout (tmp/ is git-ignored), so the module resolves Svelte,
     the $lib alias and the vitest transforms the way any web/ module does. */
  mkdirSync(resolve(import.meta.dirname, "../../tmp"), { recursive: true });
  compiledDir = mkdtempSync(resolve(import.meta.dirname, "../../tmp/relay-wording-1991-"));
  writeFileSync(join(compiledDir, "empty.mjs"), "export {};");
  writeFileSync(join(compiledDir, "navigation.mjs"), "export const beforeNavigate = () => {}; export const afterNavigate = () => {}; export const onNavigate = () => {}; export const goto = async () => {}; export const invalidate = async () => {}; export const invalidateAll = async () => {};");
  writeFileSync(join(compiledDir, "paths.mjs"), "export const resolve = (path) => path; export const base = '';");
  writeFileSync(
    join(compiledDir, "state.mjs"),
    "export const page = { get url() { return new URL(window.location.href); }, params: {}, data: {}, status: 200, error: null };",
  );
  compiledPage = compileSvelte(join(web, "src/routes/settings/+page.svelte"));
});
afterAll(() => { rmSync(compiledDir, { recursive: true, force: true }); });


/* ---- the stubbed server ---------------------------------------------------- */

const ADDRESS = "ned.harlow@example.test";
const SECOND = "ned.second@example.test";
const json = (/** @type {unknown} */ body, status = 200) => new Response(JSON.stringify(body), { status });
const refusal = (/** @type {number} */ status, /** @type {string} */ code, /** @type {string} */ message) =>
  json({ error: { code, message } }, status);
const SEEDED = { id: "row-seeded", address: ADDRESS, source: "account", verified: true, verificationPending: false, expiresAt: null, daysLeft: null };
const extra = (/** @type {string} */ address) => ({
  id: `row-${address.split("@")[0]}`, address, source: "manual", verified: false, verificationPending: false, expiresAt: null, daysLeft: 9,
});

function relayBody(/** @type {any[]} */ senders) {
  return {
    relay: {
      ...RELAY_FIXTURE.relay,
      listening: "connected · listening",
      sender: senders.find((row) => row.source !== "manual") ?? null,
      senders,
    },
  };
}

/** @type {{ relay: any, calls: { href: string, method: string }[], answer: (call: { href: string, method: string }) => Promise<Response> | Response }} */
let server;

function stubServer() {
  server = { relay: relayBody([SEEDED]), calls: [], answer: () => { throw new TypeError("Failed to fetch"); } };
  vi.stubGlobal("fetch", vi.fn(async (url, init) => {
    const href = String(url);
    const method = init?.method ?? "GET";
    if (href.includes("/api/auth/session")) return json({ user: { id: "u1" }, csrfToken: "t1" });
    const screen = settingsAnswer(href, { receipts: [] });
    if (screen) return screen;
    if (href.endsWith("/api/settings/mail-relay") && method === "GET") return json(server.relay);
    /* Every write the screen can make here (add, remove, pause, resume) gets the test's answer. */
    if (href.includes("/api/settings/mail-relay") && method !== "GET") {
      server.calls.push({ href, method });
      return server.answer({ href, method });
    }
    return json({ error: { code: "unavailable", message: "not today" } }, 503);
  }));
}


/** @type {(() => void) | null} */
let unmountScreen = null;

beforeEach(() => {
  vi.resetModules();
  media.pocket = false;
  wake.mockClear();
  landOnSettings();
  stubServer();
});
afterEach(() => {
  unmountScreen?.();
  unmountScreen = null;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

/** The screen follows the phone query's `change`; this lets a test fire it. */
const mediaWatchers = new Set();
const phoneQuery = {
  get matches() { return media.pocket; },
  media: "(max-width: 839.98px), (max-height: 479.98px)",
  addEventListener: (/** @type {string} */ _type, /** @type {() => void} */ handler) => { mediaWatchers.add(handler); },
  removeEventListener: (/** @type {string} */ _type, /** @type {() => void} */ handler) => { mediaWatchers.delete(handler); },
  addListener: () => {},
  removeListener: () => {},
};
const settle = async () => {
  const { flushSync } = await import(pathToFileURL(join(svelteSrc, "index-client.js")).href);
  for (let turn = 0; turn < 6; turn += 1) {
    await new Promise((done) => setTimeout(done, 0));
    flushSync();
  }
};

/**
 * Mounts the settings mail screen over the relay read the server gives for
 * `sender`, in the desk or the phone layout, landing on `search`.
 */
async function mountScreen(/** @type {{ sender: object | null, senders?: object[], pocket: boolean, ingest?: string }} */ { sender, senders, pocket, ingest }) {
  media.pocket = pocket;
  mediaWatchers.clear();
  window.matchMedia = /** @type {any} */ (() => phoneQuery);
  server.relay = relayBody(senders ?? (sender ? [sender] : []));
  if (ingest) server.relay.relay.ingest = ingest;
  landOnSettings();
  const { mount, unmount } = await import(pathToFileURL(join(svelteSrc, "index-client.js")).href);
  const { default: Page } = await import(/* @vite-ignore */ compiledPage);
  const component = mount(Page, {
    target: document.body,
    props: { data: { fixtures: false } },
  });
  unmountScreen = () => unmount(component);
  await settle();
  showOnly(pocket);
}

const text = (/** @type {Element | null | undefined} */ element) => (element?.textContent ?? "").replace(/\s+/gu, " ").trim();
const buttons = () => [...document.querySelectorAll("button")];
/* A button's words at rest: an ArmButton (the phone's remove, #1810 W-S)
   carries its armed words beside them, unseen until armed. */
const label = (/** @type {Element} */ button) => text(button.querySelector(".rest") ?? button);
const buttonSaying = (/** @type {string} */ words) => buttons().find((one) => label(one) === words) ?? null;
const allText = () => text(document.body);

/** What a labelled row of the card says: the desk's `.kv`, the phone's `.rl-field`. */
function rowSays(/** @type {string} */ label) {
  const leaf = [...document.querySelectorAll("body *")].find((one) => one.children.length === 0 && text(one) === label);
  if (!leaf) return null;
  const row = leaf.closest(".kv, .rl-field") ?? leaf.parentElement;
  return text(row).replace(label, "").trim();
}

const alerts = () => [...document.querySelectorAll('[role="alert"]')];
const alertSaying = (/** @type {string} */ words) => alerts().find((one) => text(one) === words) ?? null;

const press = async (/** @type {string} */ label) => {
  const button = buttonSaying(label);
  expect(button, `a "${label}" button is on screen`).not.toBeNull();
  /** @type {HTMLButtonElement} */ (button).focus();
  /** @type {HTMLButtonElement} */ (button).click();
  await settle();
};

const isHeld = (/** @type {Element} */ button) =>
  /** @type {HTMLButtonElement} */ (button).disabled || button.getAttribute("aria-disabled") === "true";


/* ---- reading the rows ------------------------------------------------------ */

/** The row of the card that holds `address` (and no other of the given addresses): the walk up stops before a second address. */
function rowOf(/** @type {string} */ address, /** @type {string[]} */ all) {
  const leaf = [...document.querySelectorAll("body *")].find((one) => one.children.length === 0 && text(one) === address);
  if (!leaf) return null;
  const others = all.filter((one) => one !== address);
  let row = leaf;
  while (row.parentElement && row.parentElement !== document.body
    && !others.some((other) => text(row.parentElement).includes(other))
    && !text(row.parentElement).includes("sender check")) row = row.parentElement;
  return row;
}
const within = (/** @type {Element | null} */ row, /** @type {string} */ words) =>
  row ? [...row.querySelectorAll("button")].find((one) => label(one) === words) ?? null : null;
/** #1810 W-S1/S2: remove arms on the first tap, sending nothing, and fires on the second. */
async function removeWith(/** @type {Element | null | undefined} */ button) {
  expect(button, "a remove button").toBeTruthy();
  const deletesBefore = server.calls.filter((call) => call.method === "DELETE").length;
  /** @type {HTMLButtonElement} */ (button).click();
  await settle();
  expect(server.calls.filter((call) => call.method === "DELETE"), "the first tap only arms").toHaveLength(deletesBefore);
  /** @type {HTMLButtonElement} */ (button).click();
  await settle();
}
const input = () => /** @type {HTMLInputElement | null} */ (document.querySelector('input[placeholder="another address you send from"]'));
const typeInto = async (/** @type {string} */ value) => {
  const field = /** @type {HTMLInputElement} */ (input());
  field.value = value;
  field.dispatchEvent(new Event("input", { bubbles: true }));
  await settle();
};
const addAll = (/** @type {any[]} */ rows) => rows.map((row) => row.address);



const LAYOUTS = [["the desk", false], ["the phone", true]];
const WHATS = ["not sent", "not added", "not removed", "not paused", "not resumed"];
const SENDER_JS = "../../web/src/routes/settings/mail/sender.js";
const WORKSPACE_JS = "../../web/src/lib/data/workspace.js";

/* ---- the function ---------------------------------------------------------- */

describe("#1991: notDoneWords", () => {
  it("is exported from settings/mail/sender.js", async () => {
    const mod = await import(SENDER_JS);
    expect(mod.notDoneWords).toBeTypeOf("function");
  });

  describe.each(WHATS)("%s", (what) => {
    /** @type {(what: string, error: unknown) => string} */
    let notDoneWords;
    /** @type {any} */
    let WorkspaceError;
    beforeEach(async () => {
      ({ notDoneWords } = await import(SENDER_JS));
      ({ WorkspaceError } = await import(WORKSPACE_JS));
    });

    it("branch 1: a WorkspaceError with words leads them with the phrase", () => {
      expect(notDoneWords(what, new WorkspaceError("the engine's own words", { status: 409, code: "x" }))).toBe(`${what} — the engine's own words`);
    });

    it("branch 1: engine words already beginning 'not <word> —' take no second prefix", () => {
      expect(notDoneWords(what, new WorkspaceError("not sent — the engine's own words", { status: 409, code: "x" }))).toBe("not sent — the engine's own words");
    });

    it("branch 2: no words and a status below 400 says the answer could not be read", () => {
      expect(notDoneWords(what, new WorkspaceError("", { status: 200 }))).toBe(`${what} — Orbit's answer couldn't be read. try again`);
    });

    it.each([400, 404, 500, 502, 503])("branch 3: no words and status %i says Orbit answered that and did not say why", (status) => {
      expect(notDoneWords(what, new WorkspaceError("", { status }))).toBe(`${what} — Orbit answered ${status} but didn't say why. try again`);
    });

    it("branch 4: anything else (a rejected or aborted fetch) says Orbit did not answer", () => {
      expect(notDoneWords(what, new TypeError("Failed to fetch"))).toBe(`${what} — Orbit didn't answer. try again`);
      expect(notDoneWords(what, new DOMException("aborted", "AbortError"))).toBe(`${what} — Orbit didn't answer. try again`);
    });
  });
});

/* ---- add and remove -------------------------------------------------------- */

describe.each(LAYOUTS)("#1991: %s, add and remove", (_name, pocket) => {
  /** @type {[string, () => Response, (what: string) => string][]} */
  const cases = [
    ["a rejected fetch", () => { throw new TypeError("Failed to fetch"); }, (what) => `${what} — Orbit didn't answer. try again`],
    ["a 502 HTML page", () => new Response("<html>bad gateway</html>", { status: 502 }), (what) => `${what} — Orbit answered 502 but didn't say why. try again`],
    ["a 500 with no message", () => json({ error: { code: "something_new" } }, 500), (what) => `${what} — Orbit answered 500 but didn't say why. try again`],
    ["a 200 that is not JSON", () => new Response("<html>welcome</html>", { status: 200 }), (what) => `${what} — Orbit's answer couldn't be read. try again`],
  ];

  it.each(cases)("add, %s: the ruled line shows in the alert that takes focus", async (_case, answer, words) => {
    await mountScreen({ sender: SEEDED, senders: [SEEDED], pocket });
    server.answer = answer;
    await typeInto(SECOND);
    await press("add");
    const alert = alertSaying(words("not added"));
    expect(alert, `wanted "${words("not added")}"; alerts: ${JSON.stringify(alerts().map(text))}`).not.toBeNull();
    expect(document.activeElement, "the alert has focus").toBe(alert);
    expect(input()?.value, "what was typed is kept").toBe(SECOND);
  });

  it.each(cases)("remove, %s: the ruled line shows in the alert that takes focus", async (_case, answer, words) => {
    const rows = [SEEDED, extra(SECOND)];
    await mountScreen({ sender: SEEDED, senders: rows, pocket });
    server.answer = answer;
    await removeWith(within(rowOf(SECOND, addAll(rows)), "remove"));
    const alert = alertSaying(words("not removed"));
    expect(alert, `wanted "${words("not removed")}"; alerts: ${JSON.stringify(alerts().map(text))}`).not.toBeNull();
    expect(document.activeElement, "the alert has focus").toBe(alert);
    expect(allText(), "the row is still there").toContain(SECOND);
  });

  it("add, a worded 409 sender_address_limit: the engine's words, led by 'not added — '", async () => {
    await mountScreen({ sender: SEEDED, senders: [SEEDED], pocket });
    server.answer = () => refusal(409, "sender_address_limit", "five addresses is the most you can send from");
    await typeInto(SECOND);
    await press("add");
    const alert = alertSaying("not added — five addresses is the most you can send from");
    expect(alert, `alerts: ${JSON.stringify(alerts().map(text))}`).not.toBeNull();
    expect(document.activeElement).toBe(alert);
  });

  it("remove, a worded 409 sender_address_seeded: the engine's words, led by 'not removed — '", async () => {
    const rows = [SEEDED, extra(SECOND)];
    await mountScreen({ sender: SEEDED, senders: rows, pocket });
    server.answer = () => refusal(409, "sender_address_seeded", "the address you signed up with cannot be removed");
    await removeWith(within(rowOf(SECOND, addAll(rows)), "remove"));
    const alert = alertSaying("not removed — the address you signed up with cannot be removed");
    expect(alert, `alerts: ${JSON.stringify(alerts().map(text))}`).not.toBeNull();
    expect(document.activeElement).toBe(alert);
  });
});

/* ---- pause and resume ------------------------------------------------------ */

describe.each(LAYOUTS)("#1991: %s, pause and resume", (_name, pocket) => {
  /** @type {[string, string, string, string][]} */
  const steps = [
    ["pause", "not paused", "enabled", "pause ingest"],
    ["resume", "not resumed", "paused", pocket ? "resume" : "resume ingest"],
  ];

  describe.each(steps)("%s", (_act, what, ingest, button) => {
    const mountIt = () => mountScreen({ sender: SEEDED, senders: [SEEDED], pocket, ingest });
    const shows = (/** @type {string} */ words) =>
      expect(alertSaying(words), `wanted "${words}"; alerts: ${JSON.stringify(alerts().map(text))}`).not.toBeNull();

    it("a rejected fetch: Orbit didn't answer", async () => {
      await mountIt();
      server.answer = () => { throw new TypeError("Failed to fetch"); };
      await press(button);
      shows(`${what} — Orbit didn't answer. try again`);
    });

    it("a 503 with envelope words: the engine's words, led by the phrase", async () => {
      await mountIt();
      server.answer = () => refusal(503, "encryption_key_unavailable", "the relay's key is locked");
      await press(button);
      shows(`${what} — the relay's key is locked`);
    });

    it("a 502 page: Orbit answered 502 but didn't say why", async () => {
      await mountIt();
      server.answer = () => new Response("<html>bad gateway</html>", { status: 502 });
      await press(button);
      shows(`${what} — Orbit answered 502 but didn't say why. try again`);
    });
  });
});
