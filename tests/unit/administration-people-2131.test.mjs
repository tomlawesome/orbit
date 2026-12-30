// @vitest-environment happy-dom
/*
 * People on the administration screen (#2131, owner decision 52): the rows,
 * opening one person, the actions that apply to them and what each one asks
 * for, the invitation and the search. Every action sends exactly what the
 * server takes, once, and what came of it is said where it was done.
 */
import { describe, expect, it, vi } from "vitest";
import { FIVE, MAILBOX, NO_SENDING, PASSWORD, SCENES } from "../support/administration-answers.mjs";
import { administrationScreen, LAYOUTS } from "../support/administration-screen.mjs";

vi.mock("$lib/backdrops/station.js", () => ({ mountStation: () => () => {} }));
const screen = administrationScreen("people");

const PEOPLE = ["Gran", "Rob Harlow", "Ned Harlow", "Sue Harlow", "Emma Harlow"];
const PLACE = "Place in a system", ADDRESS = "Change address", LINK = "Send a new setup link", GIVE = "Give admin access",
  REMOVE = "Remove admin access", DISABLE = "Disable", LET_IN = "Let them sign in again", ENABLE = "Enable", OWN = "Change my address", SET = "Set their address";
const EVERY = [SET, PLACE, ADDRESS, LINK, GIVE, REMOVE, DISABLE, LET_IN, OWN];
/** The card's actions, in the order they stand. The mock-up titles the way back "Let them sign in again", the build notes "Enable": either is it. */
const actions = (s, card) => s.all("button", card).map((el) => (s.text(el).startsWith(ENABLE) ? LET_IN : EVERY.find((title) => s.text(el).startsWith(title)))).filter(Boolean);
const wayBack = (s, card) => (s.buttons(ENABLE, card).length ? ENABLE : LET_IN);

describe("the rows", () => {
  it.each(LAYOUTS)("%s: a name, an address, and a word only where it differs", async (layout) => {
    const s = await screen.open({ phone: layout === "phone", scene: SCENES.many });
    if (s.phone) await s.section("People");
    expect(s.has("Ned Harlow · you", s.row("Ned Harlow"))).toBe(true);
    expect(s.text(s.row("Ned Harlow"))).toMatch(/ned@harlow\.example\s*primary admin$/);
    expect(s.text(s.row("Aisha Bell"))).toMatch(/aisha@harlow\.example\s*admin$/);
    expect(s.text(s.row("Hugo Lind"))).toMatch(/hugo@harlow\.example\s*disabled$/);
    expect(s.text(s.row("Emma Harlow"))).toMatch(/emma@harlow\.example$/);
  });

  it("no action shows until a person is opened", async () => {
    const s = await screen.open();
    for (const title of EVERY) expect(s.buttons(title), title).toEqual([]);
  });
});

describe.each(LAYOUTS)("the order, on the %s", (layout) => {
  const phone = layout === "phone";
  /** Who is listed, in order, by the part of their address before the @. */
  const listed = (/** @type {any} */ s) => [...new Set(s.all("button *, a[href] *").map((el) => /^([a-z]+)@harlow\.example$/.exec(s.text(el))?.[1]).filter(Boolean))];
  const one = (/** @type {string} */ id, /** @type {string} */ displayName) => ({
    id: `u-${id}`, displayName, email: `${id}@harlow.example`, isInstanceAdmin: false, isPrimaryAdministrator: false, disabledAt: null,
  });

  it("you come first, then everyone else by name", async () => {
    const s = await screen.open({ phone });
    if (phone) await s.section("People");
    expect(listed(s)).toEqual(["ned", "emma", "gran", "rob", "sue"]);
  });

  it("an accent or a small letter doesn't move a name, and someone without one goes by their address", async () => {
    const s = await screen.open({ phone, scene: { users: [...FIVE(), one("zoe", "Émile Roux"), one("fay", ""), one("tom", "aaron Price")] } });
    if (phone) await s.section("People");
    expect(listed(s)).toEqual(["ned", "tom", "zoe", "emma", "fay", "gran", "rob", "sue"]);
  });

  it("a search keeps the order", async () => {
    const s = await screen.open({ phone, scene: SCENES.many });
    if (phone) await s.section("People");
    expect(listed(s)).toEqual(["ned", "aisha", "carys", "emma", "gran", "hugo", "owen", "rob", "sue"]);
    await s.fill("Find a person", "harlow home");
    expect(listed(s)).toEqual(["ned", "emma"]);
  });
});

