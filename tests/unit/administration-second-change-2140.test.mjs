// @vitest-environment happy-dom
/*
 * #2140: a setting that the server has answered is free again, even while the
 * screen's own re-read of it is still out. Five settings share the code: the
 * largest document, the largest mail message, the exports kept, the public
 * contact and outgoing mail. What a reader sees and what the server receives,
 * on the desk and on the phone, with the re-read held under the test's control.
 * Written from the specification alone, before the code that makes it pass.
 *
 * The in-memory Orbit does not move a setting's version on, so every test
 * stamps one on each answer (10, then 11) and the re-read sees the same.
 */
import { describe, expect, it, vi } from "vitest";
import { holds, until } from "../../scripts/test-wait.mjs";
import { administrationScreen, LAYOUTS } from "../support/administration-screen.mjs";

vi.mock("$lib/backdrops/station.js", () => ({ mountStation: () => () => {} }));
const screen = administrationScreen("second-change-2140");

const REFUSED = { status: 409, code: "conflict", message: "Orbit could not do that just now" };
const UNREAD = /could not refresh this screen/i;
const FIRST_VERSION = 10;

/** What each save answers with, and where the Orbit keeps that setting. */
const STAMPS = /** @type {Record<string, { field: string, of: (orbit: any) => any }>} */ ({
  "POST /api/admin/upload-limit": { field: "uploadLimit", of: (orbit) => orbit.limits.upload },
  "POST /api/admin/mail-limit": { field: "mailLimit", of: (orbit) => orbit.limits.mail },
  "POST /api/admin/archive-storage": { field: "archiveStorage", of: (orbit) => orbit.limits.archive },
  "POST /api/admin/contact": { field: "contact", of: (orbit) => orbit.state.contact },
  "POST /api/admin/sending": { field: "sending", of: (orbit) => orbit.state.sending },
});

/**
 * Every answered save carries a newer version (10, 11, ...), which the next read of the setting says too.
 * With `bare` the answer leaves the setting out. @param {any} orbit @param {boolean} bare
 */
function stamped(orbit, bare) {
  const real = orbit.answer;
  let version = FIRST_VERSION - 1;
  orbit.answer = async (/** @type {string} */ method, /** @type {string} */ path, /** @type {any} */ body) => {
    const done = await real(method, path, body);
    const stamp = STAMPS[`${method} ${path}`];
    if (!stamp || done?.status !== 200) return done;
    version += 1;
    stamp.of(orbit).version = version;
    if (bare) delete done.json[stamp.field];
    else done.json[stamp.field].version = version;
    return done;
  };
}

/**
 * The screen's next read of the workspace waits, and then fails: the re-read after a save that landed,
 * failing at a moment the test picks. @param {any} orbit
 */
function failingRead(orbit) {
  const real = orbit.answer;
  let armed = false;
  /** @type {() => void} */
  let fail = () => {};
  const gate = new Promise((resolve) => { fail = () => resolve(undefined); });
  orbit.answer = async (/** @type {string} */ method, /** @type {string} */ path, /** @type {any} */ body) => {
    if (!armed || method !== "GET" || path !== "/api/workspace") return real(method, path, body);
    armed = false;
    await gate;
    return { status: 500, json: { error: { code: "internal_error", message: "no answer" } } };
  };
  return { arm: () => { armed = true; }, fail: () => fail() };
}

/**
 * @typedef {{ name: string, id: string, section: string, openers: string[], field: string, values: [string, string, string], go: string, going: string,
 *   key: string, sent: (value: string) => object, shows: (value: string) => string, hasDefault?: boolean, prep?: (s: any) => Promise<void> }} Setting
 */
/** @type {Setting[]} */
const SETTINGS = [
  { name: "largest document", id: "up", section: "Documents", openers: ["change largest document"], field: "Largest document, in MB", values: ["80", "90", "70"],
    go: "save", going: "saving…", key: "POST /api/admin/upload-limit", hasDefault: true,
    sent: (value) => ({ action: "set", megabytes: Number(value) }), shows: (value) => `${value} MB` },
  { name: "largest mail message", id: "maillimit", section: "Mail", openers: ["change largest message"], field: "Largest message, in MB", values: ["40", "30", "35"],
    go: "save", going: "saving…", key: "POST /api/admin/mail-limit", hasDefault: true,
    sent: (value) => ({ action: "set", megabytes: Number(value) }), shows: (value) => `${value} MB`,
    prep: async (s) => { const fold = s.buttons("Connection details")[0]; if (fold.getAttribute("aria-expanded") !== "true") { fold.click(); await s.turn(); } } },
  { name: "exports kept", id: "ex", section: "Documents", openers: ["change exports kept"], field: "Keep for, in hours", values: ["30", "48", "60"],
    go: "save", going: "saving…", key: "POST /api/admin/archive-storage", hasDefault: true,
    sent: (value) => ({ action: "set", retentionHours: Number(value) }), shows: (value) => `${value} hours` },
  { name: "public contact", id: "co", section: "This Orbit", openers: ["set public contact", "change public contact"], field: "Address", values: ["first@harlow.example", "second@harlow.example", "third@harlow.example"],
    go: "save", going: "saving…", key: "POST /api/admin/contact",
    sent: (value) => ({ action: "set", address: value }), shows: (value) => value },
  { name: "outgoing mail", id: "sending", section: "Mail", openers: ["change sending…", "set up sending"], field: "Sender address", values: ["one@harlow.example", "two@harlow.example", "three@harlow.example"],
    go: "check and save", going: "checking…", key: "POST /api/admin/sending",
    sent: (value) => ({ action: "set", senderAddress: value }), shows: (value) => `Sending as ${value}` },
];

