// @vitest-environment happy-dom
/*
 * What needs the administrator (#2131, owner decision 52): the "Needs you"
 * block, its rows, their order, and red against amber. Red is something that
 * cannot wait; amber can.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { themePreferenceUpdateSchema } from "../../src/lib/preferences.ts";
import { NOW, SCENES } from "../support/administration-answers.mjs";
import { administrationScreen, LAYOUTS } from "../support/administration-screen.mjs";

vi.mock("$lib/backdrops/station.js", () => ({ mountStation: () => () => {} }));
const screen = administrationScreen("problems");

/** scene, severity, title, explanation, button */
const ROWS = [
  ["trouble", "bad", "Orbit can’t send mail", "Since 09:40. Invites, reminders and sign-in codes aren’t going out", "see mail"],
  ["trouble", "bad", "A document couldn’t be read", "The virus scanner didn’t answer", "see documents"],
  ["locked", "bad", "Encrypted details are locked", "Orbit can’t find its encryption key. Nothing is lost, but notes and references on 14 items and 3 mail messages can’t be read, and items can’t be edited until the key is back", "how to restore the key ↗"],
  ["damaged", "bad", "Some encrypted details are damaged", "6 values can’t be recovered, on 4 items, 1 mail message and 1 document", "how to repair them"],
  ["keychange", "warn", "A change of encryption key isn’t finished", "Started 3 days ago. Everything still opens. Finish it so the old key can be removed", "how to finish it ↗"],
  ["keylost", "bad", "A change of encryption key was never finished", "Started 3 days ago, and Orbit no longer has the second key. Check how far it got before changing anything", "how to check ↗"],
  ["sending", "warn", "Sending isn’t set up", "Orbit can’t send invites, reminders or address checks", "set up mail"],
  ["mailnew", "warn", "Mail isn’t set up", "Orbit can’t send invites, reminders or address checks, or take in forwarded mail", "set up mail"],
  ["bundle", "warn", "No recovery bundle saved", "Without it, encrypted details can’t be recovered if this machine fails", "how to save one ↗"],
];
const cases = LAYOUTS.flatMap((layout) => ROWS.map((row) => [layout, ...row]));
/** The block shows on the desk beside the open section; on a phone, on the list. */
const titles = (s) => s.problems().map((row) => ROWS.find(([, , title]) => s.has(title, row))?.[2] ?? s.text(row));

describe("each row", () => {
  it.each(cases)("%s, %s: %s, “%s”", async (layout, scene, severity, title, why, action) => {
    const s = await screen.open({ phone: layout === "phone", scene: SCENES[scene] });
    const row = s.problem(title);
    expect(row.dataset.severity).toBe(severity);
    expect(s.has(`${title}${why}`, row)).toBe(true);
    s.button(action, row);
  });

  it("says exactly what is drawn and no more: a lost key leaves no second row about the change", async () => {
    const s = await screen.open({ scene: SCENES.keylost });
    expect(titles(s)).toEqual(["A change of encryption key was never finished"]);
  });
});

describe("the block", () => {
  it.each(LAYOUTS)("%s: keeps the ratified order whatever is wrong", async (layout) => {
    const s = await screen.open({
      phone: layout === "phone",
      scene: {
        ...SCENES.bundle, ...SCENES.keychange, jobs: SCENES.trouble.jobs, jobCounts: SCENES.trouble.jobCounts,
        metadata: SCENES.damaged.metadata, sending: SCENES.sending.sending, probes: SCENES.sending.probes,
      },
      before: (orbit) => orbit.fails("contact"),
    });
    const order = titles(s).map((title) => (/part/.test(title) ? "unread" : title));
    expect(order).toEqual([
      "A document couldn’t be read", "Some encrypted details are damaged", "A change of encryption key isn’t finished",
      "unread", "Sending isn’t set up", "No recovery bundle saved",
    ]);
  });

  it("is not drawn when nothing needs anybody", async () => {
    const s = await screen.open();
    expect(s.needs()).toBeNull();
  });
});

describe("a problem is not repeated on the page that already shows it", () => {
  it("setting up mail is not asked for again on Mail", async () => {
    const s = await screen.open({ scene: SCENES.sending });
    s.problem("Sending isn’t set up");
    await s.press("set up mail", s.needs());
    expect(s.all("h2").map((h) => s.text(h))).toContain("Mail");
    expect(s.needs()).toBeNull();
    await s.section("Systems");
    s.problem("Sending isn’t set up");
  });

  it("parts not read are not listed again on the section that says so itself", async () => {
    const s = await screen.open({ before: (orbit) => orbit.fails("users", "sending") });
    expect(s.needs()).toBeNull();
    await s.section("Mail");
    expect(s.needs()).toBeNull();
    await s.section("Documents");
    s.problem("Two parts of this page couldn’t be read");
  });
});

