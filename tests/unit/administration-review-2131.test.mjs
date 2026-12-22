// @vitest-environment happy-dom
/*
 * What the review of the administration screen settled (#2131), from the
 * section "Settled after the review" in
 * design/v19/administration/round-2/build-notes.md: whose act it was, when a
 * failed mail test still counts, what is read again, and what the redesign
 * keeps from the screen it replaced.
 */
import { describe, expect, it, vi } from "vitest";
import { JOINING, MAILBOX, NO_MAILBOX, NO_SENDING, NOW, PASSWORD, SCENES, SENDING } from "../support/administration-answers.mjs";
import { administrationScreen, LAYOUTS } from "../support/administration-screen.mjs";

vi.mock("$lib/backdrops/station.js", () => ({ mountStation: () => () => {} }));
const screen = administrationScreen("review");
const MAILBOX_POST = "POST /api/admin/mailbox", SENDING_POST = "POST /api/admin/sending", DETAILS = "Connection details";
const FAKE = "a-made-up-mailbox-password";

/** Moves from one person's card to another's. @param {any} s @param {string} who */
async function moveTo(s, who) {
  if (s.phone) await s.press("‹ People");
  s.row(who).click();
  await s.turn();
  return s.card(who);
}
/** Opens the fold of that name in one half of Mail; answers what it holds. @param {any} s @param {"Mailbox" | "Sending"} half */
async function details(s, half) {
  const sending = s.all("h3").find((/** @type {Element} */ h) => s.text(h) === "Sending");
  const after = (/** @type {Element} */ el) => Boolean(sending.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
  const [fold, ...more] = s.buttons(DETAILS).filter((/** @type {Element} */ el) => after(el) === (half === "Sending"));
  if (!fold || more.length) throw new Error(`${half} has ${fold ? "several" : "no"} “${DETAILS}” in: ${s.text()}`);
  if (fold.getAttribute("aria-expanded") !== "true") { fold.click(); await s.turn(); }
  return /** @type {HTMLElement} */ (document.getElementById(fold.getAttribute("aria-controls")));
}
/** The innermost elements that say this. @param {any} s @param {Element} scope @param {RegExp} words */
const saying = (s, scope, words) => s.all("*", scope).filter((/** @type {Element} */ el) => words.test(s.text(el)) && ![...el.children].some((child) => words.test(s.text(child))));
/** The label and value those words stand in. @param {any} s @param {Element} scope @param {RegExp} words */
function rowSaying(s, scope, words) {
  const [found] = saying(s, scope, words);
  expect(found, `${words} in ${s.text(scope)}`).toBeTruthy();
  return s.text(found.parentElement === scope ? found : found.parentElement);
}

/** What a details row of that name says, without its name. @param {any} s @param {Element} scope @param {string} name */
const valueOf = (s, scope, name) => rowSaying(s, scope, new RegExp(`^${name}$`)).slice(name.length).trim();

/** Two people's acts of one kind: what is pressed, what is typed, how it is sent and what a landing says. */
const ACTS = [
  { act: "Give admin access", submit: "give admin access", key: () => "PUT /api/admin/users", typed: { "Your password": PASSWORD }, said: "is now an administrator" },
  { act: "Change address", submit: "change address", key: (/** @type {string} */ id) => `PUT /api/admin/users/${id}/email`, typed: { "New address": "someone.new@harlow.example", "Your password": PASSWORD }, said: "someone.new@harlow.example" },
  { act: "Send a new setup link", submit: "send the link", key: (/** @type {string} */ id) => `POST /api/admin/users/${id}/setup-link`, typed: { "Link works for, in days": "3", "Your password": PASSWORD }, said: "setup link sent" },
];
const HALF = "half-typed";
const REFUSED = "Orbit could not make that change just now";

describe.each(LAYOUTS)("an act belongs to one person, on the %s", (layout) => {
  const phone = layout === "phone";

  /** Rob's act sent and still out, and Emma's same form open with something in it. @param {typeof ACTS[number]} one @param {boolean} refused */
  async function both(one, refused) {
    const s = await screen.open({ phone });
    const [robs, emmas] = [one.key("u-rob"), one.key("u-emma")];
    if (refused) s.orbit.refuse(robs, { status: 409, code: "conflict", message: REFUSED });
    const answer = s.orbit.hold(robs, robs === emmas ? (body) => body.userId === "u-rob" : undefined);
    await s.press(one.act, await s.person("Rob Harlow"));
    for (const [label, value] of Object.entries(one.typed)) await s.fill(label, value);
    await s.press(one.submit);
    const sentFor = (/** @type {string} */ id) => s.orbit.sent.filter((/** @type {any} */ sent) => sent.path.includes(id) || sent.body?.userId === id);
    expect(sentFor("u-rob"), "his is out").toHaveLength(1);
    await s.press(one.act, await moveTo(s, "Emma Harlow"));
    return { s, answer, sentFor };
  }
  /** Nothing of Rob's on Emma's card. @param {any} s @param {typeof ACTS[number]} one */
  const silent = (s, one) => {
    const words = s.text(s.card("Emma Harlow")).toLowerCase();
    expect(words).not.toContain("rob");
    expect(words).not.toContain(one.said);
    expect(words).not.toContain(REFUSED.toLowerCase());
  };

  it.each(ACTS)("$act: hers isn't busy because his is out", async (one) => {
    const { s, answer } = await both(one, false);
    expect(s.button(one.submit, s.card("Emma Harlow")).getAttribute("aria-busy")).not.toBe("true");
    answer();
    await s.turn();
  });

  it.each(ACTS)("$act: his landing closes nothing, clears nothing and says nothing on her card", async (one) => {
    const { s, answer } = await both(one, false);
    await s.fill("Your password", HALF);
    const read = s.orbit.reads.length;
    answer();
    await s.turn();
    expect(s.fields("Your password").map((el) => el.value), "her form, with what was typed").toEqual([HALF]);
    s.button(one.submit, s.card("Emma Harlow"));
    silent(s, one);
    if (phone) expect(s.wakes.join(" ").toLowerCase(), "the line at the foot still says it").toMatch(/rob|setup link sent|someone\.new/);
    expect(s.orbit.reads.slice(read).map(({ path }) => path), "the screen is read again").toContain("/api/admin/users");
  });

  it.each(ACTS)("$act: his refusal does none of that either", async (one) => {
    const { s, answer } = await both(one, true);
    await s.fill("Your password", HALF);
    answer();
    await s.turn();
    expect(s.fields("Your password").map((el) => el.value), "her form, with what was typed").toEqual([HALF]);
    s.button(one.submit, s.card("Emma Harlow"));
    silent(s, one);
    if (phone) expect(s.wakes.join(" ").toLowerCase(), "the line at the foot still says it").toContain(REFUSED.toLowerCase());
  });

  it.each(ACTS)("$act: hers is sent while his is still out, and its result stays when his lands", async (one) => {
    const { s, answer, sentFor } = await both(one, false);
    for (const [label, value] of Object.entries(one.typed)) await s.fill(label, value);
    await s.press(one.submit);
    expect(sentFor("u-emma"), "hers went").toHaveLength(1);
    const card = () => s.text(s.card("Emma Harlow")).toLowerCase();
    expect(card()).toContain(one.said);
    expect(s.fields("Your password")).toEqual([]);
    answer();
    await s.turn();
    expect(card()).toContain(one.said);
    expect(card()).not.toContain("rob");
    expect(sentFor("u-rob")).toHaveLength(1);
    expect(sentFor("u-emma")).toHaveLength(1);
  });

  it("disabling one person, then moving on, leaves the question open about the next", async () => {
    const s = await screen.open({ phone });
    const answer = s.orbit.hold("PATCH /api/admin/users", (body) => body.userId === "u-rob");
    await s.press("Disable", await s.person("Rob Harlow"));
    await s.press("disable Rob");
    await s.press("Disable", await moveTo(s, "Emma Harlow"));
    answer();
    await s.turn();
    const ask = s.confirm("Disable Emma Harlow?");
    expect(s.text(s.card("Emma Harlow"))).not.toContain("Rob");
    await s.press("disable Emma", ask);
    expect(s.orbit.wrote("PATCH /api/admin/users")).toEqual([{ userId: "u-rob", disabled: true }, { userId: "u-emma", disabled: true }]);
  });

  it("disabled, with a re-read that fails, still offers the undo", async () => {
    const s = await screen.open({ phone });
    await s.press("Disable", await s.person("Emma Harlow"));
    s.orbit.fails("workspace");
    await s.press("disable Emma");
    const card = s.card("Emma Harlow");
    expect(s.has("Emma Harlow is disabled", card)).toBe(true);
    expect(s.text(card)).toMatch(/could not refresh this screen/i);
    if (phone) expect(s.wakes, "no second line takes the undo's place").toHaveLength(1);
    s.orbit.recovers();
    s.orbit.sent.length = 0;
    expect(await s.submitTwice("undo", "PATCH /api/admin/users")).toEqual({ once: 1, after: 1 });
    expect(s.orbit.sent[0].body).toEqual({ userId: "u-emma", disabled: false });
  });
});

const FAILED = "2026-12-21T09:40:00.000Z", OLDER = "2026-12-21T09:20:00.000Z", NEWER = "2026-12-21T09:55:00.000Z", LONG_AGO = "2026-11-03T09:00:00.000Z";
const GOOD = MAILBOX().health;
const DOWN = { ...GOOD, status: "provider_unavailable", imap: "provider_unavailable" };
/** Outgoing mail whose last test failed at 09:40, and when its settings were saved and mail last went. */
const relayFailed = ({ at = FAILED, set = LONG_AGO, sent = /** @type {string | null} */ (OLDER), result = "smtp_rejected" } = {}) => ({
  sending: SENDING({ setAt: set, lastSent: sent && { what: "a reminder", at: sent } }), probes: { mailbox: null, relay: { result, at } },
});
/** The same of the mailbox: when its password was set, and its last check. */
const mailboxFailed = ({ at = FAILED, set = LONG_AGO, health = /** @type {any} */ ({ ...GOOD, checkedAt: OLDER }), result = "provider_unavailable" } = {}) => ({
  mailbox: MAILBOX({ credentialSetAt: set, health }), probes: { relay: null, mailbox: { result, at } },
});
const KINDS = {
  sending: { row: "Orbit can’t send mail", stopped: "Not sending", working: "Sending as orbit@harlow.example.", half: /** @type {const} */ ("Sending") },
  collecting: { row: "Orbit can’t collect forwarded mail", stopped: "Not collecting", working: "Collecting from orbit@harlow.example.", half: /** @type {const} */ ("Mailbox") },
};

describe.each(LAYOUTS)("a failed mail test, on the %s", (layout) => {
  const phone = layout === "phone";
  /* The desk shows "Needs you" beside every section, the phone on its front page: looked at before Mail is opened. */
  const open = (/** @type {any} */ scene) => screen.open({ phone, scene });

  it.each(/** @type {[string, keyof typeof KINDS, any][]} */ ([
    ["the sending settings were saved after it", "sending", relayFailed({ set: NEWER })],
    ["mail was sent after it", "sending", relayFailed({ sent: NEWER })],
    ["the mailbox password was saved after it", "collecting", mailboxFailed({ set: NEWER })],
    ["a good check came after it", "collecting", mailboxFailed({ health: { ...GOOD, checkedAt: NEWER } })],
  ]))("no longer counts once %s, though “Last test” still tells it", async (_name, kind, scene) => {
    const s = await open(scene);
    const { row, stopped, working, half } = KINDS[kind];
    expect(s.needs(), s.text()).toBeNull();
    expect(s.has(row)).toBe(false);
    if (phone) expect(s.has(stopped, s.navButton("Mail"))).toBe(false);
    await s.section("Mail");
    expect(s.has(working), s.text()).toBe(true);
    expect(s.has("Stopped")).toBe(false);
    expect(rowSaying(s, await details(s, half), /^Last test$/)).toMatch(/failed/);
  });

  it.each(/** @type {[string, keyof typeof KINDS, any][]} */ ([
    ["everything about sending is older", "sending", relayFailed()],
    ["nothing was ever sent", "sending", relayFailed({ sent: null })],
    ["everything about the mailbox is older", "collecting", mailboxFailed()],
    ["the newer check wasn't good", "collecting", mailboxFailed({ health: { ...DOWN, checkedAt: NEWER } })],
    ["the mailbox was never checked", "collecting", mailboxFailed({ health: { ...GOOD, status: "verification_pending", checkedAt: null } })],
  ]))("still counts while %s", async (_name, kind, scene) => {
    const s = await open(scene);
    const { row, stopped, working } = KINDS[kind];
    expect(s.has("Since 09:40.", s.problem(row))).toBe(true);
    if (phone) expect(s.has(`${stopped} since 09:40`, s.navButton("Mail"))).toBe(true);
    await s.section("Mail");
    expect(s.has("Stopped at 09:40.")).toBe(true);
    expect(s.has(working)).toBe(false);
  });

  it("one made while the mailbox was paused never counts", async () => {
    const s = await open(mailboxFailed({ result: "disabled" }));
    expect(s.needs(), s.text()).toBeNull();
    await s.section("Mail");
    expect(s.has(KINDS.collecting.working), s.text()).toBe(true);
    expect(s.has("Stopped")).toBe(false);
  });

  it.each(/** @type {[string, string, keyof typeof KINDS, any][]} */ ([
    ["two days ago", "19 December", "sending", relayFailed({ at: "2026-12-19T18:05:00.000Z", sent: LONG_AGO })],
    ["last night, less than a day ago", "20 December", "sending", relayFailed({ at: "2026-12-20T18:05:00.000Z", sent: LONG_AGO })],
    ["two days ago", "19 December", "collecting", mailboxFailed({ at: "2026-12-19T18:05:00.000Z", health: { ...GOOD, checkedAt: LONG_AGO } })],
    ["last night, less than a day ago", "20 December", "collecting", mailboxFailed({ at: "2026-12-20T18:05:00.000Z", health: { ...GOOD, checkedAt: LONG_AGO } })],
  ]))("%s says the day too: %s, %s", async (_name, day, kind, scene) => {
    const s = await open(scene);
    const { row, stopped } = KINDS[kind];
    expect(s.has(`Since ${day}, 18:05.`, s.problem(row)), s.text()).toBe(true);
    if (phone) expect(saying(s, s.navButton("Mail"), new RegExp(`^${stopped} since ${day}, 18:05$`)), s.text(s.navButton("Mail"))).toHaveLength(1);
    await s.section("Mail");
    expect(s.has(`Stopped on ${day} at 18:05.`), s.text()).toBe(true);
  });
});

/** The server keeps each mail test's last answer: a test made here is the answer of the next read, as it is on the real one. @param {any} orbit @param {Record<string, string>} results by "mailbox" or "relay" */
const serverTests = (orbit, results) => {
  const real = orbit.answer;
  orbit.answer = async (/** @type {string} */ method, /** @type {string} */ path, /** @type {any} */ body) => {
    const which = /** @type {Record<string, string>} */ ({ "/api/admin/operations/smtp-test": "relay", "/api/admin/operations/imap-test": "mailbox" })[path];
    if (method === "POST" && which) orbit.state.probes[which] = { result: results[which], at: NOW };
    return real(method, path, body);
  };
};

describe.each(LAYOUTS)("a mail test says its own result, on the %s", (layout) => {
  const phone = layout === "phone";
  const PASSED_AT = { result: "available", at: LONG_AGO }, FAILED_AT = { result: "provider_unavailable", at: LONG_AGO };
  const RIGHT = { mailbox: "available", relay: "available" }, WRONG = { mailbox: "provider_unavailable", relay: "provider_unavailable" };
  const TESTS = /** @type {[string, "mailbox" | "relay"][]} */ ([["test outgoing mail", "relay"], ["test this mailbox", "mailbox"]]);

  it.each(TESTS.flatMap(([button, which]) => /** @type {[string, "mailbox" | "relay", any, any, RegExp][]} */ ([
    [button, which, PASSED_AT, WRONG, /The test failed just now\. The mail server couldn’t be reached\./],
    [button, which, FAILED_AT, RIGHT, /The test passed just now\./],
    [button, which, null, RIGHT, /The test passed just now\./],
  ])))("“%s” (%s), earlier %j, now %j: the re-read that follows is dropped, and the line is still the test just made", async (button, which, earlier, now, line) => {
    const s = await screen.open({
      phone, scene: { probes: { mailbox: which === "mailbox" ? earlier : PASSED_AT, relay: which === "relay" ? earlier : PASSED_AT } },
      before: (/** @type {any} */ orbit) => serverTests(orbit, now),
    });
    await s.section("Mail");
    await details(s, "Mailbox");
    /* The test's own re-read is out when the other setting is saved: that answer is on the screen at once, which drops it, and the save's own re-read is not back yet. */
    const older = s.orbit.holdReads({ asAsked: true });
    await s.press(button);
    expect(s.orbit.wrote(`POST /api/admin/operations/${which === "relay" ? "smtp" : "imap"}-test`), "the test was made").toHaveLength(1);
    const newer = s.orbit.holdReads({ asAsked: true });
    await details(s, "Mailbox");
    await s.press("change largest message");
    await s.fill("Largest message, in MB", "40");
    await s.press("save");
    expect(s.orbit.wrote("POST /api/admin/mail-limit"), "the other setting was saved").toHaveLength(1);
    expect(s.has("40 MB"), "the other setting shows its answer").toBe(true);
    older();
    await s.turn();
    expect(s.told(), "after the dropped re-read").toMatch(line);
    newer();
    await s.turn();
    expect(s.told(), "after the later full re-read").toMatch(line);
  });
});

describe.each(LAYOUTS)("hiding the recovery bundle's row, on the %s", (layout) => {
  const phone = layout === "phone";
  const ROW = "No recovery bundle saved";
  /* The route takes a save only with the reader's theme, as the session carries it. */
  const BUNDLE = { ...SCENES.bundle, preferences: { themeId: "clouds" } };

  it("lands on a screen where another form was opened meanwhile: that form stays, with what was typed, and the row goes", async () => {
    const s = await screen.open({ phone, scene: BUNDLE });
    await s.press("hide", s.problem(ROW));
    const answer = s.orbit.hold("PUT /api/preferences");
    await s.press("hide it");
    expect(s.orbit.wrote("PUT /api/preferences"), "the hide was sent").toHaveLength(1);
    await s.section("Mail");
    await details(s, "Mailbox");
    await s.press("change largest message");
    expect(s.fields("Largest message, in MB"), s.text()).toHaveLength(1);
    await s.fill("Largest message, in MB", "37");
    answer();
    await s.turn();
    expect(s.field("Largest message, in MB").value, "the other form, with what was typed").toBe("37");
    s.button("save");
    if (phone) await s.press("‹ Administration");
    expect(s.has(ROW), s.text()).toBe(false);
  });

  it("with nothing else opened, the hide form closes and the row goes", async () => {
    const s = await screen.open({ phone, scene: BUNDLE });
    await s.press("hide", s.problem(ROW));
    await s.press("hide it");
    expect(s.orbit.sent.map((one) => `${one.method} ${one.path}`), s.text()).toEqual(["PUT /api/preferences"]);
    expect(s.buttons("hide it")).toEqual([]);
    expect(s.has(ROW), s.text()).toBe(false);
  });
});

describe.each(LAYOUTS)("what is read again, on the %s", (layout) => {
  const phone = layout === "phone";

  it.each([["Rob Harlow", "u-rob"], ["Gran", "u-gran"]])("a setup link sent to %s: “has run out” goes as “sent” arrives", async (who, id) => {
    const s = await screen.open({ phone, scene: { users: JOINING() } });
    const card = await s.person(who);
    expect(s.has("Their setup link has run out.", card)).toBe(true);
    await s.press("Send a new setup link", card);
    await s.fill("Your password", PASSWORD);
    await s.press("send the link");
    expect(s.orbit.wrote(`POST /api/admin/users/${id}/setup-link`)).toHaveLength(1);
    expect(s.has("Setup link sent to", s.card(who))).toBe(true);
    expect(s.has("run out", s.card(who)), s.text(s.card(who))).toBe(false);
    expect(s.has("The setup link works until 28 December.", s.card(who))).toBe(true);
  });

  /** Opens a setting, types a value and saves it. @param {any} s @param {string} open @param {string} field @param {string} value */
  const save = async (s, open, field, value) => {
    await s.press(open);
    await s.fill(field, value);
    await s.press("save");
  };

  it("an older answer that comes last replaces nothing", async () => {
    const s = await screen.open({ phone });
    await s.section("Documents");
    const older = s.orbit.holdReads({ asAsked: true });
    await save(s, "change largest document", "Largest document, in MB", "80");
    const newer = s.orbit.holdReads({ asAsked: true });
    await save(s, "change exports kept", "Keep for, in hours", "9");
    newer();
    await s.turn();
    for (const words of ["80 MB", "9 hours"]) expect(s.has(words), `${words}, from the newer answer`).toBe(true);
    older();
    await s.turn();
    for (const words of ["80 MB", "9 hours"]) expect(s.has(words), `${words}, after the older one`).toBe(true);
  });

  it("nor does an older “try again”", async () => {
    const s = await screen.open({ phone, before: (orbit) => orbit.fails("contact") });
    await s.section("This Orbit");
    const older = s.orbit.holdReads({ asAsked: true });
    s.buttons("try again")[0].click();
    await s.turn();
    s.orbit.recovers();
    const newer = s.orbit.holdReads({ asAsked: true });
    await s.section("Documents");
    await save(s, "change largest document", "Largest document, in MB", "80");
    newer();
    await s.turn();
    older();
    await s.turn();
    expect(s.has("80 MB"), s.text()).toBe(true);
    await s.section("This Orbit");
    expect(s.has("Public contact can’t be shown")).toBe(false);
  });
});

describe.each(LAYOUTS)("Mail, on the %s", (layout) => {
  const phone = layout === "phone";
  const open = async (/** @type {any} */ scene = {}, /** @type {any} */ before = undefined) => {
    const s = await screen.open({ phone, scene, before });
    await s.section("Mail");
    return s;
  };
  /** Whether those words stand once, under Mailbox and not under Sending. @param {any} s @param {string} words */
  const underMailbox = (s, words) => {
    const found = saying(s, s.root(), new RegExp(`^${words}$`));
    expect(found, `“${words}” in ${s.text()}`).toHaveLength(1);
    const [mailbox, sending] = ["Mailbox", "Sending"].map((name) => s.all("h3").find((/** @type {Element} */ h) => s.text(h) === name));
    expect(mailbox.compareDocumentPosition(found[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(sending.compareDocumentPosition(found[0]) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
  };

  describe("the largest message", () => {
    it("with no mailbox set up it is a row under Mailbox, and is changed there, once", async () => {
      const s = await open({ mailbox: NO_MAILBOX(), probes: { mailbox: null, relay: null } });
      underMailbox(s, "Largest message");
      expect(s.has("25 MB")).toBe(true);
      await s.press("change largest message");
      await s.fill("Largest message, in MB", "40");
      expect(await s.submitTwice("save", "POST /api/admin/mail-limit")).toEqual({ once: 1, after: 1 });
      expect(s.has("40 MB")).toBe(true);
    });

    it.each([["a mailbox", {}], ["no mailbox", { mailbox: NO_MAILBOX(), probes: { mailbox: null, relay: null } }]])(
      "when it can't be read, with %s, that is said without opening anything", async (_name, scene) => {
        const s = await open(scene, (/** @type {any} */ orbit) => orbit.fails("mailLimit"));
        for (const fold of s.buttons(DETAILS)) expect(fold.getAttribute("aria-expanded")).toBe("false");
        underMailbox(s, "Largest message can’t be shown");
        s.orbit.recovers();
        await s.press("try again", saying(s, s.root(), /^Largest message can’t be shown$/)[0].closest("[data-severity]"));
        expect(s.has("Largest message can’t be shown")).toBe(false);
      });
  });

  /** The write answers that the sign-in failed, as the route does when it could ask the server. @param {any} orbit @param {string} key @param {string} outcome */
  const unverified = (orbit, key, outcome) => {
    const real = orbit.answer;
    orbit.answer = async (/** @type {string} */ method, /** @type {string} */ path, /** @type {any} */ body) => {
      if (`${method} ${path}` !== key) return real(method, path, body);
      orbit.sent.push({ method, path, body });
      return { status: 200, json: { ...(key === MAILBOX_POST ? { mailbox: orbit.state.mailbox } : { sending: orbit.state.sending }), outcome, reason: null } };
    };
  };
  const REFUSALS = /** @type {[string, (orbit: any, key: string, code: string) => void][]} */ ([
    ["refused outright", (orbit, key, code) => orbit.refuse(key, { status: 422, code, message: "The mail server refused the sign-in" })],
    ["answered as not verified", unverified],
  ]);

  it.each(REFUSALS)("a mailbox save that is %s clears the password and keeps the rest", async (_name, refuse) => {
    const s = await open(SCENES.mailnew, (/** @type {any} */ orbit) => refuse(orbit, MAILBOX_POST, "imap_rejected"));
    await s.press("set up the mailbox");
    await s.press("Something else");
    await s.press("More settings, already filled in");
    const typed = { "Its address": "post@harlow.example", "Mail server": "imap.harlow.example", Port: "1993", Folder: "Forwarded" };
    for (const [label, value] of Object.entries(typed)) await s.fill(label, value);
    await s.fill("Its password", FAKE);
    await s.press("check and save");
    expect(s.orbit.wrote(MAILBOX_POST)).toHaveLength(1);
    expect(s.told()).toMatch(/refused/);
    expect(Object.fromEntries(Object.keys(typed).map((label) => [label, s.field(label).value]))).toEqual(typed);
    expect(s.button("Something else").getAttribute("aria-pressed")).toBe("true");
    expect(s.field("Its password").value).toBe("");
  });

  it.each(REFUSALS)("a sending save that is %s clears the password and keeps the rest", async (_name, refuse) => {
    const s = await open(SCENES.sending, (/** @type {any} */ orbit) => refuse(orbit, SENDING_POST, "smtp_rejected"));
    await s.press("set up sending");
    await s.press("Another account");
    await s.press("TLS");
    const typed = { "Mail server": "smtp.harlow.example", Port: "1465", "User name": "post@harlow.example", "Sender name": "The Harlows", "Sender address": "post@harlow.example" };
    for (const [label, value] of Object.entries(typed)) await s.fill(label, value);
    await s.fill("Password", FAKE);
    await s.press("check and save");
    expect(s.orbit.wrote(SENDING_POST)).toHaveLength(1);
    expect(s.told()).toMatch(/refused/);
    expect(Object.fromEntries(Object.keys(typed).map((label) => [label, s.field(label).value]))).toEqual(typed);
    expect([s.button("Another account"), s.button("TLS")].map((el) => el.getAttribute("aria-pressed"))).toEqual(["true", "true"]);
    expect(s.field("Password").value).toBe("");
  });

  describe("kept from the old screen", () => {
    /* A test that passed, made on another day, so neither its word nor its day can be taken for the check's. */
    it.each([
      ["it worked", "verified", "2026-10-17T09:00:00.000Z", "17 October, worked"],
      ["it failed, after it had worked", "failed", "2026-10-17T09:00:00.000Z", "failed, last worked 17 October"],
      ["it failed, and never worked", "failed", null, "failed"],
      ["it hasn't been", "unverified", null, "never"],
    ])("the mailbox's details say when it was last verified, and how that went: %s", async (_name, verificationState, verifiedAt, says) => {
      const s = await open({ mailbox: MAILBOX({ verificationState, verifiedAt }), probes: { relay: null, mailbox: { result: "available", at: LONG_AGO } } });
      expect(valueOf(s, await details(s, "Mailbox"), "Last verified")).toBe(says);
    });

    it.each(["X-Original-To", "Delivered-To"])("the mailbox's details say how mail is recognised: %s", async (trustedRecipientHeader) => {
      const s = await open({ mailbox: MAILBOX({ trustedRecipientHeader }) });
      expect(s.has(trustedRecipientHeader), "folded until asked for").toBe(false);
      expect(valueOf(s, await details(s, "Mailbox"), "Mail recognised by")).toBe(trustedRecipientHeader);
    });

    const ACCOUNT = { via: "account", host: "smtp.harlow.example", port: 1465, user: "post@harlow.example", password: "set" };
    it.each([
      ["STARTTLS", "through the mailbox", {}],
      ["STARTTLS", "through another account", { ...ACCOUNT, security: "starttls" }],
      ["TLS", "through another account", { ...ACCOUNT, security: "implicit_tls" }],
    ])("the sending details say the connection's security: %s, %s", async (word, _name, over) => {
      const s = await open({ sending: SENDING(over) });
      expect(valueOf(s, await details(s, "Sending"), "Connection security")).toBe(word);
    });

    it.each(["a reminder", "an invitation"])("the sending details say what was last sent, beside when: %s", async (what) => {
      const s = await open({ sending: SENDING({ lastSent: { what, at: "2026-12-21T10:01:00.000Z" } }) });
      expect(valueOf(s, await details(s, "Sending"), "Last sent")).toMatch(new RegExp(`^${what}\\b.*41 minutes ago$`));
    });

    it.each([["set up sending", SCENES.sending], ["change sending…", {}]])("“%s” takes a sender name of 80 characters at most", async (words, scene) => {
      const s = await open(scene);
      await s.press(words);
      expect(s.field("Sender name").getAttribute("maxlength")).toBe("80");
    });

    it.each([
      ["another account, its password gone", { ...ACCOUNT, security: "implicit_tls", password: null }, "smtp.harlow.example, port 1465"],
      ["the mailbox, its password gone", {}, "mail.harlow.example, port 587"],
    ])("sending that has settings but isn't ready keeps its details and its test: %s", async (_name, over, server) => {
      const s = await open({ sending: SENDING({ configured: false, credentialSetAt: null, credentialSetBy: null, ...over }), probes: { mailbox: null, relay: null } });
      expect(s.has(server, await details(s, "Sending"))).toBe(true);
      expect(await s.submitTwice("test outgoing mail", "POST /api/admin/operations/smtp-test")).toEqual({ once: 1, after: 1 });
    });

    it("sending nobody has set up has neither", async () => {
      const s = await open({ sending: NO_SENDING(), probes: { mailbox: null, relay: null } });
      expect(s.buttons("test outgoing mail")).toEqual([]);
      expect(s.buttons(DETAILS)).toHaveLength(1);
    });
  });
});

describe.each(LAYOUTS)("Documents, on the %s", (layout) => {
  const [scan] = SCENES.trouble.jobs.filter((/** @type {any} */ job) => job.status === "failed");
  const other = { ...scan, id: "8d220000-0000-4000-8000-000000000000", kind: "preview", lastErrorCode: null };
  /** The page, and what the Documents section itself says. @param {any} scene */
  const open = async (scene) => {
    const s = await screen.open({ phone: layout === "phone", scene });
    const needs = s.problems().map((row) => s.text(row));
    await s.section("Documents");
    const said = s.text(/** @type {Element} */ (s.all("h2").find((h) => s.text(h) === "Documents")?.closest("section")));
    return { needs, said };
  };

  it.each([
    ["1 job done", { completed: 1 }, "Nothing waiting. 1 job done."],
    ["none done", { completed: 0 }, "Nothing waiting. 0 jobs done."],
    ["some waiting", { completed: 41, pending: 2 }, "2 waiting. 41 jobs done."],
  ])("the healthy line counts jobs: %s", async (_name, jobCounts, line) => {
    expect((await open({ jobs: [], jobCounts })).said).toContain(line);
  });

  it.each([
    ["one", [other], "A document job failed"],
    ["two, one of them reading", [scan, other], "2 document jobs failed"],
  ])("a failed job that isn't reading is said in the words of “Needs you”: %s", async (_name, jobs, title) => {
    const { needs, said } = await open({ jobs, jobCounts: { completed: 41, failed: jobs.length } });
    expect(needs).toHaveLength(1);
    expect(needs[0].startsWith(title), needs[0]).toBe(true);
    expect(said).toContain(title);
    expect(said).not.toMatch(/couldn’t be read/);
  });
});

describe.each(LAYOUTS)("a system being imported, on the %s", (layout) => {
  const phone = layout === "phone";
  /* Gran's only system is Gran's Flat; Emma owns it and is in two others. */
  const scene = { ...SCENES.many, importing: ["hh-grans-1307"] };
  const NONE = "Not in any system yet", UNKNOWN = "No system shown while an import is running";

  it("its card says so, and no other's does", async () => {
    const s = await screen.open({ phone, scene });
    await s.section("Systems");
    const words = /Being imported\. Its people show once it’s done\./;
    expect(s.text().match(new RegExp(words, "g")), s.text()).toHaveLength(1);
    const row = /** @type {Element} */ (saying(s, s.root(), /^Gran’s Flat$/)[0]).parentElement;
    expect(s.text(/** @type {Element} */ (row))).toMatch(words);
    expect(s.has("Systems can’t be shown")).toBe(false);
  });

  it.each(["Gran", "Owen Price"])("%s, in no other system, isn't told they are in none, and can be placed in another", async (who) => {
    const s = await screen.open({ phone, scene });
    const card = await s.person(who);
    expect(s.has(NONE, card)).toBe(false);
    expect(s.has(UNKNOWN, card), s.text(card)).toBe(true);
    await s.press("Place in a system", card);
    expect((await s.options("System")).sort()).toEqual(["Harlow Home", "Mum & Dad’s", "Seaside Cottage", "The Narrowboat"]);
    await s.choose("System", "The Narrowboat");
    expect(await s.submitTwice(`place ${who.split(" ")[0]}`, "POST /api/households/hh-narrow-15033/members")).toEqual({ once: 1, after: 1 });
    expect(s.has("In The Narrowboat", s.card(who))).toBe(true);
    expect(s.has(UNKNOWN, s.card(who))).toBe(false);
  });

  it("somebody in another system is said to be in that one", async () => {
    const s = await screen.open({ phone, scene });
    const card = await s.person("Emma Harlow");
    expect(s.has("In Seaside Cottage (owner), Harlow Home", card)).toBe(true);
    expect(s.has(UNKNOWN, card)).toBe(false);
  });

  it("with no import running, somebody in no system is told so", async () => {
    const s = await screen.open({ phone, scene: SCENES.many });
    const card = await s.person("Owen Price");
    expect(s.has(NONE, card)).toBe(true);
    expect(s.has(UNKNOWN, card)).toBe(false);
  });
});
