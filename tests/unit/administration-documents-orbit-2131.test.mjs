// @vitest-environment happy-dom
/*
 * Documents and This Orbit (#2131, owner decision 52): the document that
 * couldn't be read and its retry, the folded recent jobs, the two limits, the
 * services, the public contact and what is running.
 */
import { describe, expect, it, vi } from "vitest";
import { FAILED_JOB, SCENES } from "../support/administration-answers.mjs";
import { administrationScreen, LAYOUTS } from "../support/administration-screen.mjs";

vi.mock("$lib/backdrops/station.js", () => ({ mountStation: () => () => {} }));
const screen = administrationScreen("documents-orbit");

describe.each(LAYOUTS)("Documents, on the %s", (layout) => {
  const open = async (/** @type {any} */ scene = {}, /** @type {any} */ before = undefined) => {
    const s = await screen.open({ phone: layout === "phone", scene, before });
    await s.section("Documents");
    return s;
  };

  it("nothing wrong: one line, the limits, and the jobs folded", async () => {
    const s = await open();
    expect(s.all("h3").map((h) => s.text(h))).toEqual(["Reading documents", "Limits"]);
    expect(s.has("Nothing waiting. 41 jobs done.")).toBe(true);
    expect(s.buttons("retry")).toEqual([]);
    expect(s.button("Recent jobs").getAttribute("aria-expanded")).toBe("false");
    expect(s.has("job 9a07")).toBe(false);
  });

  it("a document that couldn't be read says why, how often and when, and is tried again once", async () => {
    const s = await open(SCENES.trouble);
    expect(s.has("One document couldn’t be read. 41 others are done.")).toBe(true);
    expect(s.has("Reading text, job 4c1e")).toBe(true);
    expect(s.has("The virus scanner didn’t answer. Tried 3 times, last at 10:02")).toBe(true);
    expect(await s.submitTwice("Retry reading text, job 4c1e", `POST /api/admin/operations/document-jobs/${FAILED_JOB().id}`)).toEqual({ once: 1, after: 1 });
    expect(s.orbit.sent[0].body).toEqual({ action: "retry", expectedStatus: "failed" });
    expect(s.buttons("Retry reading text, job 4c1e")).toEqual([]);
  });

  it("the recent jobs open, newest first", async () => {
    const s = await open(SCENES.trouble);
    await s.press("Recent jobs");
    expect(s.button("Recent jobs").getAttribute("aria-expanded")).toBe("true");
    expect(s.has("Reading text, job 9a07")).toBe(true);
    expect(s.has("done, 10:08")).toBe(true);
    expect(s.has("Page previews, job 77f2")).toBe(true);
    const words = s.text();
    const places = ["9a07", "77f2", "5b10"].map((id) => words.indexOf(`job ${id}`));
    expect(places.every((at) => at >= 0), words).toBe(true);
    expect(places).toEqual([...places].sort((a, b) => a - b));
    expect(s.has("The 25 most recent are shown.")).toBe(true);
  });

  it("the largest document is changed in place, and sent once", async () => {
    const s = await open();
    expect(s.has("Largest documentThe default")).toBe(true);
    expect(s.has("50 MB")).toBe(true);
    await s.press("change largest document");
    expect(s.has("If something sits in front of Orbit, such as a reverse proxy, it must allow files this big too.")).toBe(true);
    expect(s.field("Largest document, in MB").value).toBe("50");
    await s.fill("Largest document, in MB", "80");
    expect(await s.submitTwice("save", "POST /api/admin/upload-limit")).toEqual({ once: 1, after: 1 });
    expect(s.orbit.sent[0].body).toEqual({ action: "set", expectedVersion: 5, megabytes: 80 });
    expect(s.has("80 MB")).toBe(true);
    s.button("change largest document");
  });

  it("the document form keeps its range, what happens to files already kept, and mail's own limit", async () => {
    const s = await open();
    await s.press("change largest document");
    for (const words of ["From 1 MB to 100 MB", "Documents already kept are unaffected", "Mail has its own limit, under Mail"]) expect(s.has(words), words).toBe(true);
    const field = s.field("Largest document, in MB");
    expect([field.getAttribute("min"), field.getAttribute("max")]).toEqual(["1", "100"]);
    expect(s.buttons("use the default")).toEqual([]);
  });

  it("a document limit somebody set says so, and goes back to the default once", async () => {
    const s = await open({}, (orbit) => Object.assign(orbit.limits.upload, { maxBytes: 80 * 1_048_576, overrideBytes: 80 * 1_048_576 }));
    expect(s.has("Largest documentSet by an admin. The default is 50 MB.")).toBe(true);
    expect(s.has("80 MB")).toBe(true);
    await s.press("change largest document");
    expect(await s.submitTwice("use the default (50 MB)", "POST /api/admin/upload-limit")).toEqual({ once: 1, after: 1 });
    expect(s.orbit.sent[0].body).toEqual({ action: "default", expectedVersion: 5 });
    expect(s.has("Largest documentThe default")).toBe(true);
    expect(s.has("80 MB")).toBe(false);
  });

  it("the export form keeps its ranges and what happens to exports already written", async () => {
    const s = await open();
    expect(s.has("Exports keptThe default")).toBe(true);
    await s.press("change exports kept");
    expect(s.has("From 1 to 720 hours, 1 to 10 per system, 1 GB and up")).toBe(true);
    expect(s.text()).toMatch(/shorter time applies to exports already written/i);
    expect(["Keep for, in hours", "Kept per system"].map((label) => [s.field(label).getAttribute("min"), s.field(label).getAttribute("max")])).toEqual([["1", "720"], ["1", "10"]]);
    expect(s.buttons("use the default")).toEqual([]);
  });

  it("export limits somebody set say so, and go back to the default once", async () => {
    const s = await open({}, (orbit) => Object.assign(orbit.limits.archive, { retentionHours: 12, overrides: { ...orbit.limits.archive.overrides, retentionHours: 12 } }));
    expect(s.has("12 hours")).toBe(true);
    expect(s.text()).toMatch(/Exports kept ?Set by an admin\. The default is [^.]*6 hours/);
    await s.press("change exports kept");
    expect(await s.submitTwice("use the default", "POST /api/admin/archive-storage")).toEqual({ once: 1, after: 1 });
    expect(s.orbit.sent[0].body).toEqual({ action: "default", expectedVersion: 7 });
    expect(s.has("Exports keptThe default")).toBe(true);
    expect(s.has("12 hours")).toBe(false);
  });

  it.each([
    ["how big they are and that none wait", { previewBytes: 212 * 1_048_576, previewsPending: 0 }, /Page previews: [^.]*212 MB[^.]*\bnone\b/],
    ["how many are not yet drawn", { previewBytes: 212 * 1_048_576, previewsPending: 3 }, /Page previews: [^.]*212 MB[^.]*\b3\b/],
    ["unknown for a figure the server did not have", { previewBytes: null, previewsPending: null }, /Page previews: [^.]*unknown[^.]*unknown/],
  ])("the page previews say %s", async (_name, previews, says) => {
    const s = await open({ previews });
    await s.press("Recent jobs");
    expect(s.text()).toMatch(says);
    expect(s.text()).not.toMatch(/212 kept|Page previews: [^.]*\b0\b/);
  });

  it("the exports kept are changed in place, and sent once", async () => {
    const s = await open();
    expect(s.has("2 for each system, 10 GB in all")).toBe(true);
    expect(s.has("6 hours")).toBe(true);
    await s.press("change exports kept");
    expect(s.has("When a system has more than its number, the oldest goes. When all of them pass the space, the oldest downloaded one goes first.")).toBe(true);
    expect(["Keep for, in hours", "Kept per system", "Space for all of them, in GB"].map((label) => s.field(label).value)).toEqual(["6", "2", "10"]);
    await s.fill("Kept per system", "3");
    expect(await s.submitTwice("save", "POST /api/admin/archive-storage")).toEqual({ once: 1, after: 1 });
    expect(s.orbit.sent[0].body).toEqual({ action: "set", expectedVersion: 7, retentionHours: 6, keepPerHousehold: 3, maxTotalGigabytes: 10 });
    expect(s.has("3 for each system, 10 GB in all")).toBe(true);
  });

  it("cancel leaves a limit as it was", async () => {
    const s = await open();
    await s.press("change largest document");
    await s.fill("Largest document, in MB", "99");
    await s.press("cancel");
    expect(s.orbit.sent).toEqual([]);
    expect(s.has("50 MB")).toBe(true);
    await s.press("change largest document");
    expect(s.field("Largest document, in MB").value).toBe("50");
  });
});