describe("a row's button goes to the thing", () => {
  it.each(LAYOUTS)("%s: “see mail” opens Mail, “see documents” opens Documents", async (layout) => {
    const s = await screen.open({ phone: layout === "phone", scene: SCENES.trouble });
    await s.press("see mail", s.problem("Orbit can’t send mail"));
    expect(s.has("Stopped at 09:40. The mail server refused the password.")).toBe(true);
    if (s.phone) await s.press("‹ Administration");
    await s.press("see documents", s.problem("A document couldn’t be read"));
    expect(s.has("Reading text, job 4c1e")).toBe(true);
  });

  it.each([["locked", "how to restore the key ↗"], ["keychange", "how to finish it ↗"], ["keylost", "how to check ↗"], ["bundle", "how to save one ↗"]])(
    "%s: “%s” leads to the guide without losing this page", async (scene, words) => {
      const s = await screen.open({ scene: SCENES[scene] });
      const link = s.button(words);
      expect(link.tagName).toBe("A");
      expect(link.getAttribute("href")).toBeTruthy();
      expect(link.getAttribute("target")).toBe("_blank");
      expect(outsideRel(link), "withholds the opener and the referrer").toEqual(["noopener", "noreferrer"]);
    });
});

/** The words a link's rel carries, sorted. Both are needed: noopener alone sends the instance's address to the site as the Referer. @param {Element} link */
const outsideRel = (link) => (link.getAttribute("rel") ?? "").toLowerCase().split(/\s+/u).filter(Boolean).sort();

describe("every link that opens an outside site withholds the opener and the referrer (W-W15)", () => {
  /** where, scene, section to open, how to reach the link, the link's words */
  const LINKS = [
    ["Needs you: restore the key", SCENES.locked, null, null, "how to restore the key ↗"],
    ["Needs you: finish the key change", SCENES.keychange, null, null, "how to finish it ↗"],
    ["Needs you: check the key change", SCENES.keylost, null, null, "how to check ↗"],
    ["Needs you: save a recovery bundle", SCENES.bundle, null, null, "how to save one ↗"],
    ["Mail: settings that could not be copied", { ...SCENES.sending, importSkipped: { reason: "lines_unusable" } }, "Mail", null, "How ↗"],
    ["Mail: settings that were copied", SCENES.copied, "Mail", null, "How ↗"],
    ["Documents: the install guide", {}, "Documents", "change largest document", "The install guide says how ↗"],
  ];
  it.each(LAYOUTS.flatMap((layout) => LINKS.map((row) => [layout, ...row])))("%s, %s", async (layout, _where, scene, section, open, words) => {
    const s = await screen.open({ phone: layout === "phone", scene });
    if (section) await s.section(section);
    if (open) await s.press(open);
    const link = s.button(words);
    expect(link.tagName).toBe("A");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(outsideRel(link)).toEqual(["noopener", "noreferrer"]);
  });
});

describe("no page in web/src sends another site the instance's address (W-W15)", () => {
  // chunk-inputs: web/src/**
  const root = path.resolve(import.meta.dirname, "../../web/src");
  const anchors = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".svelte")).flatMap((name) =>
    [...readFileSync(path.join(root, name), "utf8").matchAll(/<a\b(?:[^>{]|\{[^}]*\})*>/gu)].map(([tag]) => ({ name, tag })));
  const rel = (tag) => (/\brel="([^"]*)"/u.exec(tag)?.[1] ?? "").split(/\s+/u);
  const newTab = anchors.filter(({ tag }) => /\starget=(?!"_self")/u.test(tag));
  /* Marked external, or a written-out address: a path of Orbit's own ("/…") is not another site. */
  const outside = anchors.filter(({ tag }) => (rel(tag).includes("external") && !/\bhref="\//u.test(tag)) || /\bhref=["'{`]+https?:/u.test(tag));

  it("finds the links it is about", () => {
    expect(newTab.length).toBeGreaterThanOrEqual(4);
    expect(new Set(outside.map(({ name }) => name))).toEqual(new Set(["routes/about/+page.svelte", "routes/about/Credit.svelte"]));
  });
  it("every link that opens a new tab carries noopener and noreferrer", () => {
    expect(newTab.filter(({ tag }) => !rel(tag).includes("noopener") || !rel(tag).includes("noreferrer"))).toEqual([]);
  });
  it("every link to another site in the same tab carries noreferrer", () => {
    expect(outside.filter(({ tag }) => !rel(tag).includes("noreferrer"))).toEqual([]);
  });
});