const formOf = (/** @type {Setting} */ set) => /** @type {HTMLFormElement} */ (document.getElementById(`ad-form-${set.id}`));
const submitOf = (/** @type {Setting} */ set) => /** @type {HTMLButtonElement} */ (formOf(set).querySelector("button[type=submit]"));
const unreadCount = (/** @type {string} */ words) => (words.match(new RegExp(UNREAD, "gi")) ?? []).length;

/** The screen on the setting's section, with the Orbit stamping its answers. @param {boolean} phone @param {Setting} set @param {{ bare?: boolean }} [how] */
async function ready(phone, set, { bare = false } = {}) {
  /** @type {ReturnType<typeof failingRead> | undefined} */
  let late;
  const s = await screen.open({ phone, before: (orbit) => { stamped(orbit, bare); late = failingRead(orbit); } });
  await s.section(set.section);
  await set.prep?.(s);
  return { s, late: /** @type {ReturnType<typeof failingRead>} */ (late) };
}
/** Opens the setting's form. @param {any} s @param {Setting} set */
async function reopen(s, set) {
  const words = set.openers.find((one) => s.buttons(one).length);
  if (!words) throw new Error(`none of ${set.openers.join(" / ")} in: ${s.text()}`);
  await s.press(words);
  expect(formOf(set), "the form is open").toBeTruthy();
}
/** Types a value in the open form and sends it. @param {any} s @param {Setting} set @param {string} value */
async function change(s, set, value) {
  await s.fill(set.field, value);
  submitOf(set).click();
  await s.turn();
}
/** Opens the form, types a value, sends it. @param {any} s @param {Setting} set @param {string} value */
async function save(s, set, value) {
  await reopen(s, set);
  await change(s, set, value);
}

