// @vitest-environment happy-dom
/*
 * Mail on the administration screen (#2131, owner decisions 46, 50 and 52):
 * the mailbox and then sending, each saying how it stands, its test's result
 * beside it, its settings checked before they are saved, and the rarer jobs
 * folded away. Every action is sent once however often it is pressed.
 */
import { describe, expect, it, vi } from "vitest";
import { MAILBOX, NO_SENDING, PASSWORD, SCENES, SENDING } from "../support/administration-answers.mjs";
import { administrationScreen, LAYOUTS } from "../support/administration-screen.mjs";

vi.mock("$lib/backdrops/station.js", () => ({ mountStation: () => () => {} }));
const screen = administrationScreen("mail");
const MAILBOX_POST = "POST /api/admin/mailbox", SENDING_POST = "POST /api/admin/sending";
const FAKE = "a-made-up-mailbox-password";

describe.each(LAYOUTS)("%s", (layout) => {
  const phone = layout === "phone";
  const open = async (/** @type {any} */ scene = {}, /** @type {any} */ before = undefined) => {
    const s = await screen.open({ phone, scene, before });
    await s.section("Mail");
    return s;
  };
  const more = async (/** @type {any} */ scene = {}) => {
    const s = await open(scene);
    await s.press("More for the mailbox");
    return s;
  };

  it("the mailbox comes first, then sending", async () => {
    const s = await open();
    expect(s.all("h3").map((h) => s.text(h))).toEqual(["Mailbox", "Sending"]);
    expect(s.has("Collecting from orbit@harlow.example. Last checked 2 minutes ago.")).toBe(true);
    expect(s.has("Sending as orbit@harlow.example. Last sent 41 minutes ago.")).toBe(true);
  });

  it("nothing set up: says so for each, with one way to begin", async () => {
    const s = await open(SCENES.mailnew);
    expect(s.has("Not set up. Orbit can’t take in forwarded mail yet.")).toBe(true);
    expect(s.has("Not set up. Orbit can’t send invites, reminders or address checks yet.")).toBe(true);
    s.button("set up the mailbox");
    s.button("set up sending");
    for (const words of ["test this mailbox", "test outgoing mail", "More for the mailbox", "Connection details"]) expect(s.buttons(words), words).toEqual([]);
  });

  it("sending that has stopped says since when and why", async () => {
    const s = await open(SCENES.trouble);
    expect(s.has("Stopped at 09:40. The mail server refused the password.")).toBe(true);
    expect(s.has("Last sent 41 minutes ago")).toBe(false);
  });

  it("settings copied from the environment file say the file's lines can go", async () => {
    const s = await open(SCENES.copied);
    expect(s.has("These settings were copied from .env-orbit on 7 November. The SMTP lines in that file can go now.")).toBe(true);
    const how = s.button("How ↗");
    expect(how.getAttribute("href")).toBeTruthy();
  });

  it.each([["lines_unusable", "they are incomplete or unusable"], ["key_unavailable", "the encryption key couldn’t be read"]])(
    "settings that couldn't be copied say why (%s), and where to go", async (reason, why) => {
      const s = await open({ ...SCENES.sending, importSkipped: { reason } });
      expect(s.has(`The SMTP lines in .env-orbit couldn’t be copied: ${why}. Set sending up here.`)).toBe(true);
      expect(s.button("How ↗").getAttribute("href")).toMatch(/administrator-operations\.md#outgoing-mail$/);
      s.button("set up sending");
    });

  it("a paused mailbox says so, and is resumed from the main row, once", async () => {
    const s = await open({ mailbox: MAILBOX({ enabled: false }) });
    expect(s.has("Paused. Mail is waiting in the mailbox.")).toBe(true);
    expect(s.has("Collecting from")).toBe(false);
    expect(s.button("More for the mailbox").getAttribute("aria-expanded")).toBe("false");
    s.button("resume");
    await s.press("More for the mailbox");
    expect(s.buttons("Pause collecting")).toEqual([]);
    expect(await s.submitTwice("resume", MAILBOX_POST)).toEqual({ once: 1, after: 1 });
    expect(s.orbit.sent[0].body).toEqual({ action: "enable", expectedVersion: 3 });
    expect(s.has("Collecting from orbit@harlow.example.")).toBe(true);
    expect(s.buttons("resume")).toEqual([]);
  });

  it("settings made here carry no such notice", async () => {
    const s = await open();
    expect(s.has(".env-orbit")).toBe(false);
  });

  describe("the tests", () => {
    it.each([
      ["test this mailbox", "POST /api/admin/operations/imap-test", "mailbox", "Mailbox"],
      ["test outgoing mail", "POST /api/admin/operations/smtp-test", "relay", "Sending"],
    ])("“%s” runs once and gives its result beside it", async (words, key, probe) => {
      const s = await open();
      s.orbit.state.probes[probe] = { result: "available", at: "2026-12-21T10:42:00.000Z" };
      expect(await s.submitTwice(words, key)).toEqual({ once: 1, after: 1 });
      expect(s.has("The test passed just now.")).toBe(true);
      const [result] = s.all("[role=status]").filter((el) => s.has("The test passed just now.", el));
      expect(result, "the result is announced").toBeTruthy();
      const inMailbox = Boolean(result.compareDocumentPosition(s.all("h3").find((h) => s.text(h) === "Sending")) & Node.DOCUMENT_POSITION_FOLLOWING);
      expect(inMailbox).toBe(probe === "mailbox");
    });

    it("a failed test says what the server answered", async () => {
      const s = await open();
      s.orbit.state.probes.relay = { result: "smtp_rejected", at: "2026-12-21T10:42:00.000Z" };
      await s.press("test outgoing mail");
      expect(s.has("The test failed just now. The mail server refused the sign-in.")).toBe(true);
    });
  });

  describe("setting up the mailbox", () => {
    it("says what it is, asks for three things, and has the rest filled in and folded", async () => {
      const s = await open(SCENES.mailnew);
      await s.press("set up the mailbox");
      expect(s.has("The mailbox Orbit collects forwarded mail from. Each system gets its own address in it, made with a plus sign, so the provider has to deliver plus addresses.")).toBe(true);
      expect(s.has("Orbit signs in to check before anything is saved. The password is stored encrypted and never shown again.")).toBe(true);
      const provider = s.all("[role=group]").find((el) => el.getAttribute("aria-label") === "Mail provider");
      expect(s.all("button", provider).map((el) => s.text(el))).toEqual(["Mailcow", "Gmail", "Something else"]);
      for (const label of ["Its address", "Its password", "Mail server"]) expect(s.field(label).value, label).toBe("");
      expect(s.fields("Port")).toEqual([]);
      const fold = s.button("More settings, already filled in");
      expect(fold.getAttribute("aria-expanded")).toBe("false");
      await s.press("More settings, already filled in");
      expect(["Port", "Folder", "Check every, in seconds", "Header naming the first recipient"].map((label) => s.field(label).value))
        .toEqual(["993", "INBOX", "300", "X-Original-To"]);
      expect(s.field("Name on its certificate").value).toBe("");
      expect(s.field("Name on its certificate").getAttribute("placeholder")).toBe("same as the server");
    });

    it("choosing a provider is a pressed button, and Gmail fills in its server", async () => {
      const s = await open(SCENES.mailnew);
      await s.press("set up the mailbox");
      const pressed = () => ["Mailcow", "Gmail", "Something else"].filter((one) => s.button(one).getAttribute("aria-pressed") === "true");
      expect(pressed()).toHaveLength(1);
      await s.press("Gmail");
      expect(pressed()).toEqual(["Gmail"]);
      expect(s.field("Mail server").value).toBe("imap.gmail.com");
    });

    it("is checked and saved once, with the folded settings sent as they stood", async () => {
      const s = await open(SCENES.mailnew);
      await s.press("set up the mailbox");
      await s.press("Mailcow");
      await s.fill("Its address", "orbit@harlow.example");
      await s.fill("Its password", FAKE);
      await s.fill("Mail server", "mail.harlow.example");
      expect(await s.submitTwice("check and save", MAILBOX_POST)).toEqual({ once: 1, after: 1 });
      expect(s.orbit.sent[0].body).toMatchObject({
        action: "set", host: "mail.harlow.example", port: 993, accountUser: "orbit@harlow.example", mailbox: "INBOX",
        providerProfile: "mailcow", pollSeconds: 300, trustedRecipientHeader: "X-Original-To", password: FAKE,
      });
      expect(["", "mail.harlow.example"]).toContain(s.orbit.sent[0].body.tlsServerName ?? "");
      expect(s.has("Collecting from orbit@harlow.example.")).toBe(true);
      expect(s.root().innerHTML).not.toContain(FAKE);
    });

    it("cancel keeps nothing", async () => {
      const s = await open(SCENES.mailnew);
      await s.press("set up the mailbox");
      await s.fill("Its password", FAKE);
      await s.press("cancel");
      await s.press("set up the mailbox");
      expect(s.field("Its password").value).toBe("");
      expect(s.orbit.sent).toEqual([]);
    });

    it("changing it later starts from what is saved, never the password", async () => {
      const s = await open();
      await s.press("change mailbox…");
      expect([s.field("Its address").value, s.field("Mail server").value, s.field("Its password").value]).toEqual(["orbit@harlow.example", "mail.harlow.example", ""]);
      expect(s.button("Mailcow").getAttribute("aria-pressed")).toBe("true");
    });

    it("a refused sign-in saves nothing and keeps the form", async () => {
      const s = await open(SCENES.mailnew, (orbit) => orbit.refuse(MAILBOX_POST, { status: 422, code: "imap_rejected", message: "The mail server refused the sign-in" }));
      await s.press("set up the mailbox");
      await s.fill("Its address", "orbit@harlow.example");
      await s.fill("Its password", FAKE);
      await s.fill("Mail server", "mail.harlow.example");
      await s.press("check and save");
      expect(s.field("Its address").value).toBe("orbit@harlow.example");
      expect(s.told()).toMatch(/refused/);
    });
  });

  describe("setting up sending", () => {
    const via = (/** @type {any} */ s) => s.all("[role=group]").find((/** @type {Element} */ el) => el.getAttribute("aria-label") === "Send through");

    it("starts on the mailbox's account, and asks for no server or password", async () => {
      const s = await open(SCENES.sending);
      await s.press("set up sending");
      expect(s.all("button", via(s)).map((el) => [s.text(el), el.getAttribute("aria-pressed")])).toEqual([["The mailbox’s account", "true"], ["Another account", "false"]]);
      expect(s.has("Signs in to mail.harlow.example as orbit@harlow.example, with the mailbox’s password.")).toBe(true);
      expect(s.has("Orbit signs in to check before anything is saved.")).toBe(true);
      for (const label of ["Mail server", "Port", "User name", "Password"]) expect(s.fields(label), label).toEqual([]);
      expect(s.field("Sender name").value).toBe("Orbit");
      expect(await s.submitTwice("check and save", SENDING_POST)).toEqual({ once: 1, after: 1 });
      expect(s.orbit.sent[0].body).toMatchObject({ action: "set", via: "mailbox", senderName: "Orbit", senderAddress: "orbit@harlow.example" });
      expect(s.orbit.sent[0].body).not.toHaveProperty("password");
    });

    it("another account asks for all of it, and TLS changes the port", async () => {
      const s = await open(SCENES.sending);
      await s.press("set up sending");
      await s.press("Another account");
      expect(s.has("Orbit signs in to check before anything is saved. The password is stored encrypted and never shown again.")).toBe(true);
      expect(s.field("Port").value).toBe("587");
      expect(s.button("STARTTLS").getAttribute("aria-pressed")).toBe("true");
      await s.press("TLS");
      expect(s.field("Port").value).toBe("465");
      await s.fill("Mail server", "smtp.harlow.example");
      await s.fill("User name", "sender@harlow.example");
      await s.fill("Password", FAKE);
      await s.fill("Sender address", "sender@harlow.example");
      expect(await s.submitTwice("check and save", SENDING_POST)).toEqual({ once: 1, after: 1 });
      expect(s.orbit.sent[0].body).toMatchObject({
        action: "set", via: "account", host: "smtp.harlow.example", port: 465, security: "implicit_tls", user: "sender@harlow.example", password: FAKE,
        senderName: "Orbit", senderAddress: "sender@harlow.example",
      });
    });

    it("with no mailbox, its account can't be chosen", async () => {
      const s = await open(SCENES.mailnew);
      await s.press("set up sending");
      expect(s.button("The mailbox’s account").disabled || s.button("The mailbox’s account").getAttribute("aria-disabled") === "true").toBe(true);
      expect(s.button("Another account").getAttribute("aria-pressed")).toBe("true");
    });

    it("a refused sign-in saves nothing and keeps the form", async () => {
      const s = await open(SCENES.sending, (orbit) => orbit.refuse(SENDING_POST, { status: 422, code: "smtp_rejected", message: "The mail server refused the sign-in" }));
      await s.press("set up sending");
      await s.press("check and save");
      expect(s.told()).toMatch(/refused/);
      expect(s.field("Sender name").value).toBe("Orbit");
    });
  });

  describe("more for the mailbox", () => {
    it("is folded until asked for, and explains each job", async () => {
      const s = await open();
      expect(s.button("More for the mailbox").getAttribute("aria-expanded")).toBe("false");
      expect(s.buttons("Fetch now")).toEqual([]);
      await s.press("More for the mailbox");
      expect(s.button("More for the mailbox").getAttribute("aria-expanded")).toBe("true");
      for (const [title, why] of [
        ["Fetch now", "Look for new mail without waiting for the next check"], ["Pause collecting", "Mail waits in the mailbox until you resume"],
        ["Change the mailbox password", "When the mail provider’s password has changed"], ["Run the setup check", "Tests that forwarded mail finds the right system"],
        ["Change every system’s address", "If one has leaked, or gets junk mail"], ["Remove the mailbox password", "Stops collecting until you set it up again"],
      ]) expect(s.has(`${title}${why}`, s.button(title)), title).toBe(true);
    });

    it.each([["Fetch now", { action: "fetch_now" }], ["Pause collecting", { action: "disable", expectedVersion: 3 }], ["Run the setup check", { action: "probe" }]])(
      "“%s” is sent once", async (title, body) => {
        const s = await more();
        expect(await s.submitTwice(title, MAILBOX_POST)).toEqual({ once: 1, after: 1 });
        expect(s.orbit.sent[0].body).toMatchObject(body);
      });

    const LOOK = "Look for new mail without waiting for the next check";
    /** Whether `words` stand after the job `title` and before the job `next`. */
    const under = (/** @type {any} */ s, /** @type {string} */ words, /** @type {string} */ title, /** @type {string} */ next) => {
      const all = s.text().toLowerCase(), at = all.indexOf(words.toLowerCase());
      expect(at, `“${words}” in ${s.text()}`).toBeGreaterThan(all.indexOf(title.toLowerCase()));
      expect(at).toBeLessThan(all.indexOf(next.toLowerCase()));
    };

    it("“Fetch now” says it is fetching while it is, then its result under it", async () => {
      const s = await more();
      const release = s.orbit.hold(MAILBOX_POST);
      await s.press("Fetch now");
      expect(s.has("Fetching…")).toBe(true);
      release();
      await s.turn();
      expect(s.has("Fetching…")).toBe(false);
      under(s, "anything new is in the mail inbox", "Fetch now", "Change the mailbox password");
    });

    it.each([["a check is out already", { checkRunning: true }, "a check is already running"], ["it is paused", { enabled: false }, "paused"]])(
      "when %s, “Fetch now” gives the reason in place of its explanation", async (_name, over, why) => {
        const s = await more({ mailbox: MAILBOX(over) });
        expect(s.has(LOOK)).toBe(false);
        expect(s.text(s.button("Fetch now")).toLowerCase()).toContain(why);
        await s.press("Fetch now");
        expect(s.orbit.sent).toEqual([]);
      });

    it.each([
      ["sending", { smtp: "provider_unavailable" }, ["Outgoing mail failed"], ["Incoming mail failed"]],
      ["collecting", { imap: "provider_unavailable" }, ["Incoming mail failed"], ["Outgoing mail failed"]],
      ["both", { smtp: "provider_unavailable", imap: "provider_unavailable" }, ["Outgoing mail failed", "Incoming mail failed"], []],
    ])("the setup check names what failed, beside it: %s", async (_name, health, failed, not) => {
      const s = await more({ probe: "provider_unavailable" });
      Object.assign(s.orbit.state.mailbox.health, { status: "provider_unavailable", ...health });
      await s.press("Run the setup check");
      for (const words of [...failed, "The server log says why."]) under(s, words, "Run the setup check", "Change every system’s address");
      for (const words of not) expect(s.has(words), words).toBe(false);
    });

    it("a new password is checked before it is kept, and sent once", async () => {
      const s = await more();
      await s.press("Change the mailbox password");
      expect(s.has("Orbit signs in with it once before saving.")).toBe(true);
      await s.fill("New mailbox password", FAKE);
      for (const field of s.fields("Your password")) { field.value = PASSWORD; field.dispatchEvent(new Event("input", { bubbles: true })); }
      await s.turn();
      expect(await s.submitTwice("check and save", MAILBOX_POST)).toEqual({ once: 1, after: 1 });
      expect(s.orbit.sent[0].body).toMatchObject({ action: "rotate", expectedVersion: 3, password: FAKE });
      expect(s.root().innerHTML).not.toContain(FAKE);
    });

    it("changing every address asks, offers 14 days, and is sent once", async () => {
      const s = await more();
      await s.press("Change every system’s address");
      const ask = s.confirm("Give every system a new address?");
      expect(s.has("Everyone has to update where they forward from. The old addresses keep working for the days you choose. Use 0 if one has leaked.", ask)).toBe(true);
      const days = s.field("Keep the old ones working for, in days", ask);
      expect([days.value, days.getAttribute("min"), days.getAttribute("max")]).toEqual(["14", "0", "90"]);
      expect(s.orbit.sent).toEqual([]);
      expect(await s.submitTwice("change every address", MAILBOX_POST)).toEqual({ once: 1, after: 1 });
      expect(s.orbit.sent[0].body).toEqual({ action: "rotate_alias_key", expectedVersion: 3, graceDays: 14 });
    });

    it.each([["0", 0], ["90", 90]])("the old ones can keep working for %s days", async (typed, graceDays) => {
      const s = await more();
      await s.press("Change every system’s address");
      await s.fill("Keep the old ones working for, in days", typed);
      await s.press("change every address");
      expect(s.orbit.sent[0].body.graceDays).toBe(graceDays);
    });

    it.each(["-1", "91", "", "1.5"])("“%s” days is not sent", async (typed) => {
      const s = await more();
      await s.press("Change every system’s address");
      await s.fill("Keep the old ones working for, in days", typed);
      await s.press("change every address");
      expect(s.orbit.sent).toEqual([]);
    });

    it("removing the password asks first, and is sent once", async () => {
      const s = await more();
      await s.press("Remove the mailbox password");
      const ask = s.confirm("Remove the mailbox password?");
      expect(s.has("Orbit stops collecting mail until you set it up again.", ask)).toBe(true);
      await s.press("keep as it is", ask);
      expect(s.orbit.sent).toEqual([]);
      await s.press("Remove the mailbox password");
      expect(await s.submitTwice("remove it", MAILBOX_POST)).toEqual({ once: 1, after: 1 });
      expect(s.orbit.sent[0].body).toEqual({ action: "remove", expectedVersion: 3 });
    });
  });

  describe("connection details", () => {
    const details = async (/** @type {any} */ scene = {}, /** @type {any} */ before = undefined) => {
      const s = await open(scene, before);
      const folds = s.buttons("Connection details");
      expect(folds.map((el) => el.getAttribute("aria-expanded"))).toEqual(["false", "false"]);
      for (const fold of folds) { fold.click(); await s.turn(); }
      return s;
    };

    it("are folded, one for each half, and give the mailbox's settings", async () => {
      const s = await details();
      for (const [label, value] of [
        ["Collection domain", "harlow.example"], ["Server", "mail.harlow.example, port 993"], ["Certificate name", "mail.harlow.example"], ["Provider", "mailcow"],
        ["Checks every", "5 minutes"], ["Password set by", "Ned, 3 November"], ["Last test", "passed, 3 November"], ["Largest message", "The default"],
      ]) expect(s.has(`${label}${value}`), `${label} ${value}`).toBe(true);
    });

    it("say what an address looks like, as the server gives it", async () => {
      const s = await open({ mailbox: MAILBOX({ aliasPattern: "intake+<code>@harlow.example" }) });
      const [mailbox] = s.buttons("Connection details");
      expect(s.has("Addresses look like")).toBe(false);
      mailbox.click();
      await s.turn();
      expect(s.has("Addresses look likeintake+<code>@harlow.example")).toBe(true);
    });

    it("and sending's", async () => {
      const s = await details({ sending: SENDING() });
      for (const [label, value] of [
        ["Sends as", "Orbit, orbit@harlow.example"], ["Through", "the mailbox account"], ["Server", "mail.harlow.example, port 587"], ["Password", "the mailbox’s"],
      ]) expect(s.has(`${label}${value}`), `${label} ${value}`).toBe(true);
    });

    const change = async (/** @type {any} */ s) => {
      const row = s.all("button").filter((/** @type {HTMLElement} */ el) => /largest message/i.test(el.getAttribute("aria-label") ?? s.text(el.parentElement ?? el)) && /change/.test(el.getAttribute("aria-label") ?? s.text(el)));
      expect(row).toHaveLength(1);
      row[0].click();
      await s.turn();
    };

    it("the largest message's form keeps its range and what happens to what is already kept", async () => {
      const s = await details();
      await change(s);
      expect(s.has("From 1 MB to 50 MB")).toBe(true);
      expect(s.has("Documents already kept are unaffected")).toBe(true);
      expect(s.buttons("use the default")).toEqual([]);
    });

    it("a largest message somebody set says so, and goes back to the default once", async () => {
      const s = await details({}, (/** @type {any} */ orbit) => Object.assign(orbit.limits.mail, { maxBytes: 40 * 1_048_576, overrideBytes: 40 * 1_048_576 }));
      expect(s.has("Largest messageSet by an admin. The default is 25 MB.")).toBe(true);
      await change(s);
      expect(await s.submitTwice("use the default (25 MB)", "POST /api/admin/mail-limit")).toEqual({ once: 1, after: 1 });
      expect(s.orbit.sent[0].body).toEqual({ action: "default", expectedVersion: 6 });
      expect(s.has("Largest messageThe default")).toBe(true);
    });

    it("the largest message is changed there, once", async () => {
      const s = await details();
      expect(s.has("25 MB")).toBe(true);
      await change(s);
      const field = s.all("form input").find((el) => /** @type {HTMLInputElement} */ (el).value === "25");
      expect(field).toBeTruthy();
      /** @type {HTMLInputElement} */ (field).value = "40";
      field?.dispatchEvent(new Event("input", { bubbles: true }));
      await s.turn();
      expect(await s.submitTwice("save", "POST /api/admin/mail-limit")).toEqual({ once: 1, after: 1 });
      expect(s.orbit.sent[0].body).toEqual({ action: "set", expectedVersion: 6, megabytes: 40 });
      expect(s.has("40 MB")).toBe(true);
    });
  });

  it("a mailbox whose sending is not set up still collects", async () => {
    const s = await open({ mailbox: MAILBOX(), sending: NO_SENDING() });
    expect(s.has("Collecting from orbit@harlow.example.")).toBe(true);
    s.button("set up sending");
  });
});