describe.each(LAYOUTS)("opening one person, on the %s", (layout) => {
  const phone = layout === "phone";

  it("shows who they are and where they belong, the systems they own first", async () => {
    const s = await screen.open({ phone });
    const card = await s.person("Emma Harlow");
    expect(s.has("emma@harlow.example", card)).toBe(true);
    expect(s.has("In Seaside Cottage (owner), Gran’s Flat (owner), Harlow Home", card)).toBe(true);
  });

  it("explains every action, in the ratified order", async () => {
    const s = await screen.open({ phone });
    const card = await s.person("Emma Harlow");
    expect(actions(s, card)).toEqual([PLACE, ADDRESS, LINK, GIVE, DISABLE]);
    for (const [title, why] of [
      [PLACE, "Add Emma to a system that’s already here"], [ADDRESS, "The address Emma signs in with"],
      [LINK, "If Emma is locked out or never got the first one"], [GIVE, "Admins can see and change everything on this page"],
      [DISABLE, "Stop Emma signing in. Nothing is deleted"],
    ]) expect(s.has(`${title}${why}`, s.button(title, card)), title).toBe(true);
    expect(s.fields("Your password", card)).toEqual([]);
  });

  it("an administrator can lose it; a disabled person can be let back in", async () => {
    const s = await screen.open({ phone, scene: SCENES.many });
    let card = await s.person("Aisha Bell");
    expect(s.has("aisha@harlow.example · admin", card)).toBe(true);
    expect(actions(s, card)).toEqual([PLACE, ADDRESS, LINK, REMOVE, DISABLE]);
    expect(s.has("Aisha keeps their own systems", s.button(REMOVE, card))).toBe(true);
    if (phone) await s.press("‹ People");
    s.row("Hugo Lind").click();
    await s.turn();
    card = s.card("Hugo Lind");
    /* The server refuses to make a disabled person an administrator (#1633), so it is not offered. */
    expect(actions(s, card)).toEqual([PLACE, ADDRESS, LINK, LET_IN]);
    expect(s.has("Hugo was disabled on 2 December", s.button(wayBack(s, card), card))).toBe(true);
    expect(s.has("Not in any system yet", card)).toBe(true);
  });

  it("an administrator who is disabled can still have it removed", async () => {
    const users = SCENES.many.users.map((one) => (one.id === "u-aisha" ? { ...one, disabledAt: "2026-12-02T09:00:00.000Z" } : one));
    const s = await screen.open({ phone, scene: { users } });
    const card = await s.person("Aisha Bell");
    expect(actions(s, card)).toEqual([PLACE, ADDRESS, LINK, REMOVE, LET_IN]);
    await s.press(REMOVE, card);
    await s.fill("Your password", PASSWORD);
    await s.press("remove admin access");
    expect(s.orbit.sent.map((one) => one.body)).toEqual([{ userId: "u-aisha", administrator: false, currentPassword: PASSWORD }]);
  });

  it.each([
    ["Sue Harlow", "Hasn’t joined yet. The setup link works until 28 December.", "run out"],
    ["Rob Harlow", "Hasn’t joined yet. Their setup link has run out.", "works until"],
    ["Gran", "Hasn’t joined yet. Their setup link has run out.", "works until"],
  ])("%s has no way to sign in yet: “%s”", async (who, says, not) => {
    const s = await screen.open({ phone, scene: SCENES.joining });
    if (phone) await s.section("People");
    expect(s.text(s.row(who))).toMatch(/hasn’t joined yet$/);
    expect(s.has("hasn’t joined", s.row("Emma Harlow"))).toBe(false);
    s.row(who).click();
    await s.turn();
    expect(s.has(says, s.card(who))).toBe(true);
    expect(s.has(not, s.card(who))).toBe(false);
  });

  it("somebody who can sign in is never said not to have joined", async () => {
    const s = await screen.open({ phone, scene: SCENES.joining });
    expect(s.has("joined yet", await s.person("Emma Harlow"))).toBe(false);
  });

  it("the primary administrator's card, when it is not yours, offers no admin access, address or setup link to change, and still offers Disable (UT-W4, #2151 API-R7)", async () => {
    const users = FIVE().map((one) => (one.id === "u-emma" ? { ...one, isInstanceAdmin: true, isPrimaryAdministrator: true }
      : one.id === "u-fixture" ? { ...one, isPrimaryAdministrator: false } : one));
    const s = await screen.open({ phone, scene: { users } });
    const card = await s.person("Emma Harlow");
    expect(s.has("emma@harlow.example · primary admin", card)).toBe(true);
    expect(s.buttons(GIVE, card)).toEqual([]);
    expect(s.buttons(REMOVE, card)).toEqual([]);
    expect(s.buttons(ADDRESS, card)).toEqual([]);
    expect(s.buttons(LINK, card)).toEqual([]);
    expect(actions(s, card)).toEqual([PLACE, DISABLE]);
  });

  it("your own card has your address and nothing that could lock Orbit out", async () => {
    const s = await screen.open({ phone });
    const card = await s.person("Ned Harlow");
    expect(s.has("ned@harlow.example · primary admin", card)).toBe(true);
    expect(actions(s, card)).toEqual([OWN]);
    expect(s.has("The address you sign in with", s.button(OWN, card))).toBe(true);
  });

  it("an address that can't be read says so, and is set before anything else", async () => {
    const s = await screen.open({ phone, scene: SCENES.damaged });
    if (phone) await s.section("People");
    expect(s.has("Set it again to repair it", s.row("Sue Harlow"))).toBe(true);
    expect(s.text(s.row("Sue Harlow"))).toMatch(/address can’t be read$/);
    s.row("Sue Harlow").click();
    await s.turn();
    const card = s.card("Sue Harlow");
    expect(actions(s, card)).toEqual([SET, PLACE, LINK, GIVE, DISABLE]);
    expect(s.has("The stored one is damaged and can’t be read", s.button(SET, card))).toBe(true);
    await s.press(SET, card);
    expect(s.has("Until it’s set, Orbit can’t email Sue.")).toBe(true);
    await s.fill("Address", "sue.new@harlow.example");
    await s.fill("Your password", PASSWORD);
    expect(await s.submitTwice("set the address", "PUT /api/admin/users/u-sue/email")).toEqual({ once: 1, after: 1 });
    expect(s.orbit.sent[0].body).toEqual({ email: "sue.new@harlow.example", currentPassword: PASSWORD });
  });

  it("while encrypted details are locked nobody's address can be changed", async () => {
    const s = await screen.open({ phone, scene: SCENES.locked });
    for (const who of ["Emma Harlow", "Ned Harlow"]) {
      const card = await s.person(who);
      for (const title of [ADDRESS, OWN, SET]) expect(s.buttons(title, card), `${who}: ${title}`).toEqual([]);
      expect(s.has("Addresses can’t be changed until the encryption key is back.", card)).toBe(true);
    }
  });
});

