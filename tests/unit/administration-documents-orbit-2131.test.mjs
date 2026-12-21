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
  const open = async (/** @type {any} */ scene = {}) => {
    const s = await screen.open({ phone: layout === "phone", scene });
    await s.section("Documents");
    return s;
  };

  it("nothing wrong: one line, the limits, and the jobs folded", async () => {
    const s = await open();
    expect(s.all("h3").map((h) => s.text(h))).toEqual(["Reading documents", "Limits"]);
    expect(s.has("Nothing waiting. 41 documents read.")).toBe(true);
    expect(s.buttons("retry")).toEqual([]);
    expect(s.button("Recent jobs").getAttribute("aria-expanded")).toBe("false");
    expect(s.has("job 9a07")).toBe(false);
  });

  it("a document that couldn't be read says why, how often and when, and is tried again once", async () => {
    const s = await open(SCENES.trouble);
    expect(s.has("One document couldn’t be read. 41 others are done.")).toBe(true);
    expect(s.has("Reading text, job 4c1e")).toBe(true);
    expect(s.has("The virus scanner didn’t answer. Tried 3 times, last at 10:02")).toBe(true);
    expect(await s.submitTwice("retry", `POST /api/admin/operations/document-jobs/${FAILED_JOB().id}`)).toEqual({ once: 1, after: 1 });
    expect(s.orbit.sent[0].body).toEqual({ action: "retry", expectedStatus: "failed" });
    expect(s.buttons("retry")).toEqual([]);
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
    expect(s.has("The 25 most recent are kept.")).toBe(true);
  });

  it("the largest document is changed in place, and sent once", async () => {
    const s = await open();
    expect(s.has("The biggest file someone can add")).toBe(true);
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

  it("the exports kept are changed in place, and sent once", async () => {
    const s = await open();
    expect(s.has("2 for each system, 10 GB in all")).toBe(true);
    expect(s.has("6 hours")).toBe(true);
    await s.press("change exports kept");
    expect(s.has("The oldest export goes first when there’s no room.")).toBe(true);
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
    for (const id of ["document-parser", "notification-worker", "mailbox-ingestion"]) expect(s.has(id)).toBe(false);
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
    await s.fill("Address", "help@harlow.example");
    expect(await s.submitTwice("save", "POST /api/admin/contact")).toEqual({ once: 1, after: 1 });
    expect(s.orbit.sent[0].body).toEqual({ action: "set", expectedVersion: 1, address: "help@harlow.example" });
    expect(s.has("help@harlow.example")).toBe(true);
    expect(s.has("not set")).toBe(false);
  });
});
