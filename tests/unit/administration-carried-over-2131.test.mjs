// @vitest-environment happy-dom
/*
 * Behaviour older issues fixed that the redesigned administration screen
 * (#2131) keeps, moved here from the tests of the layout it replaces. Each
 * block names the issue it came from.
 */
import { describe, expect, it, vi } from "vitest";
import { MAILBOX, PASSWORD, SCENES, SENDING } from "../support/administration-answers.mjs";
import { administrationScreen, LAYOUTS } from "../support/administration-screen.mjs";

vi.mock("$lib/backdrops/station.js", () => ({ mountStation: () => () => {} }));
const screen = administrationScreen("carried-over");
const ADMIN_READS = ["users", "relay", "sending", "contact", "uploadLimit", "mailLimit", "archiveStorage", "rotation", "metadata", "recoveryBundle", "services", "operations"];
const MAILBOX_POST = "POST /api/admin/mailbox";

describe.each(LAYOUTS)("%s", (layout) => {
  const phone = layout === "phone";
  const unfold = async (s) => {
    await s.press("More for the mailbox");
    for (const fold of s.buttons("Connection details")) { fold.click(); await s.turn(); }
  };

  describe("somebody who stopped being an administrator (#1355)", () => {
    it("is offered no try again that could never work, and the shell reads who they are again", async () => {
      const s = await screen.open({ phone, before: (orbit) => { orbit.failsAs(403); orbit.fails(...ADMIN_READS); } });
      expect(s.buttons("try again")).toEqual([]);
      expect(s.place.refreshed).not.toEqual([]);
    });

    it("one read failing for another reason keeps its try again and asks the shell nothing", async () => {
      const s = await screen.open({ phone, before: (orbit) => orbit.fails("uploadLimit") });
      await s.section("Documents");
      expect(s.buttons("try again").length).toBeGreaterThan(0);
      expect(s.place.refreshed).toEqual([]);
    });
  });

  describe("asking again after a failed read", () => {
    it("a second press while the first is still out asks nothing more", async () => {
      const s = await screen.open({ phone, before: (orbit) => orbit.fails("users") });
      await s.section("People");
      const before = s.orbit.reads.filter((one) => one.path === "/api/admin/users").length;
      await s.pressTwice("try again");
      expect(s.orbit.reads.filter((one) => one.path === "/api/admin/users").length - before).toBe(1);
    });

    it("what the press put right is not marked as tried again, and what it didn't is", async () => {
      const s = await screen.open({ phone, before: (orbit) => orbit.fails("users", "sending") });
      await s.section("People");
      s.orbit.recovers();
      s.orbit.fails("sending");
      await s.press("try again");
      expect(s.has("Tried again")).toBe(false);
      s.row("Emma Harlow");
      await s.section("Mail");
      expect(s.has("Tried again, still no answer")).toBe(true);
    });
  });

  describe("when a change lands and the read after it fails (#1316, #1584)", () => {
    const broken = async (scene, section) => {
      const s = await screen.open({ phone, scene });
      await s.section(section);
      return s;
    };
    const DONE = /done —.*reload/i;

    it("a disabled person is said to be disabled, never that it failed", async () => {
      const s = await broken({}, "People");
      s.row("Emma Harlow").click();
      await s.turn();
      await s.press("Disable", s.card("Emma Harlow"));
      s.orbit.fails("workspace");
      await s.press("disable Emma");
      expect(s.told()).toMatch(/Emma Harlow is disabled/);
      expect(s.told()).toMatch(DONE);
    });

    it("a system deleted for good is said to be gone, and can't be restored", async () => {
      const s = await broken(SCENES.systems, "Systems");
      await s.press("delete now…");
      await s.fill("Type The Allotment to confirm", "The Allotment");
      s.orbit.fails("workspace");
      await s.press("delete for good");
      expect(s.told()).toContain("The Allotment is gone for good");
      expect(s.told()).toMatch(/reload/);
      expect(s.told()).not.toContain("not deleted");
      expect(s.buttons("restore")).toEqual([]);
    });

    it("a new mailbox password closes its form, is not left in the page, and says done", async () => {
      const s = await broken({}, "Mail");
      await s.press("More for the mailbox");
      await s.press("Change the mailbox password");
      await s.fill("New mailbox password", "hunter2-not-real");
      for (const field of s.fields("Your password")) { field.value = PASSWORD; field.dispatchEvent(new Event("input", { bubbles: true })); }
      s.orbit.fails("workspace");
      await s.press("check and save");
      expect(s.fields("New mailbox password")).toEqual([]);
      expect(s.told()).toMatch(DONE);
    });

    it("a new limit closes its form and says done", async () => {
      const s = await broken({}, "Documents");
      await s.press("change largest document");
      await s.fill("Largest document, in MB", "80");
      s.orbit.fails("workspace");
      await s.press("save");
      expect(s.fields("Largest document, in MB")).toEqual([]);
      expect(s.told()).toMatch(DONE);
    });
  });

  describe("mail", () => {
    const open = async (scene = {}) => {
      const s = await screen.open({ phone, scene });
      await s.section("Mail");
      return s;
    };

    it("asks for no authserv-id, shows none, and saves without one (#1681)", async () => {
      const s = await open({ mailbox: MAILBOX({ trustedAuthservId: "mx.provider.test", effectiveAuthservId: "mx.provider.test" }) });
      await unfold(s);
      await s.press("change mailbox…");
      await s.press("More settings, already filled in");
      expect(s.root().innerHTML).not.toMatch(/authserv|Authentication-Results|mx\.provider\.test/iu);
      expect(s.text()).not.toMatch(/DKIM|no mail will be matched/iu);
      await s.fill("Its password", "fake-mailbox-password");
      await s.press("check and save");
      expect(s.orbit.wrote(MAILBOX_POST)).toHaveLength(1);
      expect(s.orbit.wrote(MAILBOX_POST)[0]).not.toHaveProperty("trustedAuthservId");
    });

    it("with Mailcow, a setup check that finds nothing says which Mailcow setting to change (#1631, #1660)", async () => {
      const s = await open();
      await s.press("More for the mailbox");
      const answer = s.orbit.answer;
      s.orbit.answer = async (method, path, body) => {
        const done = await answer(method, path, body);
        if (body?.action === "probe" && done) done.json.outcome = "not_delivered";
        return done;
      };
      await s.press("Run the setup check");
      const text = s.told();
      expect(text).toContain("Set handling for tagged mail");
      expect(text).toContain("Mailbox › Settings");
      expect(text.indexOf("Do nothing")).toBeGreaterThan(text.indexOf("Set handling for tagged mail"));
      expect(text.indexOf("subfolder Orbit never reads")).toBeGreaterThan(text.indexOf("Set handling for tagged mail"));
    });

    it.each(["gmail", "other"])("with %s it does not mention Mailcow's setting (#1631)", async (providerProfile) => {
      const s = await open({ mailbox: MAILBOX({ providerProfile }) });
      await s.press("More for the mailbox");
      const answer = s.orbit.answer;
      s.orbit.answer = async (method, path, body) => {
        const done = await answer(method, path, body);
        if (body?.action === "probe" && done) done.json.outcome = "not_delivered";
        return done;
      };
      await s.press("Run the setup check");
      expect(s.told()).toMatch(/not delivered|didn’t arrive/);
      expect(s.told()).not.toMatch(/tagged mail/i);
    });

    /** The block under a heading of the Mail section. @param {any} s @param {string} name */
    const blockOf = (s, name) => {
      const heading = s.all("h3").find((h) => s.text(h) === name);
      if (!heading?.parentElement) throw new Error(`no “${name}” block in: ${s.text()}`);
      return heading.parentElement;
    };

    it("says why the last tests failed as soon as it opens, each in its own block (#1670)", async () => {
      /* Nothing newer than either test says otherwise, so both still stand. Two different answers, so one block cannot borrow the other's. */
      const s = await open({ mailbox: MAILBOX({ health: { ...MAILBOX().health, checkedAt: "2026-12-21T08:30:00.000Z" } }), sending: SENDING({ lastSent: null }), probes: {
        mailbox: { result: "provider_unavailable", at: "2026-12-21T09:00:00.000Z" }, relay: { result: "smtp_rejected", at: "2026-12-21T09:30:00.000Z" },
      } });
      const mailbox = blockOf(s, "Mailbox"), sending = blockOf(s, "Sending");
      expect(s.has("Stopped at 09:00. The mail server couldn’t be reached.", mailbox)).toBe(true);
      expect(s.has("refused the password", mailbox)).toBe(false);
      expect(s.has("Stopped at 09:30. The mail server refused the password.", sending)).toBe(true);
      expect(s.has("couldn’t be reached", sending)).toBe(false);
      expect(s.has("Sending as orbit@harlow.example")).toBe(false);
    });

    it("with no stored answer, no failure line shows on open (#1670)", async () => {
      const s = await open({ probes: { mailbox: null, relay: null } });
      for (const name of ["Mailbox", "Sending"]) {
        const block = blockOf(s, name);
        expect(s.has("Stopped", block), `${name}: ${s.text(block)}`).toBe(false);
        expect(s.has("couldn’t be reached", block), name).toBe(false);
        expect(s.has("refused the password", block), name).toBe(false);
        expect(s.has("The last check failed", block), name).toBe(false);
      }
    });

    it("never shows a raw provider answer, and calls nothing a relay (#1626, #1627)", async () => {
      const s = await open({ ...SCENES.trouble, mailbox: MAILBOX({ health: { status: "provider_unavailable", smtp: "provider_unavailable", imap: "provider_unavailable", checkedAt: null, credentialLocked: false } }) });
      await unfold(s);
      expect(s.text()).not.toMatch(/ECONN|ENOTFOUND|password=|provider_unavailable|smtp_rejected|relay/iu);
    });

    it("a mailbox form left open is closed, and starts afresh, next time (#1738)", async () => {
      const s = await open();
      await s.press("change mailbox…");
      await s.press("Gmail");
      await s.press("cancel");
      await s.press("change mailbox…");
      expect(s.button("Mailcow").getAttribute("aria-pressed")).toBe("true");
      expect(s.field("Mail server").value).toBe("mail.harlow.example");
    });
  });

  describe("page previews (#1433, #1803)", () => {
    const jobs = async (answer) => {
      const s = await screen.open({ phone, before: (orbit) => {
        const real = orbit.answer;
        orbit.answer = async (method, path, body) => {
          const done = await real(method, path, body);
          if (path === "/api/admin/documents/health" && done) Object.assign(done.json.health, answer);
          return done;
        };
      } });
      await s.section("Documents");
      await s.press("Recent jobs");
      return s;
    };

    it("says none are waiting, and how many are", async () => {
      expect((await jobs({ previewsPending: 0 })).text()).toMatch(/Page previews: [^.]*\bnone\b/);
    });

    it("a health answer with no figures at all draws no previews line (UT-W2)", async () => {
      const s = await screen.open({ phone, scene: { previews: {} } });
      await s.section("Documents");
      await s.press("Recent jobs");
      expect(s.has("The 25 most recent are shown.")).toBe(true);
      expect(s.text()).not.toMatch(/Page previews:|not yet drawn|waiting is unknown|none waiting/);
    });

    it("figures the server did not have are never shown as none or 0", async () => {
      const s = await jobs({ previewBytes: null, previewsPending: null });
      expect(s.text()).toMatch(/Page previews: [^.]*unknown[^.]*unknown/);
      expect(s.text()).not.toMatch(/Page previews: [^.]*(\bnone\b|\b0\b)/);
    });
  });
});

