// @vitest-environment happy-dom
/*
 * A read that did not answer (#2131): it says so in its own place with a way
 * to ask again, it never passes for an empty or default value, and a second
 * failure is told apart from the first.
 */
import { describe, expect, it, vi } from "vitest";
import { mountStation } from "$lib/backdrops/station.js";
import { READ_KEYS } from "../support/administration-answers.mjs";
import { administrationScreen, LAYOUTS } from "../support/administration-screen.mjs";

vi.mock("$lib/backdrops/station.js", () => ({ mountStation: vi.fn(() => () => {}) }));
const screen = administrationScreen("failed-reads");

const OWN = [
  ["People", "users", "People can’t be shown", "Orbit couldn’t read the list of people. Nothing has changed.", ["invite someone", "Emma Harlow"]],
  ["Mail", "sending", "Sending can’t be shown", "Orbit couldn’t read the sending settings. Nothing has changed.", ["set up sending", "test outgoing mail", "change sending…"]],
];

describe.each(LAYOUTS)("%s", (layout) => {
  const phone = layout === "phone";

  it("hands the backdrop the crew it counted, and nothing, not a crew of 0, when the people could not be read (T-W4)", async () => {
    const facts = () => /** @type {any} */ (vi.mocked(mountStation).mock.calls.at(-1)?.[1])?.facts;
    vi.mocked(mountStation).mockClear();
    await screen.open({ phone });
    expect(facts()).toMatchObject({ crew: 5 });
    vi.mocked(mountStation).mockClear();
    await screen.open({ phone, before: (orbit) => orbit.fails("users") });
    expect(vi.mocked(mountStation)).toHaveBeenCalledTimes(1);
    expect(facts().crew).toBeNull();
  });

  it.each(OWN)("%s says it can't be shown, and offers nothing it cannot know", async (section, key, title, why, absent) => {
    const s = await screen.open({ phone, before: (orbit) => orbit.fails(key) });
    await s.section(section);
    expect(s.has(title)).toBe(true);
    expect(s.has(why)).toBe(true);
    for (const words of absent) expect(s.buttons(words), words).toEqual([]);

    s.orbit.recovers();
    const asked = s.orbit.reads.length;
    await s.press("try again");
    expect(s.orbit.reads.length).toBeGreaterThan(asked);
    expect(s.has(title)).toBe(false);
    expect(s.buttons(absent[0])).toHaveLength(section === "Mail" ? 0 : 1);
  });

  it.each(OWN)("%s says when a second try fails too", async (section, key, title) => {
    const s = await screen.open({ phone, before: (orbit) => orbit.fails(key) });
    await s.section(section);
    expect(s.has("Tried again, still no answer")).toBe(false);
    await s.press("try again");
    expect(s.has(title)).toBe(true);
    expect(s.has("Tried again, still no answer")).toBe(true);
    s.button("try again");
  });

  it("the block names the parts that couldn't be read, asks again, and says so when that fails", async () => {
    const s = await screen.open({ phone, before: (orbit) => orbit.fails("sending", "users") });
    if (!phone) await s.section("Systems");
    const row = () => s.problem("Two parts of this page couldn’t be read");
    expect(row().dataset.severity).toBe("warn");
    expect(s.has("The list of people and the sending settings", row())).toBe(true);
    await s.press("try again", row());
    expect(s.has("The list of people and the sending settings. Tried again, still no answer", row())).toBe(true);
    s.orbit.recovers();
    await s.press("try again", row());
    expect(s.needs()).toBeNull();
    expect(s.has("Everything is working")).toBe(true);
  });

  it("nothing read at all is one message, not a page of blanks", async () => {
    const s = await screen.open({ phone, before: (orbit) => orbit.fails(...READ_KEYS) });
    expect(s.all("h1").map((h) => s.text(h))).toEqual(["Administration"]);
    expect(s.has("Administration can’t be shown")).toBe(true);
    expect(s.has("Orbit couldn’t read any of it. Nothing has changed.")).toBe(true);
    expect(s.all("nav").flatMap((nav) => s.all("button, a", nav))).toEqual([]);
    await s.press("try again");
    expect(s.has("Orbit couldn’t read any of it. Tried again, still no answer. Nothing has changed.")).toBe(true);
    s.orbit.recovers();
    await s.press("try again");
    expect(s.has("Administration can’t be shown")).toBe(false);
    expect(s.has("Everything is working")).toBe(true);
  });
});

