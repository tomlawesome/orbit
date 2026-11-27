// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
/** Items the server holds, by id: the title it stored. */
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
      if (stored.has(item.id)) {
        return json({ error: { code: "version_required", message: "This item changed on another device; refresh and try again" } }, 409);
      }
      stored.set(item.id, item.title ?? item.name);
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

describe("#1394 note 72224: the desk form after a lost answer", () => {
  it("does not claim success on the retry while the member's edited title was never stored", async () => {
    document.body.innerHTML = MARKUP;
    const { mountCreate } = await import("../../web/src/routes/create/create.behaviour.js");
    mounted = mountCreate({ importance: { get: () => "normal", setColour: () => {} } });
    await settle();
    const type = (id, value) => {
      const field = document.getElementById(id);
      field.value = value;
      field.dispatchEvent(new Event("input", { bubbles: true }));
    };
    const card = document.getElementById("card");
    const pressAdd = async () => { card.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true })); await settle(); };

    type("f-name", "Boiler cover");
    document.querySelector("#sections button")?.dispatchEvent(new Event("click", { bubbles: true }));
    await settle();

    // 1. First press: the server stores the item, the answer is lost.
    await pressAdd();
    expect(commands, "the first press reached the server").toHaveLength(1);
    expect(goto, "no verdict, so the form stays open").not.toHaveBeenCalled();
    expect(text("save-note"), "the form shows its no-verdict message").toMatch(/couldn.t reach Orbit/u);
    const draftId = itemOf(commands[0]).id;
    expect([...stored.keys()]).toEqual([draftId]);

    // 2. The member edits the title.
    type("f-name", "Boiler cover (edited)");
    await settle();

    // 3. Second press: refused version_required, because the draft id exists.
    await pressAdd();
    expect(commands, "the retry was sent and refused version_required").toHaveLength(2);
    expect(itemOf(commands[1]).id).toBe(draftId);

    // Edits are not silently lost: if the form says it saved, the server holds the edit.
    if (goto.mock.calls.length > 0) {
      expect(stored.get(draftId), "the form went to /home as saved, so the server must hold the edited title").toBe("Boiler cover (edited)");
    }
  });
});