describe("on the desk the card stands beside the list", () => {
  it("opens one person at a time, marks their row, and closes", async () => {
    const s = await screen.open();
    await s.person("Emma Harlow");
    await s.person("Rob Harlow");
    expect(s.cards("Emma Harlow")).toEqual([]);
    expect(PEOPLE.filter((who) => /^(true|page)$/.test(s.row(who).getAttribute("aria-current") ?? ""))).toEqual(["Rob Harlow"]);
    await s.press("Close", s.card("Rob Harlow"));
    expect(s.cards("Rob Harlow")).toEqual([]);
    expect(PEOPLE.map((who) => s.row(who)).length).toBe(5);
  });

  it("a half-filled form does not follow you to the next person", async () => {
    const s = await screen.open();
    await s.press(ADDRESS, await s.person("Emma Harlow"));
    await s.fill("New address", "wrong-person@harlow.example");
    await s.person("Rob Harlow");
    expect(s.fields("New address")).toEqual([]);
    await s.press(ADDRESS, s.card("Rob Harlow"));
    expect(s.field("New address").value).toBe("");
  });
});

/** title, what the form says, fields to fill, the submit's words, the request, its body */
const FORMS = [
  [PLACE, "Emma can see everything in the system you pick.", null, "place Emma", "POST /api/households/hh-mumdad-2480/members", { userId: "u-emma" }],
  [ADDRESS, "Setup links and sign-in approvals already sent to Emma stop working. Send a new setup link afterwards if they need one.",
    { "New address": "emma.new@harlow.example", "Your password": PASSWORD }, "change address", "PUT /api/admin/users/u-emma/email", { email: "emma.new@harlow.example", currentPassword: PASSWORD }],
  [LINK, "Goes to emma@harlow.example. Any older link stops working.",
    { "Link works for, in days": "3", "Your password": PASSWORD }, "send the link", "POST /api/admin/users/u-emma/setup-link", { expiresInDays: 3, currentPassword: PASSWORD }],
  [GIVE, "Emma will be able to see every system and change everything here.",
    { "Your password": PASSWORD }, "give admin access", "PUT /api/admin/users", { userId: "u-emma", administrator: true, currentPassword: PASSWORD }],
];