describe.each(LAYOUTS)("This Orbit, on the %s", (layout) => {
  const open = async (/** @type {any} */ scene = {}) => {
    const s = await screen.open({ phone: layout === "phone", scene });
    await s.section("This Orbit");
    return s;
  };

  it("lists the services in the ratified order, by their plain names", async () => {
    const s = await open();
    expect(s.all("h3").map((h) => s.text(h))).toEqual(["Services", "Set once"]);
    const words = s.text();
    const places = ["Database", "Virus scanner", "Document reader", "Scheduler"].map((name) => words.indexOf(name));
    expect(places.every((at) => at >= 0), words).toBe(true);
    expect(places).toEqual([...places].sort((a, b) => a - b));
    expect(s.has("healthy")).toBe(true);
    expect(s.text(), "a healthy service shows the word only").not.toMatch(/last success|signatures/);
    for (const id of ["document-parser", "notification-worker", "mailbox-ingestion"]) expect(s.has(id)).toBe(false);
  });

  it.each([
    ["one that is down", "Virus scanner", { "virus-scanner": { state: "down" } }, /unreachable/],
    ["one that is retrying", "Document reader", { "document-parser": { state: "warn", lastErrorAt: "2026-12-21T10:30:00.000Z" } }, /retrying/],
    ["a scanner with old signatures", "Virus scanner", { "virus-scanner": { state: "warn", signaturesAt: "2026-12-11T10:42:00.000Z" } }, /out of date/],
    ["one that is switched off", "Virus scanner", { "virus-scanner": { state: "off" } }, /off by choice/],
  ])("%s says what is the matter under its name", async (_name, name, unwell, detail) => {
    const s = await open({ unwell });
    const words = s.text().slice(s.text().indexOf("Services"));
    expect(words).toMatch(detail);
    expect(words.search(detail)).toBeGreaterThan(words.indexOf(name));
    const next = ["Database", "Virus scanner", "Document reader", "Scheduler", "Set once"].map((one) => words.indexOf(one)).filter((at) => at > words.indexOf(name));
    expect(words.search(detail)).toBeLessThan(Math.min(...next));
  });

  it("says what is running, and that nothing leaves the machine", async () => {
    const s = await open();
    expect(s.has("Orbit 1.3.0 · preview · fd6a7e6 · self-hosted, nothing leaves this machine")).toBe(true);
  });

  it("the public contact is set in place, and sent once", async () => {
    const s = await open();
    expect(s.has("Who to ask when someone can’t sign in")).toBe(true);
    expect(s.has("not set")).toBe(true);
    await s.press("set public contact");
    expect(s.has("Shown to people who can’t sign in, so they know who to ask.")).toBe(true);
    expect(s.has("Anyone can read it, signed in or not")).toBe(true);
    expect(s.buttons("remove it")).toEqual([]);
    await s.fill("Address", "help@harlow.example");
    expect(await s.submitTwice("save", "POST /api/admin/contact")).toEqual({ once: 1, after: 1 });
    expect(s.orbit.sent[0].body).toEqual({ action: "set", expectedVersion: 1, address: "help@harlow.example" });
    expect(s.has("help@harlow.example")).toBe(true);
    expect(s.has("not set")).toBe(false);
  });

  it("an address that is set can be removed, once", async () => {
    const s = await open({ contact: { address: "help@harlow.example", version: 4, updatedAt: null } });
    await s.press("change public contact");
    expect(s.field("Address").value).toBe("help@harlow.example");
    s.button("save");
    expect(await s.submitTwice("remove it", "POST /api/admin/contact")).toEqual({ once: 1, after: 1 });
    expect(s.orbit.sent[0].body).toEqual({ action: "clear", expectedVersion: 4 });
    expect(s.has("help@harlow.example")).toBe(false);
    expect(s.has("not set")).toBe(true);
  });
});