describe("the recovery bundle's commands live in the guide", () => {
  it.each(LAYOUTS)("%s: the button opens the guide at that section, and the page repeats none of it", async (layout) => {
    const s = await screen.open({ phone: layout === "phone", scene: SCENES.bundle });
    const link = s.button("how to save one ↗");
    expect(link.tagName).toBe("A");
    expect(link.getAttribute("href")).toMatch(/\/docs\/administrator-operations\.md#exporting-a-recovery-bundle$/);
    expect(s.text()).not.toMatch(/export-recovery-bundle|passphrase/);
    expect(s.all("[role=dialog]")).toEqual([]);
  });
});

describe("a service that isn't healthy needs you", () => {
  it.each(LAYOUTS.flatMap((layout) => [
    [layout, "down", "bad", { "virus-scanner": { state: "down" } }, "irus scanner"],
    [layout, "a warning", "warn", { "document-parser": { state: "warn", lastErrorAt: "2026-12-21T10:30:00.000Z" } }, "ocument reader"],
  ]))("%s: %s is %s, and “see services” opens This Orbit", async (layout, _state, severity, unwell, name) => {
    const s = await screen.open({ phone: layout === "phone", scene: { unwell } });
    expect(s.problems()).toHaveLength(1);
    const [row] = s.problems();
    expect(row.dataset.severity).toBe(severity);
    expect(s.text(row)).toContain(name);
    expect(s.has("All services running")).toBe(false);
    expect(s.has("Everything is working")).toBe(false);
    await s.press("see services", row);
    expect(s.all("h3").map((h) => s.text(h))).toContain("Services");
  });

  it("one switched off by choice does not", async () => {
    const s = await screen.open({ scene: { unwell: { "virus-scanner": { state: "off" } } } });
    expect(s.needs()).toBeNull();
    expect(s.has("Everything is working")).toBe(true);
  });
});

describe("damaged details are repaired from the row itself", () => {
  it.each(LAYOUTS)("%s: the repairs open in place, and close", async (layout) => {
    const s = await screen.open({ phone: layout === "phone", scene: SCENES.damaged });
    const row = () => s.needs();
    expect(s.button("how to repair them", row()).getAttribute("aria-expanded")).toBe("false");
    expect(s.has("type it again and save")).toBe(false);
    await s.press("how to repair them", row());
    for (const words of [
      "An item’s note or reference", "type it again and save", "A mail message", "forward it again",
      "A document", "remove it, then attach it again", "The log names each one. More can turn up as items are opened.",
    ]) expect(s.has(words, row()), words).toBe(true);
    expect(s.button("close", row()).getAttribute("aria-expanded")).toBe("true");
    await s.press("close", row());
    expect(s.has("type it again and save")).toBe(false);
  });
});

describe("hiding the recovery bundle's row", () => {
  it.each(LAYOUTS)("%s: takes two presses, and keeps it when you change your mind", async (layout) => {
    /* None of these is the default, so a save that puts the defaults back is seen. */
    const own = { textSize: "large", labelDays: 90, skyDriver: "warning", planetSize: "importance", importanceOfferDismissed: true };
    const s = await screen.open({ phone: layout === "phone", scene: { ...SCENES.bundle, preferences: { themeId: "clouds", ...own } } });
    await s.press("hide", s.needs());
    expect(s.has("Hide this until the next key change?", s.needs())).toBe(true);
    expect(s.orbit.sent).toEqual([]);
    await s.press("keep it", s.needs());
    s.problem("No recovery bundle saved");
    expect(s.orbit.sent).toEqual([]);

    await s.press("hide", s.needs());
    await s.press("hide it", s.needs());
    expect(s.orbit.wrote("PUT /api/preferences")).toEqual([{ theme: "clouds", ...own, recoveryBundleWarningDismissedAt: expect.any(String) }]);
    expect(themePreferenceUpdateSchema.safeParse(s.orbit.sent[0].body).success, "the route takes it").toBe(true);
    expect(s.needs()).toBeNull();
    expect(s.has("Everything is working")).toBe(true);
  });

  it("saves the choice once when “hide it” is pressed twice", async () => {
    const s = await screen.open({ scene: SCENES.bundle });
    await s.press("hide", s.needs());
    expect(await s.submitTwice("hide it", "PUT /api/preferences")).toEqual({ once: 1, after: 1 });
  });

  it("comes back after the next key change", async () => {
    const s = await screen.open({ scene: {
      dismissedAt: "2026-12-01T09:00:00.000Z", bundle: { exported: false, exportedAt: null, rotationCompletedAt: "2026-12-20T09:00:00.000Z" },
    } });
    s.problem("No recovery bundle saved");
  });

  it("stays hidden until then", async () => {
    const s = await screen.open({ scene: { dismissedAt: NOW, bundle: { exported: false, exportedAt: null, rotationCompletedAt: "2026-12-20T09:00:00.000Z" } } });
    expect(s.needs()).toBeNull();
  });
});