describe.each(LAYOUTS)("each action's form, on the %s", (layout) => {
  const phone = layout === "phone";

  it.each(FORMS)("%s: says what will happen, and sends it once however often it is pressed", async (title, says, fields, submit, key, body) => {
    const s = await screen.open({ phone });
    await s.press(title, await s.person("Emma Harlow"));
    expect(s.has(says, s.card("Emma Harlow"))).toBe(true);
    s.button("cancel", s.card("Emma Harlow"));
    if (fields) for (const [label, value] of Object.entries(fields)) await s.fill(label, value);
    else {
      expect((await s.options("System")).sort()).toEqual(["Mum & Dad’s", "The Narrowboat"]);
      await s.choose("System", "Mum & Dad’s");
    }
    expect(await s.submitTwice(submit, key)).toEqual({ once: 1, after: 1 });
    expect(s.orbit.sent).toHaveLength(1);
    expect(s.orbit.sent[0].body).toEqual(body);
  });

  it("the system is picked in Orbit's own chooser, and Esc closes only that", async () => {
    const s = await screen.open({ phone });
    await s.press(PLACE, await s.person("Emma Harlow"));
    expect(s.all("select"), "no browser <select>").toEqual([]);
    await s.choose("System", "The Narrowboat");
    await s.opened("System");
    await s.key("Escape");
    expect(s.choosers()).toEqual([]);
    expect(s.has("The Narrowboat", s.picker("System"))).toBe(true);
    await s.press("place Emma");
    expect(s.orbit.sent.map((one) => one.path)).toEqual(["/api/households/hh-narrow-15033/members"]);
  });

  it("taking admin access away asks for the password too, and is sent once", async () => {
    const s = await screen.open({ phone, scene: SCENES.many });
    await s.press(REMOVE, await s.person("Aisha Bell"));
    expect(s.has("Aisha will no longer see this page.")).toBe(true);
    await s.fill("Your password", PASSWORD);
    expect(await s.submitTwice("remove admin access", "PUT /api/admin/users")).toEqual({ once: 1, after: 1 });
    expect(s.orbit.sent[0].body).toEqual({ userId: "u-aisha", administrator: false, currentPassword: PASSWORD });
  });

  it("cancel sends nothing and brings the action back, with nothing left in the form", async () => {
    const s = await screen.open({ phone });
    await s.press(ADDRESS, await s.person("Emma Harlow"));
    await s.fill("New address", "half@typed.example");
    await s.fill("Your password", PASSWORD);
    await s.press("cancel", s.card("Emma Harlow"));
    expect(s.orbit.sent).toEqual([]);
    expect(s.fields("Your password")).toEqual([]);
    await s.press(ADDRESS, s.card("Emma Harlow"));
    expect([s.field("New address").value, s.field("Your password").value]).toEqual(["", ""]);
  });

  it("a setup link lasts 7 days unless you say otherwise", async () => {
    const s = await screen.open({ phone });
    await s.press(LINK, await s.person("Emma Harlow"));
    expect(s.field("Link works for, in days").value).toBe("7");
    expect(s.field("Your password").type).toBe("password");
  });

  it("a refusal is told in the card, and what was typed is kept", async () => {
    const s = await screen.open({ phone, before: (orbit) => orbit.refuse("PUT /api/admin/users/u-emma/email", {
      status: 409, code: "conflict", message: "Somebody already signs in with that address",
    }) });
    await s.press(ADDRESS, await s.person("Emma Harlow"));
    await s.fill("New address", "rob@harlow.example");
    await s.fill("Your password", PASSWORD);
    await s.press("change address");
    expect(s.has("Somebody already signs in with that address", s.card("Emma Harlow"))).toBe(true);
    expect(s.field("New address").value).toBe("rob@harlow.example");
    s.button("change address");
  });
});