describe("whether the recovery bundle's row is drawn (#1508)", () => {
  const ROTATED_AT = "2026-12-10T12:00:00.000Z", BEFORE = "2026-12-01T12:00:00.000Z", AFTER = "2026-12-12T12:00:00.000Z";
  const none = { exported: false, exportedAt: null };
  it.each([
    ["exported, never rotated", { exported: true, exportedAt: BEFORE, rotationCompletedAt: null }, null, false],
    ["exported, with a dismissal that does not matter", { exported: true, exportedAt: AFTER, rotationCompletedAt: ROTATED_AT }, AFTER, false],
    ["not exported, never dismissed, never rotated", { ...none, rotationCompletedAt: null }, null, true],
    ["not exported, never dismissed, rotated", { ...none, rotationCompletedAt: ROTATED_AT }, null, true],
    ["dismissed after the last rotation", { ...none, rotationCompletedAt: ROTATED_AT }, AFTER, false],
    ["dismissed, and no rotation has ever completed", { ...none, rotationCompletedAt: null }, BEFORE, false],
    ["dismissed before the last rotation", { ...none, rotationCompletedAt: ROTATED_AT }, BEFORE, true],
    ["dismissed at the very instant of the last rotation (not after it)", { ...none, rotationCompletedAt: ROTATED_AT }, ROTATED_AT, true],
  ])("%s", async (_label, bundle, dismissedAt, shown) => {
    const s = await screen.open({ scene: { bundle, dismissedAt } });
    expect(s.has("No recovery bundle saved")).toBe(shown);
  });
});

describe("no button on the screen does nothing (#1052)", () => {
  it.each(LAYOUTS)("%s: every button of every section changes something or sends something", async (layout) => {
    const phone = layout === "phone";
    const inert = [];
    for (const title of ["People", "Systems", "Mail", "Documents", "This Orbit"]) {
      const s = await screen.open({ phone, scene: SCENES.trouble });
      await s.section(title);
      const names = s.all("button").filter((el) => !el.closest("nav") && !(/** @type {HTMLButtonElement} */ (el).disabled)).map((el) => (el.getAttribute("aria-label") ?? s.text(el)));
      expect(names.length, title).toBeGreaterThan(0);
      for (const name of new Set(names)) {
        const [button] = s.all("button").filter((el) => (el.getAttribute("aria-label") ?? s.text(el)) === name);
        if (!button) continue;
        const before = s.root().innerHTML, sent = s.orbit.sent.length, read = s.orbit.reads.length;
        button.click();
        await s.turn();
        if (s.root().innerHTML === before && s.orbit.sent.length === sent && s.orbit.reads.length === read) inert.push(`${title}: ${name}`);
        await s.section(title);
      }
      s.close();
    }
    expect(inert).toEqual([]);
  }, 120_000);
});
