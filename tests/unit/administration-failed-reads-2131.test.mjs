// @vitest-environment happy-dom
/*
 * A read that did not answer (#2131): it says so in its own place with a way
 * to ask again, it never passes for an empty or default value, and a second
 * failure is told apart from the first.
 */
import { describe, expect, it, vi } from "vitest";
import { READ_KEYS } from "../support/administration-answers.mjs";
import { administrationScreen, LAYOUTS } from "../support/administration-screen.mjs";

vi.mock("$lib/backdrops/station.js", () => ({ mountStation: () => () => {} }));
const screen = administrationScreen("failed-reads");

const OWN = [
  ["People", "users", "People can’t be shown", "Orbit couldn’t read the list of people. Nothing has changed.", ["invite someone", "Emma Harlow"]],
  ["Mail", "sending", "Sending can’t be shown", "Orbit couldn’t read the sending settings. Nothing has changed.", ["set up sending", "test outgoing mail", "change sending…"]],
];

describe.each(LAYOUTS)("%s", (layout) => {
  const phone = layout === "phone";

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

/* The parts the mock-up draws no words of their own for: it is still said that
   something could not be read, and no stand-in value takes its place. */
describe("no other failed read passes for an answer", () => {
  it.each([
    ["relay", "Mail", ["set up the mailbox", "Not set up"]],
    ["mailLimit", "Mail", ["25 MB"]],
    ["operations", "Documents", ["Nothing waiting", "0 documents read"]],
    ["uploadLimit", "Documents", ["50 MB"]],
    ["archiveStorage", "Documents", ["6 hours", "2 for each system"]],
    ["services", "This Orbit", ["All services running", "healthy", "1.3.0"]],
    ["contact", "This Orbit", ["not set"]],
    ["metadata", "People", ["Everything is working"]],
    ["rotation", "People", ["Everything is working"]],
    ["recoveryBundle", "People", ["Everything is working", "No recovery bundle saved"]],
  ])("%s", async (key, section, standIns) => {
    const s = await screen.open({ before: (orbit) => orbit.fails(key) });
    expect(s.has("Everything is working")).toBe(false);
    await s.section(section);
    if (section === "Mail") for (const fold of s.buttons("Connection details")) { fold.click(); await s.turn(); }
    for (const words of standIns) expect(s.has(words), `“${words}” in ${s.text()}`).toBe(false);
    expect(s.buttons("try again").length).toBeGreaterThan(0);
  });

  it("a failed read of the members leaves the systems without a made-up owner", async () => {
    const s = await screen.open({ before: (orbit) => orbit.fails("owners") });
    await s.section("Systems");
    expect(s.has("Harlow Home")).toBe(true);
    expect(s.has("Owned by")).toBe(false);
    expect(s.buttons("try again").length).toBeGreaterThan(0);
  });
});
