// @vitest-environment happy-dom
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * #1394 note 72224: a lost answer must not cost the member their edit.
 *
 * On the desk create form: Add is pressed, the server stores the item, but the
 * answer never arrives (a network failure after the server applied it). The
 * form shows its "no verdict" message and stays open. The member then changes
 * the title and presses Add again. The retry reuses the draft id, so the server
 * refuses it "version_required" (the item exists now). The Add handler reads
 * that as "the earlier send landed" and reports success, then goes to /home --
 * but the retry's new title was never stored.
 *
 * What a member expects: if the form says it saved (navigates away), the server
 * holds the edited title. Asserted as: when the form claims success, the
 * server's stored title is the edited one. (A form that stayed open instead of
 * claiming success would also satisfy it.)
 *
 * Harness copied from v19-create-retry-after-partial-landing / v19-create-bind-
 * refusal: the desk's real behaviour module on a copy of its markup, over the
 * real workspace.js and a stubbed server that really applies commands.
 */

/** What the stand-in EntryForm was handed: the pocket's `entry`. */
const entryForm = vi.hoisted(() => ({ props: /** @type {any} */ (null) }));
vi.mock("../../web/src/routes/create/EntryForm.svelte", () => ({
  default: (/** @type {unknown} */ _anchor, /** @type {any} */ props) => { entryForm.props = props; },
}));
vi.mock("../../web/src/lib/pocket/Sheet.svelte", () => ({ default: () => {} }));
vi.mock("../../web/src/lib/pocket/Sky.svelte", () => ({ default: () => {} }));
const goto = vi.fn(async () => {});
vi.mock("$app/navigation", () => ({ goto: (...args) => goto(...args), beforeNavigate: () => {} }));

const workspace = {
  activeHouseholdId: "hh-1",
  households: [{
    id: "hh-1", name: "Home", currency: "GBP", items: [],
    sections: [{ id: "s-home", name: "Home", accent: "a", visible: true }],
  }],
};
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

/** Real (non-dry-run) commands the server received, in order. */
let commands = [];
/** Items the server holds, by id: the title and version it stored. */
let stored = new Map();
/** Whether the next applied command's answer is lost on the way back. */
let loseNextAnswer = true;

const itemOf = (body) => body.item ?? body.entry ?? body;

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  goto.mockClear();
  document.body.className = "";
  commands = [];
  stored = new Map();
  loseNextAnswer = true;
  vi.stubGlobal("fetch", vi.fn(async (url, init) => {
    const href = String(url);
    if (href.includes("/api/auth/session")) return json({ user: { id: "u1" }, csrfToken: "t1" });
    if (href.endsWith("/api/workspace") && !init?.method) return json({ workspace });
    if (href.includes("/api/workspace/commands") && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      if (body.dryRun) return json({});
      commands.push(body);
      const item = itemOf(body);
      // The real rule (workspace-repository.ts:765-797): an existing item needs item.version v,
      // accepted only while the stored version is v-1; a new item is stored at version 1.
      const held = stored.get(item.id);
      if (held) {
        if (item.version === undefined) {
          return json({ error: { code: "version_required", message: "This item changed on another device; refresh and try again" } }, 409);
        }
        if (held.version !== item.version - 1) {
          return json({ error: { code: "version_conflict", message: "This item changed on another device; refresh and try again" } }, 409);
        }
        held.version = item.version;
        held.title = item.title ?? item.name;
      } else {
        stored.set(item.id, { version: 1, title: item.title ?? item.name });
      }
      if (loseNextAnswer) {
        loseNextAnswer = false;
        throw new TypeError("Failed to fetch"); // applied, but the answer never arrives
      }
      return json({ workspace });
    }
    return json({ error: { code: "unavailable", message: "not today" } }, 503);
  }));
});
afterEach(() => {
  mounted?.teardown();
  mounted = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const MARKUP = `
  <form id="card" novalidate>
    <div id="disclose">
      <div id="sections"></div>
      <div id="field-date"><input id="f-date" type="date"></div>
      <div class="f-recur"><select id="f-recur"><option value="0">once</option></select>
        <input id="f-recur-months" hidden></div>
      <input id="f-cost"><input id="f-provider"><input id="f-ref"><textarea id="f-notes"></textarea>
      <select id="f-reminder"><option value="14">14</option></select>
    </div>
    <input id="f-name">
    <div id="dropzone"></div><span id="dz-held-name"></span><span id="dz-held-size"></span><div id="dz-live"></div>
    <div class="save-row">
      <div class="save-note" id="save-note"></div>
      <button type="submit" class="btn-primary">Add to orbit</button>
    </div>
  </form>
  <div id="readcard"></div><div id="read-head"></div><div id="focusline"></div><div id="focuswhy"></div>
  <img id="sheet-page"><div id="rc-capline"></div><div id="rc-honest"></div><div id="rc-file"></div>
  <div id="rc-size"></div><div id="rc-refused"></div><div id="rc-scan"></div><button id="rc-drop" type="button"></button><div id="docnote"></div>
`;

/** @type {{ teardown: () => void } | null} */
let mounted = null;
const settle = async () => { await vi.advanceTimersByTimeAsync(400); };
const text = (id) => document.getElementById(id)?.textContent ?? "";

/**
 * Surface drivers: each returns { start, setTitle, pressAdd, note }.
 * start(title) fills the form so Add is ready to press.
 */
const deskDriver = async () => {
  document.body.innerHTML = MARKUP;
  const { mountCreate } = await import("../../web/src/routes/create/create.behaviour.js");
  mounted = mountCreate({ importance: { get: () => "normal", setColour: () => {} } });
  await settle();
  const setTitle = async (/** @type {string} */ value) => {
    const field = document.getElementById("f-name");
    field.value = value;
    field.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
  };
  const card = document.getElementById("card");
  return {
    start: async (/** @type {string} */ title) => {
      await setTitle(title);
      document.querySelector("#sections button")?.dispatchEvent(new Event("click", { bubbles: true }));
      await settle();
    },
    setTitle,
    pressAdd: async () => { card.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true })); await settle(); },
    note: () => text("save-note"),
  };
};