/** Every other part, by its ratified name: it says it can't be shown, and no stand-in value takes its place. */
const NOTHING = /Orbit couldn’t read [^.]+\. Nothing has changed\./;
const PARTS = [
  ["Mailbox", "relay", "Mail", ["set up the mailbox", "Not set up"]],
  ["Largest message", "mailLimit", "Mail", ["25 MB"]],
  ["Document jobs", "operations", "Documents", ["Nothing waiting", "0 jobs done"]],
  ["Largest document", "uploadLimit", "Documents", ["50 MB"]],
  ["Exports kept", "archiveStorage", "Documents", ["6 hours", "2 for each system"]],
  ["Services", "services", "This Orbit", ["All services running", "healthy"]],
  ["Version", "services", "This Orbit", ["1.3.0"]],
  ["Public contact", "contact", "This Orbit", ["not set"]],
];
describe.each(LAYOUTS)("no other failed read passes for an answer, on the %s", (layout) => {
  const phone = layout === "phone";
  const unfold = async (s, section) => {
    if (section === "Mail") for (const fold of s.buttons("Connection details").filter((el) => el.getAttribute("aria-expanded") !== "true")) { fold.click(); await s.turn(); }
  };

  it.each(PARTS)("%s", async (name, key, section, standIns) => {
    const s = await screen.open({ phone, before: (orbit) => orbit.fails(key) });
    expect(s.has("Everything is working")).toBe(false);
    await s.section(section);
    await unfold(s, section);
    expect(s.has(`${name} can’t be shown`)).toBe(true);
    expect(s.text()).toMatch(NOTHING);
    expect(s.has("Tried again")).toBe(false);
    for (const words of standIns) expect(s.has(words), `“${words}” in ${s.text()}`).toBe(false);
    s.buttons("try again")[0].click();
    await s.turn();
    await unfold(s, section);
    expect(s.has(`${name} can’t be shown`)).toBe(true);
    expect(s.has("Tried again, still no answer.")).toBe(true);
    s.orbit.recovers();
    s.buttons("try again")[0].click();
    await s.turn();
    await unfold(s, section);
    expect(s.has("can’t be shown")).toBe(false);
    expect(s.has(standIns.at(-1)), "a stand-in is what a good read says").toBe(!["Mailbox", "Document jobs"].includes(name));
  });

  it.each([["Key change", "rotation"], ["Encrypted details", "metadata"], ["Recovery bundle", "recoveryBundle"]])(
    "%s says it among what needs you", async (name, key) => {
      const s = await screen.open({ phone, before: (orbit) => orbit.fails(key) });
      const row = () => s.problem(`${name} can’t be shown`);
      expect(row().dataset.severity).toBe("warn");
      expect(s.text(row())).toMatch(NOTHING);
      expect(s.problems()).toHaveLength(1);
      await s.press("try again", row());
      expect(s.has("Tried again, still no answer.", row())).toBe(true);
      s.orbit.recovers();
      await s.press("try again", row());
      expect(s.needs()).toBeNull();
      expect(s.has("Everything is working")).toBe(true);
    });

  it("a failed read of the members leaves the systems without a made-up owner", async () => {
    const s = await screen.open({ phone, before: (orbit) => orbit.fails("owners") });
    await s.section("Systems");
    expect(s.has("Systems can’t be shown")).toBe(true);
    expect(s.text()).toMatch(NOTHING);
    expect(s.has("Harlow Home")).toBe(true);
    expect(s.has("Owned by")).toBe(false);
    expect(s.buttons("try again").length).toBeGreaterThan(0);
  });

  it("not knowing who is signed in shows the people, and changes nobody", async () => {
    const s = await screen.open({ phone, before: (orbit) => orbit.fails("session") });
    await s.section("People");
    expect(s.has("Your own row can’t be shown. Orbit couldn’t tell who is signed in, so nobody can be changed.")).toBe(true);
    for (const who of ["Ned Harlow", "Emma Harlow"]) {
      expect(s.has("· you", s.row(who))).toBe(false);
      s.row(who).click();
      await s.turn();
      const names = s.all("button", s.card(who)).map((el) => s.text(el)).join(" | ");
      expect(names).not.toMatch(/Place in a system|address|setup link|admin access|Disable|Enable|sign in/i);
      if (phone) await s.press("‹ People");
    }
    s.orbit.recovers();
    await s.press("try again");
    expect(s.has("Your own row can’t be shown")).toBe(false);
    expect(s.has("Ned Harlow · you", s.row("Ned Harlow"))).toBe(true);
  });
});
