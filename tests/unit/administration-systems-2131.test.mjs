// @vitest-environment happy-dom
/*
 * Systems on the administration screen (#2131, owner decisions 19 and 52):
 * who owns each, a new one, and a deleted one brought back with one press or
 * deleted for good only once its name has been typed.
 */
import { describe, expect, it, vi } from "vitest";
import { FIVE, PASSWORD, SCENES } from "../support/administration-answers.mjs";
import { administrationScreen, LAYOUTS } from "../support/administration-screen.mjs";

vi.mock("$lib/backdrops/station.js", () => ({ mountStation: () => () => {} }));
const screen = administrationScreen("systems");
const LIFECYCLE = "POST /api/households/hh-allotment/lifecycle";
const ASK = "Delete The Allotment now?";

describe.each(LAYOUTS)("%s", (layout) => {
  const phone = layout === "phone";
  const open = async (/** @type {any} */ scene = {}, /** @type {any} */ before = undefined) => {
    const s = await screen.open({ phone, scene, before });
    await s.section("Systems");
    return s;
  };

  it("says who owns each system and what is in it", async () => {
    const s = await open();
    const owned = phone ? "" : "Owned by ";
    expect(s.has(`Seaside Cottage${owned}Emma Harlow · 3 members · 3 items`)).toBe(true);
    expect(s.has(`The Narrowboat${owned}Rob Harlow · 1 member · 2 items`)).toBe(true);
    expect(s.buttons("restore")).toEqual([]);
  });

  it("a new system says who can use it, and is created once", async () => {
    const s = await open();
    await s.press("new system");
    expect(s.has("The owner can add people and documents straight away.")).toBe(true);
    expect((await s.options("Owner")).map((one) => one.replace(" · you", "")).sort()).toEqual(["Emma Harlow", "Gran", "Ned Harlow", "Rob Harlow", "Sue Harlow"]);
    /* On a phone the chooser is a modal sheet: nothing behind it can be typed in until it is closed. */
    await s.key("Escape");
    expect(s.choosers()).toEqual([]);
    await s.fill("Name", "Shed");
    await s.choose("Owner", "Sue Harlow");
    await s.fill("Your password", PASSWORD);
    expect(await s.submitTwice("create it", "POST /api/admin/systems")).toEqual({ once: 1, after: 1 });
    expect(s.orbit.sent[0].body).toEqual({ name: "Shed", ownerId: "u-sue", currentPassword: PASSWORD });
    s.button("new system");
  });

  it("the owner is picked in Orbit's own chooser, and Esc closes only that", async () => {
    const s = await open();
    await s.press("new system");
    expect(s.all("select"), "no browser <select>").toEqual([]);
    await s.fill("Name", "Shed");
    await s.choose("Owner", "Emma Harlow");
    await s.opened("Owner");
    await s.key("Escape");
    expect(s.choosers()).toEqual([]);
    expect(s.has("Emma Harlow", s.picker("Owner"))).toBe(true);
    expect(s.field("Name").value).toBe("Shed");
    expect(s.orbit.sent).toEqual([]);
  });

  it("the owner starts as you, whoever the server lists first", async () => {
    const s = await open();
    expect(s.orbit.state.users[0].displayName, "the server lists someone else first").toBe("Gran");
    await s.press("new system");
    expect(s.text(s.picker("Owner"))).toMatch(/^Ned Harlow/);
  });

  it("a new system made without touching the owner is yours", async () => {
    const s = await open();
    await s.press("new system");
    await s.fill("Name", "Shed");
    await s.fill("Your password", PASSWORD);
    await s.press("create it");
    expect(s.orbit.wrote("POST /api/admin/systems")).toEqual([{ name: "Shed", ownerId: "u-fixture", currentPassword: PASSWORD }]);
  });

  it("when you aren't in the list, the owner starts as the first person shown", async () => {
    const s = await open({ users: FIVE().filter((one) => one.id !== "u-fixture") });
    await s.press("new system");
    const starts = s.text(s.picker("Owner"));
    const shown = await s.options("Owner");
    expect(shown[0]).toBe("Emma Harlow");
    expect(starts).toBe(shown[0]);
  });

  it("a refused new system keeps what was typed", async () => {
    const s = await open({}, (orbit) => orbit.refuse("POST /api/admin/systems", { status: 403, code: "recent_authentication_required", message: "Confirm your password" }));
    await s.press("new system");
    await s.fill("Name", "Shed");
    await s.fill("Your password", "not-the-password");
    await s.press("create it");
    expect(s.told()).toContain("that isn't your current password");
    expect(s.field("Name").value).toBe("Shed");
  });

  it("cancel makes nothing", async () => {
    const s = await open();
    await s.press("new system");
    await s.fill("Name", "Shed");
    await s.press("cancel");
    expect(s.orbit.sent).toEqual([]);
    await s.press("new system");
    expect(s.field("Name").value).toBe("");
  });

  it("a deleted system says when it is gone, and one press brings it back, once", async () => {
    const s = await open(SCENES.systems);
    expect(s.has("Deleted. Gone for good on 2 January")).toBe(true);
    expect(await s.submitTwice("restore", LIFECYCLE)).toEqual({ once: 1, after: 1 });
    expect(s.orbit.sent[0].body).toEqual({ action: "restore" });
  });

  it("deleting it for good asks, and sends nothing until its name is typed", async () => {
    const s = await open(SCENES.systems);
    await s.press("delete now…");
    expect(s.has(ASK)).toBe(true);
    expect(s.has("Its documents and history go for good. This can’t be undone.")).toBe(true);
    for (const typed of ["", "The Allotmen", "the allotment"]) {
      await s.fill("Type The Allotment to confirm", typed);
      await s.press("delete for good");
      expect(s.orbit.sent, `after “${typed}”`).toEqual([]);
    }
    await s.press("keep it for now");
    expect(s.has(ASK)).toBe(false);
    await s.press("delete now…");
    expect(s.field("Type The Allotment to confirm").value).toBe("");
  });

  it("with its name typed it is deleted once, and leaves the list", async () => {
    const s = await open(SCENES.systems);
    await s.press("delete now…");
    await s.fill("Type The Allotment to confirm", "The Allotment");
    expect(await s.submitTwice("delete for good", LIFECYCLE)).toEqual({ once: 1, after: 1 });
    expect(s.orbit.sent[0].body).toEqual({ action: "hard_delete", confirmation: "The Allotment" });
    expect(s.has("Deleted. Gone for good on")).toBe(false);
    expect(s.buttons("restore")).toEqual([]);
  });
});
