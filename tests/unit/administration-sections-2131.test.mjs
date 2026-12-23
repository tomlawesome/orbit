// @vitest-environment happy-dom
/*
 * The administration screen's frame (#2131, owner decision 52): a status line,
 * five sections with one open at a time, and on a phone a list whose rows each
 * open a page of their own. The browser's back button, a reload and where
 * focus lands are web/tests/rig/v19-administration-sections-2131.spec.js.
 */
import { describe, expect, it, vi } from "vitest";
import { SCENES } from "../support/administration-answers.mjs";
import { administrationScreen, LAYOUTS } from "../support/administration-screen.mjs";

vi.mock("$lib/backdrops/station.js", () => ({ mountStation: () => () => {} }));
const screen = administrationScreen("sections");

const SECTIONS = ["People", "Systems", "Mail", "Documents", "This Orbit"];

describe("the frame, everywhere", () => {
  it.each(LAYOUTS)("%s: a heading, and that everything is working", async (layout) => {
    const s = await screen.open({ phone: layout === "phone" });
    expect(s.all("h1").map((h) => s.text(h))).toEqual(["Administration"]);
    expect(s.has("Everything is working")).toBe(true);
    expect(s.needs()).toBeNull();
  });

  it.each(LAYOUTS.flatMap((layout) => [
    [layout, "One thing needs you", SCENES.bundle],
    [layout, "Two things need you", { ...SCENES.trouble, bundle: undefined }],
    [layout, "Three things need you", SCENES.trouble],
  ]))("%s counts what needs you in words: %s", async (layout, words, scene) => {
    const { bundle, ...rest } = scene;
    const s = await screen.open({ phone: layout === "phone", scene: bundle ? { ...rest, bundle } : rest });
    expect(s.has(words)).toBe(true);
    expect(s.has("Everything is working")).toBe(false);
  });
});

describe("on the desk", () => {
  it("lists the five sections in order and opens on People", async () => {
    const s = await screen.open();
    const nav = s.all("nav[aria-label='Administration']")[0];
    expect(s.all("button, a", nav).map((el) => (el.getAttribute("aria-label") ?? s.text(el)).replace(/\s*\d+$/u, ""))).toEqual(SECTIONS);
    expect(s.navButton("People").getAttribute("aria-current")).toMatch(/^(true|page)$/);
    expect(s.all("h2").map((h) => s.text(h))).toContain("People");
  });

  it("says how many people and systems there are beside their names", async () => {
    const s = await screen.open();
    expect(s.text(s.navButton("People"))).toMatch(/5$/);
    expect(s.text(s.navButton("Systems"))).toMatch(/5$/);
  });

  it("shows one section at a time", async () => {
    const s = await screen.open();
    for (const title of [...SECTIONS].reverse()) {
      await s.section(title);
      expect(s.all("h2").map((h) => s.text(h)).filter((h) => SECTIONS.includes(h))).toEqual([title]);
      expect(SECTIONS.filter((one) => /^(true|page)$/.test(s.navButton(one).getAttribute("aria-current") ?? ""))).toEqual([title]);
    }
  });

  it("marks a section that needs you, and only that one", async () => {
    const s = await screen.open({ scene: SCENES.trouble });
    const marked = SECTIONS.filter((one) => s.all("[role=img][aria-label='needs you']", s.navButton(one)).length > 0);
    expect(marked).toEqual(["Mail", "Documents"]);
  });
});

describe("on a phone", () => {
  it("opens on the list, each row with its own line", async () => {
    const s = await screen.open({ phone: true });
    const lines = [
      ["People", "5 people, 1 admin"], ["Systems", "5 systems"], ["Mail", "Working. Last checked 2 minutes ago"],
      ["Documents", "Nothing waiting. Files up to 50 MB"], ["This Orbit", "All services running. Version 1.3.0"],
    ];
    const rows = s.all("nav").flatMap((nav) => s.all("button, a", nav));
    expect(rows).toHaveLength(5);
    for (const [i, [title, line]] of lines.entries()) expect(s.text(rows[i]).replace(/\s/gu, "")).toContain(`${title}${line}`.replace(/\s/gu, ""));
    expect(s.has("invite someone")).toBe(false);
  });

  it.each([
    ["trouble", { scene: SCENES.trouble }, [["Systems", "5 systems, 1 deleted"], ["Mail", "Not sending since 09:40"], ["Documents", "One couldn’t be read"]]],
    ["nothing set up", { scene: SCENES.mailnew }, [["Mail", "Not set up"]]],
    ["nine people", { scene: SCENES.many }, [["People", "9 people, 2 admins"]]],
    ["the people unread", { before: (orbit) => orbit.fails("users") }, [["People", "Can’t be shown"]]],
    ["the sending settings unread", { before: (orbit) => orbit.fails("sending") }, [["Mail", "Sending can’t be shown"]]],
  ])("the rows say so when there is %s", async (_name, options, lines) => {
    const s = await screen.open({ phone: true, ...options });
    for (const [title, line] of lines) expect(s.has(line, s.navButton(title)), `${title}: ${s.text(s.navButton(title))}`).toBe(true);
  });

  it("gives each section a page of its own, with a way back", async () => {
    const s = await screen.open({ phone: true, scene: SCENES.trouble });
    for (const title of SECTIONS) {
      await s.press(title, s.all("nav")[0]);
      expect(s.all("h1, h2").map((h) => s.text(h)), title).toEqual([title]);
      expect(s.has("Three things need you"), `${title} carries the status line`).toBe(false);
      expect(s.needs(), `${title} carries the problems`).toBeNull();
      await s.press("‹ Administration");
      expect(s.has("Three things need you")).toBe(true);
      expect(s.problems()).toHaveLength(3);
    }
  });

  it("gives a person a page of their own, with a way back to People", async () => {
    const s = await screen.open({ phone: true });
    await s.person("Emma Harlow");
    expect(s.buttons("Rob Harlow")).toEqual([]);
    expect(s.buttons("Close")).toEqual([]);
    await s.press("‹ People");
    expect(s.cards("Emma Harlow")).toEqual([]);
    expect(s.buttons("Rob Harlow")).toHaveLength(1);
  });
});