const phoneDriver = async () => {
  const { mount, unmount, flushSync } = await import(pathToFileURL(join(svelteSrc, "index-client.js")).href);
  const { default: Pocket } = await import(/* @vite-ignore */ compiledPocket);
  const component = mount(Pocket, { target: document.body });
  unmountPocket = () => unmount(component);
  await settle();
  expect(entryForm.props, "the form is on screen").not.toBeNull();
  const setTitle = async (/** @type {string} */ name) => {
    entryForm.props.entry = { ...entryForm.props.entry, importance: "normal", name, sectionId: "s-home" };
    flushSync();
    await settle();
  };
  return {
    start: setTitle,
    setTitle,
    pressAdd: async () => {
      document.getElementById("pocket-entry")?.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
      await settle();
    },
    note: () => document.querySelector(".pk-problem")?.textContent ?? "",
  };
};

/** Press Add once with the answer lost; returns the draft id the server now holds. */
const loseFirstAnswer = async (form) => {
  await form.start("Boiler cover");
  await form.pressAdd();
  expect(commands, "the first press reached the server").toHaveLength(1);
  expect(goto, "no verdict, so the form stays open").not.toHaveBeenCalled();
  expect(form.note(), "the form shows its no-verdict message").toMatch(/couldn.t reach Orbit/u);
  const draftId = itemOf(commands[0]).id;
  expect([...stored.keys()]).toEqual([draftId]);
  expect(stored.get(draftId)).toEqual({ version: 1, title: "Boiler cover" });
  return draftId;
};

describe("#1394 note 72224: the desk form after a lost answer", () => {
  it("saves the member's edit as an edit under version 2 after a lost answer", async () => {
    const form = await deskDriver();
    const draftId = await loseFirstAnswer(form);
    await form.setTitle("Boiler cover (edited)");
    await form.pressAdd();
    expect(itemOf(commands[1]).id, "the retry reuses the draft id").toBe(draftId);
    expect(goto, "the form went to /home").toHaveBeenCalled();
    expect(stored.get(draftId)?.title, "the server holds the edited title").toBe("Boiler cover (edited)");
    expect(stored.get(draftId)?.version, "saved as an edit").toBe(2);
  });

  it("goes to /home with exactly 2 commands when nothing changed since the lost send", async () => {
    const form = await deskDriver();
    const draftId = await loseFirstAnswer(form);
    await form.pressAdd();
    expect(commands, "the retry was sent once and no third command followed").toHaveLength(2);
    expect(goto, "the form went to /home").toHaveBeenCalled();
    expect(stored.get(draftId)?.title).toBe("Boiler cover");
  });

  it("does not claim it saved when another device edited the item in between", async () => {
    const form = await deskDriver();
    const draftId = await loseFirstAnswer(form);
    stored.get(draftId).version = 2; // another device edited it
    await form.setTitle("Boiler cover (edited)");
    await form.pressAdd();
    expect(goto, "not saved, so the form stays open").not.toHaveBeenCalled();
    expect(form.note(), "the form says it was not saved").not.toBe("");
  });
});