describe.each(LAYOUTS)("a second change to a setting that has been answered, on the %s", (layout) => {
  const phone = layout === "phone";

  describe.each(SETTINGS)("$name", (set) => {
    const [first, second, typed] = set.values;

    it("reopens with its ordinary words, not busy, while the first save's re-read is out", async () => {
      const { s } = await ready(phone, set);
      const release = s.orbit.holdReads({ asAsked: true });
      await save(s, set, first);
      expect(s.orbit.wrote(set.key), "the first save was sent").toHaveLength(1);
      expect(s.has(set.shows(first)) || formOf(set) === null, "the answer is the setting's value, its form is closed").toBe(true);
      await reopen(s, set);
      expect(s.text(submitOf(set)), "the button has its ordinary word").toBe(set.go);
      expect(submitOf(set).getAttribute("aria-busy"), "and is not busy").not.toBe("true");
      release();
      await s.turn();
    });

    it("sends the second change with the version the first answer gave", async () => {
      const { s } = await ready(phone, set);
      const release = s.orbit.holdReads({ asAsked: true });
      await save(s, set, first);
      await save(s, set, second);
      expect(s.orbit.wrote(set.key), "the second change was sent").toHaveLength(2);
      expect(s.orbit.wrote(set.key)[1]).toEqual(expect.objectContaining({ ...set.sent(second), expectedVersion: FIRST_VERSION }));
      release();
      await s.turn();
    });

    it("sends once, however often it is pressed before the answer", async () => {
      const { s } = await ready(phone, set);
      await reopen(s, set);
      await s.fill(set.field, first);
      const { once, after } = await s.submitTwice(set.go, set.key);
      expect({ once, after }).toEqual({ once: 1, after: 1 });
    });

    it("once the second is answered, the first re-read, released, does not put the old value back or wipe what is typed", async () => {
      const { s } = await ready(phone, set);
      const older = s.orbit.holdReads({ asAsked: true });
      await save(s, set, first);
      const newer = s.orbit.holdReads({ asAsked: true });
      await save(s, set, second);
      expect(s.orbit.wrote(set.key), "the second change was sent").toHaveLength(2);
      await reopen(s, set);
      await s.fill(set.field, typed);
      older();
      await s.turn();
      expect(s.field(set.field).value, "what is typed in the reopened form is kept").toBe(typed);
      await s.press("cancel", formOf(set));
      expect(s.has(set.shows(second)), "the newer value stands").toBe(true);
      expect(s.has(set.shows(first)), "the older value is not put back").toBe(false);
      newer();
      await s.turn();
      expect(s.has(set.shows(second)), "the newer value stands after the later read").toBe(true);
      expect(s.has(set.shows(first))).toBe(false);
    });

    it("a first re-read that fails, with nothing newer sent, is said once beside the setting and not in the reopened form", async () => {
      const { s, late } = await ready(phone, set);
      late.arm();
      await save(s, set, first);
      expect(s.orbit.wrote(set.key)).toHaveLength(1);
      await reopen(s, set);
      late.fail();
      await until("the unread words are said", async () => { await s.turn(); return UNREAD.test(s.text()); });
      expect(s.has("could not refresh this screen", formOf(set)), "not in the form").toBe(false);
      expect(unreadCount(s.text()), "once on the screen").toBe(1);
    });

    it("a first re-read that fails while a newer save is still out says nothing, then or after", async () => {
      const { s, late } = await ready(phone, set);
      late.arm();
      await save(s, set, first);
      await reopen(s, set);
      const answer = s.orbit.hold(set.key);
      await change(s, set, second);
      expect(s.orbit.wrote(set.key), "the newer change is out").toHaveLength(2);
      late.fail();
      await s.turn();
      expect(s.told(), "while the newer one is out").not.toMatch(UNREAD);
      answer();
      await s.turn();
      expect(s.told(), "once the newer one is done").not.toMatch(UNREAD);
    });

    it("a first re-read that fails after a newer save is done says nothing", async () => {
      const { s, late } = await ready(phone, set);
      late.arm();
      await save(s, set, first);
      await save(s, set, second);
      expect(s.orbit.wrote(set.key), "the newer change was sent").toHaveLength(2);
      late.fail();
      await s.turn();
      expect(s.told()).not.toMatch(UNREAD);
    });

    it("an answer without the new value holds the setting until the re-read ends, then goes on with the version that read gave", async () => {
      const { s } = await ready(phone, set, { bare: true });
      const release = s.orbit.holdReads();
      await save(s, set, first);
      expect(s.orbit.wrote(set.key)).toHaveLength(1);
      await reopen(s, set);
      expect(s.text(submitOf(set)), "still busy").toBe(set.going);
      expect(submitOf(set).getAttribute("aria-busy")).toBe("true");
      await s.fill(set.field, second);
      submitOf(set).click();
      await s.turn();
      expect(s.orbit.wrote(set.key), "a press now sends nothing").toHaveLength(1);
      release();
      await until("the setting is free again", async () => { await s.turn(); return s.text(submitOf(set)) === set.go; });
      submitOf(set).click();
      await s.turn();
      expect(s.orbit.wrote(set.key), "the change goes out once the read is back").toHaveLength(2);
      expect(s.orbit.wrote(set.key)[1]).toEqual(expect.objectContaining({ ...set.sent(second), expectedVersion: FIRST_VERSION }));
    });

    it("a refused save keeps its form with the reason, and the same change can be sent again with the same version", async () => {
      const { s } = await ready(phone, set);
      s.orbit.refuse(set.key, REFUSED);
      await save(s, set, first);
      expect(s.orbit.wrote(set.key)).toHaveLength(1);
      expect(formOf(set), "the form stays open").toBeTruthy();
      expect(formOf(set).querySelector("[role=alert]")?.textContent?.trim(), "and says why").toBeTruthy();
      expect(s.text(submitOf(set))).toBe(set.go);
      expect(submitOf(set).getAttribute("aria-busy")).not.toBe("true");
      submitOf(set).click();
      await s.turn();
      const sent = s.orbit.wrote(set.key);
      expect(sent, "the second press sends").toHaveLength(2);
      expect(sent[1].expectedVersion, "with the version the screen had").toBe(sent[0].expectedVersion);
    });
  });

  describe.each(SETTINGS.filter((set) => set.hasDefault))("$name and the default", (set) => {
    it("saved, then “use the default”, sends the second with the answered version", async () => {
      const { s } = await ready(phone, set);
      const release = s.orbit.holdReads({ asAsked: true });
      await save(s, set, set.values[0]);
      await reopen(s, set);
      await s.press("use the default", formOf(set));
      expect(s.orbit.wrote(set.key), "the default was sent").toHaveLength(2);
      expect(s.orbit.wrote(set.key)[1]).toEqual({ action: "default", expectedVersion: FIRST_VERSION });
      release();
      await s.turn();
    });
  });

  describe("an act that is not a setting", () => {
    it("disabling a person is still held until its re-read ends", async () => {
      const s = await screen.open({ phone });
      await s.press("Disable", await s.person("Emma Harlow"));
      const release = s.orbit.holdReads();
      await s.press("disable Emma");
      expect(s.orbit.wrote("PATCH /api/admin/users")).toHaveLength(1);
      await s.press("Disable", s.card("Emma Harlow"));
      expect(s.button("disable Emma").getAttribute("aria-busy"), "held while the re-read is out").toBe("true");
      s.button("disable Emma").click();
      await s.turn();
      expect(s.orbit.wrote("PATCH /api/admin/users"), "a press now sends nothing").toHaveLength(1);
      release();
      await until("the act is free again", holds(() => {
        expect(s.buttons("disable Emma").filter((one) => one.getAttribute("aria-busy") === "true")).toEqual([]);
      }));
      expect(s.orbit.wrote("PATCH /api/admin/users")).toHaveLength(1);
    });
  });
});