describe.each(LAYOUTS)("what is said afterwards, on the %s", (layout) => {
  const phone = layout === "phone";

  it.each([
    [GIVE, "Emma Harlow", "give admin access", "Emma Harlow is now an administrator"],
    [REMOVE, "Aisha Bell", "remove admin access", "Aisha Bell is no longer an administrator"],
    [LINK, "Emma Harlow", "send the link", "Setup link sent to emma@harlow.example, valid until"],
  ])("%s: its result, in the person's card", async (title, who, submit, said) => {
    const s = await screen.open({ phone, scene: SCENES.many });
    await s.press(title, await s.person(who));
    await s.fill("Your password", PASSWORD);
    await s.press(submit);
    expect(s.has(said, s.card(who))).toBe(true);
    expect(s.fields("Your password")).toEqual([]);
  });

  it.each([
    [PLACE, "place Emma", /Emma Harlow is in Mum & Dad’s/],
    [ADDRESS, "change address", /emma\.new@harlow\.example/],
  ])("%s: its result, in the card too", async (title, submit, said) => {
    const s = await screen.open({ phone });
    await s.press(title, await s.person("Emma Harlow"));
    if (title === PLACE) await s.choose("System", "Mum & Dad’s");
    else {
      await s.fill("New address", "emma.new@harlow.example");
      await s.fill("Your password", PASSWORD);
    }
    await s.press(submit);
    expect(s.text(s.card("Emma Harlow"))).toMatch(said);
  });

  it("a setup link whose email was refused says so in the card, with “send again”", async () => {
    const s = await screen.open({ phone, scene: { sendError: "smtp_rejected" } });
    await s.press(LINK, await s.person("Emma Harlow"));
    await s.fill("Your password", PASSWORD);
    await s.press("send the link");
    const card = s.card("Emma Harlow");
    expect(s.text(card)).toMatch(/mail server refused the message/i);
    expect(s.has("Setup link sent to", card)).toBe(false);
    s.orbit.state.sendError = null;
    await s.press("send again", card);
    if (s.fields("Your password").length) {
      await s.fill("Your password", PASSWORD);
      await s.press("send");
    }
    expect(s.orbit.wrote("POST /api/admin/users/u-emma/setup-link")).toHaveLength(2);
    expect(s.has("Setup link sent to emma@harlow.example", s.card("Emma Harlow"))).toBe(true);
    expect(s.text(s.card("Emma Harlow"))).not.toMatch(/refused the message/i);
  });

  it("a wrong password says nothing was changed, and cancel takes the line away with the form (#1633)", async () => {
    const s = await screen.open({ phone, before: (orbit) => orbit.refuse("PUT /api/admin/users", { status: 403, code: "recent_authentication_required", message: "Confirm it is you before making this change" }) });
    await s.press(GIVE, await s.person("Emma Harlow"));
    await s.fill("Your password", "not-the-password");
    await s.press("give admin access");
    expect(s.text(s.card("Emma Harlow"))).toMatch(/that isn[’']t your current password — nothing was changed/);
    await s.press("cancel", s.card("Emma Harlow"));
    expect(s.text()).not.toMatch(/current password/);
  });

  it("the last administrator's removal is refused in the server's own words, and they stay one", async () => {
    const words = "Orbit must retain at least one administrator";
    const s = await screen.open({ phone, scene: SCENES.many, before: (orbit) => orbit.refuse("PUT /api/admin/users", { status: 409, code: "last_administrator", message: words }) });
    await s.press(REMOVE, await s.person("Aisha Bell"));
    await s.fill("Your password", PASSWORD);
    await s.press("remove admin access");
    expect(s.has(words, s.card("Aisha Bell"))).toBe(true);
    expect(s.has("aisha@harlow.example · admin", s.card("Aisha Bell"))).toBe(true);
  });
});

describe.each(LAYOUTS)("stopping somebody signing in, on the %s", (layout) => {
  const phone = layout === "phone";

  it("asks first, and one press changes nothing", async () => {
    const s = await screen.open({ phone });
    await s.press(DISABLE, await s.person("Emma Harlow"));
    expect(s.has("They’re signed out now and can’t sign in. Nothing of theirs is deleted, and you can undo this.", s.confirm("Disable Emma Harlow?"))).toBe(true);
    expect(s.orbit.sent).toEqual([]);
    await s.press("keep as it is", s.confirm("Disable Emma Harlow?"));
    expect(s.confirms("Disable Emma Harlow?")).toEqual([]);
    expect(s.orbit.sent).toEqual([]);
  });

  it("disables them once, and the card then offers the way back", async () => {
    const s = await screen.open({ phone });
    await s.press(DISABLE, await s.person("Emma Harlow"));
    expect(await s.submitTwice("disable Emma", "PATCH /api/admin/users")).toEqual({ once: 1, after: 1 });
    expect(s.orbit.sent[0].body).toEqual({ userId: "u-emma", disabled: true });
    const card = s.cards("Emma Harlow")[0] ?? await s.person("Emma Harlow");
    expect(s.confirms("Disable Emma Harlow?")).toEqual([]);
    s.button(wayBack(s, card), card);
    expect(s.buttons(DISABLE, card)).toEqual([]);
  });

  it("says so in the card, with the undo beside it, and undoing is sent once", async () => {
    const s = await screen.open({ phone });
    await s.press(DISABLE, await s.person("Emma Harlow"));
    await s.press("disable Emma");
    expect(s.has("Emma Harlow is disabled", s.card("Emma Harlow"))).toBe(true);
    s.button("undo", s.card("Emma Harlow"));
    s.orbit.sent.length = 0;
    expect(await s.submitTwice("undo", "PATCH /api/admin/users")).toEqual({ once: 1, after: 1 });
    expect(s.orbit.sent[0].body).toEqual({ userId: "u-emma", disabled: false });
    s.button(DISABLE, s.card("Emma Harlow"));
    expect(s.buttons("undo", s.card("Emma Harlow"))).toEqual([]);
  });

  it("a refusal is told in the card, and nothing offers to undo it", async () => {
    const words = "Orbit must retain at least one administrator";
    const s = await screen.open({ phone, before: (orbit) => orbit.refuse("PATCH /api/admin/users", { status: 409, code: "last_administrator", message: words }) });
    await s.press(DISABLE, await s.person("Emma Harlow"));
    await s.press("disable Emma");
    expect(s.has(words, s.card("Emma Harlow"))).toBe(true);
    expect(s.buttons("undo")).toEqual([]);
  });

  it("lets them back in, once", async () => {
    const s = await screen.open({ phone, scene: SCENES.many });
    const card = await s.person("Hugo Lind");
    await s.press(wayBack(s, card), card);
    expect(s.has("Hugo gets back everything they had.")).toBe(true);
    expect(await s.submitTwice("enable Hugo", "PATCH /api/admin/users")).toEqual({ once: 1, after: 1 });
    expect(s.orbit.sent[0].body).toEqual({ userId: "u-hugo", disabled: false });
  });

  it("the question does not wait behind for the next person", async () => {
    const s = await screen.open({ phone });
    await s.press(DISABLE, await s.person("Emma Harlow"));
    if (phone) await s.press("‹ People");
    s.row("Rob Harlow").click();
    await s.turn();
    expect(s.all("[role=alertdialog]")).toEqual([]);
  });
});

describe.each(LAYOUTS)("your own address, on the %s", (layout) => {
  const NEW = "ned.new@harlow.example", YES = `yes, use ${NEW}`, KEY = "PUT /api/admin/users/u-fixture/email";
  const form = async () => {
    const s = await screen.open({ phone: layout === "phone" });
    await s.press(OWN, await s.person("Ned Harlow"));
    return s;
  };
  const checked = async () => {
    const s = await form();
    await s.fill("New address", NEW);
    await s.fill("Your password", PASSWORD);
    await s.press("check the address");
    return s;
  };

  it("the second press says the address back, and is sent once", async () => {
    const s = await checked();
    expect(s.orbit.sent).toEqual([]);
    expect(s.buttons("check the address")).toEqual([]);
    expect(await s.submitTwice(YES, KEY)).toEqual({ once: 1, after: 1 });
    expect(s.orbit.sent[0].body).toEqual({ email: NEW, confirmEmail: NEW, currentPassword: PASSWORD });
    expect(s.has(NEW, s.card("Ned Harlow"))).toBe(true);
  });

  it("typing another address, or cancelling, asks for the check again", async () => {
    const s = await checked();
    await s.fill("New address", "ned.other@harlow.example");
    expect(s.buttons("yes, use")).toEqual([]);
    await s.press("check the address");
    s.button("yes, use ned.other@harlow.example");
    await s.press("cancel", s.card("Ned Harlow"));
    await s.press(OWN, s.card("Ned Harlow"));
    s.button("check the address");
    expect(s.buttons("yes, use")).toEqual([]);
    expect(s.orbit.sent).toEqual([]);
  });

  it("warns that a mistake locks you out, and is checked before it is saved", async () => {
    const s = await form();
    expect(s.has("Your next sign-in waits for an approval sent to the new address. If it’s mistyped you’ll be locked out, so you’ll be asked to check it before it’s saved.")).toBe(true);
    await s.fill("New address", "ned.new@harlow.example");
    await s.fill("Your password", PASSWORD);
    await s.pressTwice("check the address");
    expect(s.orbit.sent).toEqual([]);
    s.button(YES);
  });
});

describe.each(LAYOUTS)("inviting someone, on the %s", (layout) => {
  const phone = layout === "phone";
  const open = async (options = {}) => {
    const s = await screen.open({ phone, ...options });
    if (phone) await s.section("People");
    await s.press("invite someone");
    return s;
  };

  it("says what they get, asks for what is needed, and is sent once", async () => {
    const s = await open();
    expect(s.has("They get an email with a link to set up their account.")).toBe(true);
    expect(s.buttons("invite someone")).toEqual([]);
    expect(s.field("Link works for, in days").value).toBe("7");
    await s.fill("Their email", "newcomer@harlow.example");
    await s.fill("Their name", "Newcomer Harlow");
    await s.fill("Your password", PASSWORD);
    expect(await s.submitTwice("send the invite", "POST /api/admin/users")).toEqual({ once: 1, after: 1 });
    expect(s.orbit.sent[0].body).toEqual({ email: "newcomer@harlow.example", displayName: "Newcomer Harlow", expiresInDays: 7, currentPassword: PASSWORD });
    expect(s.row("Newcomer Harlow")).toBeTruthy();
    expect(s.root().innerHTML).not.toContain("/setup/");
  });

  it("someone invited and not in yet says so, with the day their link stops working", async () => {
    const s = await open();
    await s.fill("Their email", "newcomer@harlow.example");
    await s.fill("Their name", "Newcomer Harlow");
    await s.fill("Your password", PASSWORD);
    await s.press("send the invite");
    expect(s.text(s.row("Newcomer Harlow"))).toMatch(/hasn’t joined yet$/);
    s.row("Newcomer Harlow").click();
    await s.turn();
    const card = s.card("Newcomer Harlow");
    expect(s.has("Not in any system yet", card)).toBe(true);
    expect(s.has("Hasn’t joined yet. The setup link works until 28 December.", card)).toBe(true);
  });

  it("its result stands where the form was", async () => {
    const s = await open();
    await s.fill("Their email", "newcomer@harlow.example");
    await s.fill("Their name", "Newcomer Harlow");
    await s.fill("Your password", PASSWORD);
    await s.press("send the invite");
    expect(s.has("Setup link sent to newcomer@harlow.example")).toBe(true);
    expect(s.fields("Their email")).toEqual([]);
  });

  it("an email that was refused is said where the form was, with “send again”", async () => {
    const s = await open({ scene: { sendError: "smtp_rejected" } });
    await s.fill("Their email", "newcomer@harlow.example");
    await s.fill("Their name", "Newcomer Harlow");
    await s.fill("Your password", PASSWORD);
    await s.press("send the invite");
    expect(s.row("Newcomer Harlow")).toBeTruthy();
    expect(s.text()).toMatch(/mail server refused the message/i);
    s.orbit.state.sendError = null;
    await s.press("send again");
    if (s.fields("Your password").length) {
      await s.fill("Your password", PASSWORD);
      await s.press("send");
    }
    expect(s.orbit.wrote("POST /api/admin/users")).toHaveLength(1);
    expect(s.orbit.wrote("POST /api/admin/users/u-new-5/setup-link")).toHaveLength(1);
    expect(s.text()).not.toMatch(/refused the message/i);
  });

  it("cancel puts the button back and sends nothing", async () => {
    const s = await open();
    await s.fill("Their name", "Nobody");
    await s.press("cancel");
    expect(s.orbit.sent).toEqual([]);
    s.button("invite someone");
  });

  it("a refusal keeps what was typed", async () => {
    const s = await open({ before: (orbit) => orbit.refuse("POST /api/admin/users", { status: 409, code: "conflict", message: "Somebody already signs in with that address" }) });
    await s.fill("Their email", "rob@harlow.example");
    await s.fill("Their name", "Rob Again");
    await s.fill("Your password", PASSWORD);
    await s.press("send the invite");
    expect(s.has("Somebody already signs in with that address")).toBe(true);
    expect(s.field("Their email").value).toBe("rob@harlow.example");
  });

  it.each([["nothing is set up", SCENES.mailnew], ["only the mailbox is", { mailbox: MAILBOX(), sending: NO_SENDING() }]])(
    "warns that the email won't go when %s, with the way to set it up", async (_name, scene) => {
      const s = await open({ scene });
      expect(s.has("Sending isn’t set up, so the email won’t go out yet.")).toBe(true);
      expect(s.has("They get an email with a link")).toBe(false);
      await s.press("Set up mail first");
      s.button("set up sending");
    });
});

describe("finding a person", () => {
  it.each(LAYOUTS)("%s: is offered past eight people and not before", async (layout) => {
    const eight = await screen.open({ phone: layout === "phone", scene: { users: SCENES.many.users.slice(0, 8) } });
    await eight.section("People");
    expect(eight.fields("Find a person")).toEqual([]);
  });

  it.each(LAYOUTS)("%s: by name, by address, and by a system they are in", async (layout) => {
    const s = await screen.open({ phone: layout === "phone", scene: SCENES.many });
    await s.section("People");
    const EVERYONE = SCENES.many.users.map((one) => one.displayName);
    const found = () => EVERYONE.filter((who) => s.buttons(who).length > 0).sort();
    expect(s.field("Find a person").getAttribute("placeholder")).toBe("Find a person or a system they’re in");
    expect(found()).toHaveLength(9);
    await s.fill("Find a person", "LIND");
    expect(found()).toEqual(["Hugo Lind"]);
    await s.fill("Find a person", "carys");
    expect(found()).toEqual(["Carys Lloyd"]);
    await s.fill("Find a person", "seaside");
    expect(found()).toEqual(["Emma Harlow", "Ned Harlow", "Rob Harlow"]);
    await s.fill("Find a person", "zzz");
    expect(found()).toEqual([]);
    expect(s.has("Nobody matches that.")).toBe(true);
    await s.fill("Find a person", "");
    expect(found()).toHaveLength(9);
  });
});

/* #1357: the engine's word for a locked address is metadata_locked. */
describe.each(LAYOUTS)("an address the engine reports locked, on the %s", (layout) => {
  const phone = layout === "phone";
  const withSue = (/** @type {object} */ status) => ({
    users: FIVE().map((one) => (one.id === "u-sue" ? { ...one, email: null, metadataStatus: status } : one)),
  });

  it("is told locked, not 'Set it again to repair it', even while the instance reads as unlocked", async () => {
    const s = await screen.open({ phone, scene: withSue({ email: "metadata_locked" }) });
    if (phone) await s.section("People");
    expect(s.has("Locked until the encryption key is back", s.row("Sue Harlow"))).toBe(true);
    expect(s.has("Set it again to repair it", s.row("Sue Harlow"))).toBe(false);
    s.row("Sue Harlow").click();
    await s.turn();
    const card = s.card("Sue Harlow");
    expect(s.buttons(SET, card)).toEqual([]);
    expect(s.buttons(ADDRESS, card)).toEqual([]);
    expect(s.has("Addresses can’t be changed until the encryption key is back.", card)).toBe(true);
  });

  it("metadata_integrity_failed still gets the repair words and the way to set it again", async () => {
    const s = await screen.open({ phone, scene: withSue({ email: "metadata_integrity_failed" }) });
    if (phone) await s.section("People");
    expect(s.has("Set it again to repair it", s.row("Sue Harlow"))).toBe(true);
    s.row("Sue Harlow").click();
    await s.turn();
    expect(s.buttons(SET, s.card("Sue Harlow"))).toHaveLength(1);
  });
});