/* ---- the phone's form: same scenario (#1977), harness from v19-create-bind-refusal ---- */

const web = resolve(import.meta.dirname, "../../web");
const svelteSrc = join(web, "node_modules/svelte/src");
/** @type {string} */
let compiledDir;
/** @type {string} */
let compiledPocket;

beforeAll(async () => {
  const { compile } = await import(pathToFileURL(join(svelteSrc, "compiler/index.js")).href);
  const file = join(web, "src/routes/create/pocket.svelte");
  const quoted = (/** @type {string} */ path) => JSON.stringify(path);
  const js = compile(readFileSync(file, "utf8"), { filename: file, generate: "client", dev: false }).js.code
    .replaceAll("'svelte/internal/client'", quoted(join(svelteSrc, "internal/client/index.js")))
    .replaceAll("'svelte/internal/disclose-version'", quoted(join(svelteSrc, "internal/disclose-version.js")))
    .replaceAll('from "svelte"', `from ${quoted(join(svelteSrc, "index-client.js"))}`)
    .replaceAll('"./entry.js"', quoted(join(web, "src/routes/create/entry.js")))
    .replaceAll('"./read-controller.svelte.js"', quoted(join(web, "src/routes/create/read-controller.svelte.js")))
    .replaceAll('"./EntryForm.svelte"', quoted(join(web, "src/routes/create/EntryForm.svelte")))
    .replaceAll('"$lib/pocket/Sheet.svelte"', quoted(join(web, "src/lib/pocket/Sheet.svelte")))
    .replaceAll('"$lib/pocket/Sky.svelte"', quoted(join(web, "src/lib/pocket/Sky.svelte")));
  mkdirSync(resolve(import.meta.dirname, "../../tmp"), { recursive: true });
  compiledDir = mkdtempSync(resolve(import.meta.dirname, "../../tmp/pocket-lost-answer-"));
  writeFileSync(join(compiledDir, "state.mjs"), 'export const page = { url: new URL("http://localhost/create") };');
  compiledPocket = join(compiledDir, "pocket.mjs");
  writeFileSync(compiledPocket, js.replaceAll('"$app/state"', quoted(join(compiledDir, "state.mjs"))));
});
afterAll(() => { rmSync(compiledDir, { recursive: true, force: true }); });

/** @type {(() => void) | null} */
let unmountPocket = null;
afterEach(() => { unmountPocket?.(); unmountPocket = null; entryForm.props = null; });

describe("#1977: the phone form after a lost answer", () => {
  it("saves the member's edit as an edit under version 2 after a lost answer", async () => {
    const form = await phoneDriver();
    const draftId = await loseFirstAnswer(form);
    await form.setTitle("Boiler cover (edited)");
    await form.pressAdd();
    expect(itemOf(commands[1]).id, "the retry reuses the draft id").toBe(draftId);
    expect(goto, "the form went to /home").toHaveBeenCalled();
    expect(stored.get(draftId)?.title, "the server holds the edited title").toBe("Boiler cover (edited)");
    expect(stored.get(draftId)?.version, "saved as an edit").toBe(2);
  });

  it("goes to /home with exactly 2 commands when nothing changed since the lost send", async () => {
    const form = await phoneDriver();
    const draftId = await loseFirstAnswer(form);
    await form.pressAdd();
    expect(commands, "the retry was sent once and no third command followed").toHaveLength(2);
    expect(goto, "the form went to /home").toHaveBeenCalled();
    expect(stored.get(draftId)?.title).toBe("Boiler cover");
  });

  it("does not claim it saved when another device edited the item in between", async () => {
    const form = await phoneDriver();
    const draftId = await loseFirstAnswer(form);
    stored.get(draftId).version = 2; // another device edited it
    await form.setTitle("Boiler cover (edited)");
    await form.pressAdd();
    expect(goto, "not saved, so the form stays open").not.toHaveBeenCalled();
    expect(form.note(), "the form says it was not saved").not.toBe("");
  });
});
