// @vitest-environment happy-dom
// chunk-inputs: web/src/routes/administration/screen.svelte.js pnpm-lock.yaml
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { nextTurn } from "../../scripts/test-wait.mjs";
import { svelteCompile } from "../support/svelte-compiled.mjs";

/*
 * The administration screen's one state holder (#2131): what was read, where
 * the reader is, the one open form and what an act said. The page tests mount
 * the whole screen from a hand-compiled copy, which v8 cannot count against
 * web/src, so this drives the real class directly, as archive-controller-1975
 * does for its controller: the data layer is stood in, nothing touches the
 * network, and each test says what the administrator would see.
 */
process.env.TZ = "UTC";
const SIXTEEN_MINUTES = 16 * 60 * 1000;

const calls = vi.hoisted(() => ({
  readAdminScreen: vi.fn(), readSignInMethods: vi.fn(), startStepUp: vi.fn(), sendSetupLink: vi.fn(),
  dismissRecoveryBundleWarning: vi.fn(), invalidateAll: vi.fn(), pushState: vi.fn(), replaceState: vi.fn(),
  wake: vi.fn(), watchPocket: vi.fn(), loadProviders: vi.fn(),
  page: { state: /** @type {Record<string, any>} */ ({}), url: new URL("http://localhost/administration") },
}));
vi.mock("$lib/data/workspace.js", async (original) => ({
  ...(await original()),
  readAdminScreen: calls.readAdminScreen, readSignInMethods: calls.readSignInMethods,
  startStepUp: calls.startStepUp, sendSetupLink: calls.sendSetupLink,
}));
vi.mock("$lib/pick.js", async (original) => ({ ...(await original()), dismissRecoveryBundleWarning: calls.dismissRecoveryBundleWarning }));
vi.mock("$lib/pocket/wake.js", () => ({ wake: calls.wake }));
vi.mock("$lib/pocket/media.js", () => ({ watchPocket: calls.watchPocket }));
vi.mock("$app/navigation", () => ({ invalidateAll: calls.invalidateAll, pushState: calls.pushState, replaceState: calls.replaceState }));
vi.mock("../../web/src/routes/administration/providers.js", async (original) => ({ ...(await original()), loadProviders: calls.loadProviders }));

const SOURCE = resolve(import.meta.dirname, "../../web/src/routes/administration/screen.svelte.js");
const SVELTE = resolve(import.meta.dirname, "../../web/node_modules/svelte/src");
/** @type {any} */
let mod = {};
let copy = "";
let stub = "";

beforeAll(async () => {
  /* Through the suite's one door to the compiler; a source written at run time is not in its store, so it asks for the compiler itself. */
  const { compileModule } = await svelteCompile({ compiler: true });
  const source = readFileSync(SOURCE, "utf8");
  /* JSDoc on an arrow's parameter prints as invalid JS; blank those comments but keep their lines. */
  const blanked = source.replace(/\/\*\*(?:(?!\*\/)[^])*\*\//g, (m) => m.replace(/[^\n]/g, " "));
  /* A bare file name keeps the store from answering with, or refusing, the unblanked screen it holds. */
  const out = compileModule(blanked, { filename: "screen.svelte.js", generate: "client", dev: false });
  const map = { ...out.js.map, sources: [SOURCE], sourcesContent: [source] };
  /* $app/state is SvelteKit's own, and nothing resolves it here: a one-line stand-in beside the copy. */
  stub = join(dirname(SOURCE), `screen-2131-${process.pid}-${Date.now()}.state.js`);
  writeFileSync(stub, "export const page = globalThis.__administrationPage;\n");
  /** @type {any} */ (globalThis).__administrationPage = calls.page;
  const code = out.js.code
    .replace(/(["'])svelte\/internal\/client\1/g, JSON.stringify(join(SVELTE, "internal/client/index.js")))
    .replace(/(["'])svelte\/internal\/([\w/-]+)\1/g, (_all, _q, rest) => JSON.stringify(join(SVELTE, `internal/${rest}.js`)))
    .replace(/(["'])\$app\/state\1/g, JSON.stringify(stub))
    .replace(/(["'])svelte\1/g, JSON.stringify(join(SVELTE, "index-client.js")));
  /* Beside its source, so the coverage include matches it and the map reports the real file. */
  copy = join(dirname(SOURCE), `screen-2131-${process.pid}-${Date.now()}.compiled.js`);
  writeFileSync(copy, `${code}\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(map)).toString("base64")}\n`);
  try {
    mod = await import(/* @vite-ignore */ copy);
  } finally {
    /* Other tests walk web/src and must not meet the copy. */
    rmSync(copy, { force: true });
    rmSync(stub, { force: true });
  }
});
afterAll(() => { for (const file of [copy, stub]) if (file) rmSync(file, { force: true }); });

const settle = async () => { for (let i = 0; i < 6; i += 1) await nextTurn(); };
/** @template T */
const deferred = () => {
  /** @type {(value: any) => void} */ let resolveIt = () => {};
  /** @type {(reason: unknown) => void} */ let rejectIt = () => {};
  const promise = new Promise((res, rej) => { resolveIt = res; rejectIt = rej; });
  return { promise, resolve: resolveIt, reject: rejectIt };
};
const aView = (/** @type {Record<string, any>} */ over = {}) => ({ failed: { mail: false, jobs: false }, forbidden: false, user: { id: "u-ned", displayName: "Ned Harlow" }, ...over });
const refusal = (/** @type {string} */ code, message = code) => Object.assign(new Error(message), { code });

/** A started screen on the desk (or the phone) with a first read that has come back. */
async function started({ phone = false, view = aView(), fixtures = false } = {}) {
  calls.readAdminScreen.mockResolvedValue(view);
  calls.watchPocket.mockImplementation((/** @type {(pocket: boolean) => void} */ onchange) => { onchange(phone); return () => {}; });
  const s = new mod.AdminScreen();
  const first = vi.fn();
  const stop = s.start({ fixtures, first });
  await settle();
  return { s, first, stop };
}

beforeEach(() => {
  for (const fn of [calls.readAdminScreen, calls.readSignInMethods, calls.startStepUp, calls.sendSetupLink, calls.dismissRecoveryBundleWarning,
    calls.invalidateAll, calls.pushState, calls.replaceState, calls.wake, calls.watchPocket, calls.loadProviders]) fn.mockReset();
  calls.readSignInMethods.mockResolvedValue({ local: { set: true } });
  calls.page.state = {};
  calls.page.url = new URL("http://localhost/administration");
  document.body.innerHTML = "";
  window.history.replaceState(null, "", "/administration");
  sessionStorage.clear();
});
afterEach(() => { vi.restoreAllMocks(); });

describe("reading the screen", () => {
  it("shows the first answer once and hands it to the sky", async () => {
    const { s, first } = await started();
    expect(s.view.user.displayName).toBe("Ned Harlow");
    expect(s.confirmedUser.id).toBe("u-ned");
    expect(s.nothing).toBe(false);
    expect(first).toHaveBeenCalledTimes(1);
    await s.reread();
    expect(first, "later reads do not restart the sky").toHaveBeenCalledTimes(1);
  });

  it("says nothing can be shown when the first read never comes back, and a retry brings it", async () => {
    calls.readAdminScreen.mockRejectedValue(new Error("down"));
    calls.watchPocket.mockImplementation(() => () => {});
    const s = new mod.AdminScreen();
    s.start({ fixtures: false, first: () => {} });
    await settle();
    expect(s.unread).toBe(true);
    expect(s.nothing).toBe(true);
    calls.readAdminScreen.mockResolvedValue(aView());
    await s.retry();
    expect(s.unread).toBe(false);
    expect(s.nothing).toBe(false);
    expect(s.retrying).toBe(false);
  });

  it("an account that is not an administrator's is shut out and the shell reads who it is again", async () => {
    const { s } = await started({ view: aView({ forbidden: true }) });
    expect(s.refused).toBe(true);
    expect(s.view).toBeNull();
    expect(s.nothing).toBe(true);
    expect(calls.invalidateAll).toHaveBeenCalledTimes(1);
  });

  it("nothing can be shown when every part failed", async () => {
    const { s } = await started({ view: aView({ failed: { mail: true, jobs: true } }) });
    expect(s.nothing).toBe(true);
    const some = await started({ view: aView({ failed: { mail: true, jobs: false } }) });
    expect(some.s.nothing).toBe(false);
  });

  it("a second press of try again while the first is out asks nothing more", async () => {
    const { s } = await started();
    const slow = deferred();
    calls.readAdminScreen.mockClear();
    calls.readAdminScreen.mockReturnValueOnce(slow.promise);
    const one = s.retry();
    const two = s.retry();
    expect(s.retrying).toBe(true);
    slow.resolve(aView());
    await Promise.all([one, two]);
    expect(calls.readAdminScreen).toHaveBeenCalledTimes(1);
    expect(s.retrying).toBe(false);
  });

  it("a try again that still misses the same part says it was asked for twice, and a good one clears that", async () => {
    const { s } = await started({ view: aView({ failed: { mail: true, jobs: false } }) });
    expect(s.again).toBe(false);
    calls.readAdminScreen.mockResolvedValue(aView({ failed: { mail: true, jobs: false } }));
    await s.retry();
    expect(s.again).toBe(true);
    calls.readAdminScreen.mockResolvedValue(aView());
    await s.retry();
    expect(s.again).toBe(false);
  });

  it("a try again that fails keeps the screen and says it was asked for twice", async () => {
    const { s } = await started();
    calls.readAdminScreen.mockRejectedValue(new Error("down"));
    await s.retry();
    expect(s.view).not.toBeNull();
    expect(s.again).toBe(true);
    expect(s.unread, "there is a screen to keep showing").toBe(false);
    expect(s.retrying).toBe(false);
  });

  it("a try again that fails with nothing on screen says it never came back", async () => {
    calls.readAdminScreen.mockRejectedValue(new Error("down"));
    calls.watchPocket.mockImplementation(() => () => {});
    const s = new mod.AdminScreen();
    s.start({ fixtures: false, first: () => {} });
    await settle();
    s.unread = false;
    await s.retry();
    expect(s.unread).toBe(true);
    expect(s.again).toBe(true);
  });

  it("a read that comes back after a save's own answer does not undo the save", async () => {
    const { s } = await started();
    const old = deferred();
    calls.readAdminScreen.mockReturnValueOnce(old.promise);
    const reading = s.reread();
    s.show("uploadLimit", { megabytes: 40 });
    old.resolve(aView({ uploadLimit: { megabytes: 10 } }));
    await reading;
    expect(s.view.uploadLimit).toEqual({ megabytes: 40 });
  });

  it("the newest answer wins when reads come back out of order", async () => {
    const { s } = await started();
    const first = deferred();
    const second = deferred();
    calls.readAdminScreen.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const early = s.reread();
    const late = s.reread();
    second.resolve(aView({ contact: "new" }));
    await late;
    first.resolve(aView({ contact: "old" }));
    await early;
    expect(s.view.contact).toBe("new");
  });

  it("a read that fails after a newer one answered is not reported", async () => {
    const { s } = await started();
    const first = deferred();
    const second = deferred();
    calls.readAdminScreen.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const early = s.reread();
    const late = s.reread();
    second.resolve(aView({ contact: "new" }));
    await late;
    first.reject(new Error("too late to matter"));
    await expect(early).resolves.toBeUndefined();
    await settle();
    expect(s.view.contact).toBe("new");
    expect(s.unread, "the reader is not told the screen could not be read").toBe(false);
    expect(s.again).toBe(false);
    expect(s.said).toEqual({});
  });

  it("a screen that was left does not take a late answer", async () => {
    calls.watchPocket.mockImplementation(() => () => {});
    const slow = deferred();
    calls.readAdminScreen.mockReturnValue(slow.promise);
    const s = new mod.AdminScreen();
    const first = vi.fn();
    const stop = s.start({ fixtures: false, first });
    stop();
    slow.resolve(aView());
    await settle();
    expect(s.view).toBeNull();
    expect(first).not.toHaveBeenCalled();
  });
});

describe("starting", () => {
  it("asks how the administrator signs in and goes without a password field when they have none", async () => {
    calls.readSignInMethods.mockResolvedValue({ local: { set: false } });
    const { s } = await started();
    expect(s.actorHasPassword).toBe(false);
    expect(s.asksPassword).toBe(false);
  });

  it("keeps asking for a password when how they sign in cannot be read", async () => {
    calls.readSignInMethods.mockRejectedValue(new Error("down"));
    const { s } = await started();
    expect(s.actorHasPassword).toBe(true);
  });

  it("names which answer to an invitation is drawn under fixtures, and asks nothing of the server", async () => {
    window.history.replaceState(null, "", "/administration?localuser=failed");
    const { s } = await started({ fixtures: true });
    expect(calls.readSignInMethods).not.toHaveBeenCalled();
    expect(s.at.section).toBe("people");
    expect(s.said.invite).toMatchObject({ text: "newcomer wasn’t emailed", bad: true, why: "The mail server couldn’t be reached" });
  });

  it("draws the sent invitation under fixtures for a name it does not know", async () => {
    window.history.replaceState(null, "", "/administration?localuser=whatever");
    const { s } = await started({ fixtures: true });
    expect(s.said.invite.bad).toBe(false);
    expect(s.said.invite.text).toMatch(/^Setup link sent to newcomer@harlow\.example, valid until /);
  });

  it("a plain visit drops what an unfinished errand left in storage", async () => {
    sessionStorage.setItem("orbit-local-user-draft", JSON.stringify({ intent: "system_create", at: Date.now(), systemName: "Shed" }));
    const { s } = await started();
    expect(sessionStorage.getItem("orbit-local-user-draft")).toBeNull();
    expect(s.form).toBeNull();
    expect(s.provenIntent).toBeNull();
  });

  it("coming back from the provider reopens the new-system form with what was typed", async () => {
    calls.readSignInMethods.mockResolvedValue({ local: { set: false } });
    window.history.replaceState(null, "", "/administration?stepup=system_create");
    sessionStorage.setItem("orbit-local-user-draft", JSON.stringify({ intent: "system_create", at: Date.now(), systemName: "Shed", systemOwner: "u-sue" }));
    const { s } = await started();
    expect(s.actorHasPassword).toBe(false);
    expect(s.provenIntent).toBe("system_create");
    expect(s.at).toMatchObject({ section: "systems", person: null });
    expect(s.form).toBe("newsys");
    expect(s.draft).toEqual({ password: "", name: "Shed", owner: "u-sue" });
    expect(sessionStorage.getItem("orbit-local-user-draft"), "kept once, not twice").toBeNull();
  });

  it("coming back reopens a person's own form: invitation, new link, address, administrator", async () => {
    const cases = [
      ["local_user_create", { local: { email: "a@x.test", displayName: "Alba", expiresInDays: 3 } }, "people", "invite", { email: "a@x.test", displayName: "Alba", expiresInDays: 3 }],
      ["setup_link_issue", { resend: { personId: "u-gran", days: 5 } }, "people", "link-u-gran", { days: 5 }],
      ["email_address_set", { address: { personId: "u-gran", email: "g@x.test" } }, "people", "addr-u-gran", { email: "g@x.test", checked: false }],
      ["administrator_set", { admin: { personId: "u-gran" } }, "people", "adm-u-gran", {}],
    ];
    for (const [intent, held, section, form, draft] of /** @type {any[]} */ (cases)) {
      window.history.replaceState(null, "", `/administration?stepup=${intent}`);
      sessionStorage.setItem("orbit-local-user-draft", JSON.stringify({ intent, at: Date.now(), ...held }));
      const { s } = await started();
      expect(s.at.section, intent).toBe(section);
      expect(s.form, intent).toBe(form);
      expect(s.draft, intent).toMatchObject(draft);
      if (intent !== "local_user_create") expect(s.at.person).toBe("u-gran");
    }
  });

  it("an errand older than fifteen minutes, or for something else, is dropped unread", async () => {
    window.history.replaceState(null, "", "/administration?stepup=system_create");
    sessionStorage.setItem("orbit-local-user-draft", JSON.stringify({ intent: "system_create", at: Date.now() - SIXTEEN_MINUTES, systemName: "Shed" }));
    const stale = await started();
    expect(stale.s.form).toBeNull();
    expect(stale.s.provenIntent, "the proof itself still counts").toBe("system_create");
    sessionStorage.setItem("orbit-local-user-draft", JSON.stringify({ intent: "administrator_set", at: Date.now(), admin: { personId: "u-gran" } }));
    const other = await started();
    expect(other.s.form).toBeNull();
    sessionStorage.setItem("orbit-local-user-draft", "{ not json");
    const unreadable = await started();
    expect(unreadable.s.form).toBeNull();
  });

  it("a phone that takes over from the desk keeps a half-done form on People", async () => {
    let flip = (/** @type {boolean} */ _pocket) => {};
    calls.readAdminScreen.mockResolvedValue(aView());
    calls.watchPocket.mockImplementation((/** @type {(pocket: boolean) => void} */ onchange) => { flip = onchange; onchange(false); return () => {}; });
    const s = new mod.AdminScreen();
    s.start({ fixtures: false, first: () => {} });
    await settle();
    expect(s.pocket).toBe(false);
    expect(s.section, "the desk always has one open").toBe("people");
    await s.open("addr-u-gran", { email: "" });
    flip(true);
    expect(s.pocket).toBe(true);
    expect(s.at.section, "the phone stays where the half-done form is").toBe("people");
    expect(s.form).toBe("addr-u-gran");
  });

  it("a phone with nothing open starts on the list of sections", async () => {
    const { s } = await started({ phone: true });
    expect(s.pocket).toBe(true);
    expect(s.section).toBeNull();
  });
});

describe("moving about", () => {
  it("the desk keeps its place with no step in the history, and clears what was typed", async () => {
    const { s } = await started();
    await s.open("addr-u-gran", { email: "x" });
    s.go("systems");
    expect(s.at).toEqual({ section: "systems", person: null, depth: 0 });
    expect(s.form).toBeNull();
    expect(s.draft).toEqual({});
    expect(calls.replaceState).toHaveBeenCalledWith("#systems", expect.objectContaining({ admin: s.at }));
    expect(calls.pushState).not.toHaveBeenCalled();
    calls.replaceState.mockClear();
    s.go("systems");
    expect(calls.replaceState, "going where you are does nothing").not.toHaveBeenCalled();
  });

  it("a phone's page is a step the back button undoes", async () => {
    const { s } = await started({ phone: true });
    s.go("people");
    s.go("people", "u-gran");
    expect(s.at).toEqual({ section: "people", person: "u-gran", depth: 2 });
    expect(calls.pushState).toHaveBeenCalledTimes(2);
    window.history.replaceState({ here: 1 }, "");
    const back = vi.spyOn(window.history, "back").mockImplementation(() => {});
    s.back();
    expect(back).toHaveBeenCalledTimes(1);
    expect(s.at.person, "the browser's own move is followed, not made twice").toBe("u-gran");
  });

  it("back goes from the person to the section to the list when the history holds no step", async () => {
    const { s } = await started({ phone: true });
    window.history.replaceState(null, "", "/administration");
    s.at = { section: "people", person: "u-gran", depth: 0 };
    s.back();
    expect(s.at).toEqual({ section: "people", person: null, depth: 0 });
    expect(calls.replaceState).toHaveBeenLastCalledWith("#people", expect.anything());
    s.back();
    expect(s.at).toEqual({ section: null, person: null, depth: 0 });
    expect(calls.replaceState).toHaveBeenLastCalledWith("/administration", expect.anything());
  });

  it("the keyboard goes to what opened, and back to the row that opened it", async () => {
    document.body.innerHTML = '<h1 id="ad-title" tabindex="-1"></h1><button id="ad-nav-systems">Systems</button><div id="ad-section" tabindex="-1"></div><div id="ad-person" tabindex="-1"></div><button id="ad-row-u-gran">Gran</button>';
    const { s } = await started();
    s.go("systems");
    await settle();
    expect(document.activeElement?.id).toBe("ad-section");
    s.go("people", "u-gran");
    await settle();
    expect(document.activeElement?.id).toBe("ad-person");
    s.back();
    await settle();
    expect(document.activeElement?.id, "back to the row of the person who was open").toBe("ad-row-u-gran");
  });

  it("follows the browser's own back, forgetting what was typed about the place left", async () => {
    const { s } = await started();
    s.go("systems");
    await s.open("newsys", { name: "Shed" });
    calls.page.state = { admin: { section: "people", person: "u-gran", depth: 0 } };
    s.follow();
    expect(s.at).toEqual({ section: "people", person: "u-gran", depth: 0 });
    expect(s.form).toBeNull();
    expect(s.draft).toEqual({});
    expect(s.said).toEqual({});
    s.follow();
    expect(s.at.person, "the same entry twice moves nothing").toBe("u-gran");
  });

  it("an address that names a section opens it, one that names nothing opens the list", async () => {
    calls.page.url = new URL("http://localhost/administration#mail");
    const named = await started({ phone: true });
    expect(named.s.at.section).toBe("mail");
    calls.page.url = new URL("http://localhost/administration#nonsense");
    const none = await started({ phone: true });
    expect(none.s.at.section).toBeNull();
  });
});

describe("forms", () => {
  it("opens one form at a time, empties the password, and puts the keyboard in it", async () => {
    document.body.innerHTML = '<div id="ad-form-invite"><input id="first"><button id="b">x</button></div><button id="ad-act-invite">Invite</button>';
    const { s } = await started();
    await s.open("invite", { email: "a@x.test" });
    expect(s.form).toBe("invite");
    expect(s.draft).toEqual({ password: "", email: "a@x.test" });
    expect(document.activeElement?.id).toBe("first");
    s.draft.email = "typed";
    await s.open("invite", { email: "reset" });
    expect(s.draft.email, "opening the open form again changes nothing").toBe("typed");
    await s.close();
    expect(s.form).toBeNull();
    expect(s.draft).toEqual({});
    expect(document.activeElement?.id, "the keyboard goes back to its button").toBe("ad-act-invite");
  });

  it("closing another form's id leaves the open one alone", async () => {
    const { s } = await started();
    await s.open("invite");
    await s.close("something-else");
    await s.close("");
    expect(s.form).toBe("invite");
  });

  it("opening a form clears an older line said where its result goes, and an old card", async () => {
    const { s } = await started();
    s.said.invite = { text: "old", bad: false };
    s.card("invite").problem = "stale";
    await s.open("invite", {}, "invite");
    expect(s.said.invite).toBeUndefined();
    expect(s.cards.invite).toBeUndefined();
  });

  it("gives the keyboard a place when the thing that held it has gone", async () => {
    document.body.innerHTML = '<h1 id="ad-title" tabindex="-1"></h1><div id="ad-section" tabindex="-1"></div>';
    const { s } = await started();
    s.keepFocus();
    expect(document.activeElement?.id).toBe("ad-section");
    document.getElementById("ad-section")?.remove();
    document.body.focus();
    s.keepFocus();
    expect(document.activeElement?.id).toBe("ad-title");
  });
});

describe("what an act says", () => {
  it("runs once however often it is pressed, and says its result where it was done", async () => {
    const { s } = await started();
    const slow = deferred();
    const work = vi.fn(async (/** @type {any} */ _on, /** @type {any} */ say) => { await slow.promise; say("address saved"); });
    const one = s.run("addr-u-gran", "people", work);
    const two = s.run("addr-u-gran", "people", work);
    expect(s.busy("addr-u-gran"), "the button says it is out").toBe(true);
    slow.resolve();
    await Promise.all([one, two]);
    expect(s.busy("addr-u-gran")).toBe(false);
    expect(work).toHaveBeenCalledTimes(1);
    expect(s.said.people).toEqual({ text: "Address saved", bad: false, undo: undefined });
  });

  it("a failure is said as a failure, and a quiet act says only what it puts", async () => {
    const { s } = await started();
    await s.run("a", "people", async (_on, say) => { say("not saved", { failure: true }); });
    expect(s.said.people).toMatchObject({ text: "Not saved", bad: true });
    await s.run("b", "mail", async (_on, _say, quiet, put) => {
      quiet("ignored on the screen");
      put({ text: "Setup link sent", bad: false });
    });
    expect(s.said.mail).toEqual({ text: "Setup link sent", bad: false });
  });

  it("a problem left on the card is said where the act was, once its form has closed", async () => {
    const { s } = await started();
    await s.run("a", "people", async (on) => { on.problem = "that isn't your current password"; });
    expect(s.said.people).toEqual({ text: "That isn't your current password", bad: true });
    expect(s.card("a").problem, "said once, not twice").toBeNull();
  });

  it("a problem stays in the form while it is open", async () => {
    const { s } = await started();
    await s.open("a");
    await s.run("a", "people", async (on) => { on.problem = "too many attempts"; });
    expect(s.cards.a.problem).toBe("too many attempts");
    expect(s.said.people).toBeUndefined();
  });

  it("a landed change whose re-read failed adds a second line to what was said", async () => {
    const { s } = await started();
    await s.run("a", "people", async (_on, say) => { say("saved"); say("done — Orbit could not refresh this screen, so reload to see the new version"); });
    expect(s.said.people.text).toBe("Saved");
    expect(s.said.people.note).toMatch(/^Done/);
    await s.run("b", "mail", async (_on, say) => { say("done — Orbit could not refresh this screen, so reload to see the new version"); });
    expect(s.said.mail).toMatchObject({ bad: false, text: expect.stringMatching(/^Done/) });
    await s.run("c", "jobs", async (on) => { on.problem = "done — Orbit could not refresh this screen, so reload to see the new version"; });
    expect(s.said.jobs.text).toMatch(/^Done/);
    expect(s.said.jobs.bad).toBe(false);
  });

  it("an undo puts the act back and is itself run once", async () => {
    const { s } = await started();
    const undone = vi.fn();
    await s.run("disable-u-gran", "people", async (_on, say) => { say("Gran turned off", { undo: undone }); });
    expect(typeof s.said.people.undo).toBe("function");
    await s.said.people.undo();
    expect(undone).toHaveBeenCalledTimes(1);
  });

  it("on a phone the line is also given at the foot of the screen", async () => {
    const { s } = await started({ phone: true });
    await s.run("a", "people", async (_on, say) => { say("address saved"); });
    expect(calls.wake).toHaveBeenCalledWith("address saved", { failure: false, undo: undefined });
  });

  it("a reader who has moved on hears the phone's line and finds nothing said over somebody else's page", async () => {
    const { s } = await started({ phone: true });
    s.go("people");
    const slow = deferred();
    const running = s.run("a", "people", async (_on, _say, _quiet, put) => { await slow.promise; put({ text: "Setup link sent", bad: false }); });
    s.go("systems");
    slow.resolve();
    await running;
    expect(s.said.people, "not said on a page about something else").toBeUndefined();
    expect(calls.wake).toHaveBeenCalledWith("Setup link sent", { failure: false });
    expect(s.cards.a, "its card goes with it").toBeUndefined();
  });

  it("a problem the reader was gone for is given on the phone once", async () => {
    const { s } = await started({ phone: true });
    s.go("people");
    const slow = deferred();
    const running = s.run("a", "people", async (on) => { await slow.promise; on.problem = "the server said no"; });
    s.go("systems");
    slow.resolve();
    await running;
    expect(calls.wake).toHaveBeenCalledTimes(1);
    expect(calls.wake).toHaveBeenCalledWith("the server said no", { failure: true });
  });
});

describe("proving who is asking", () => {
  it("with a password the form is simply opened", async () => {
    const { s } = await started();
    await s.openProven("administrator_set", "adm-u-gran", {}, "people", { admin: { personId: "u-gran" } });
    expect(s.form).toBe("adm-u-gran");
    expect(calls.startStepUp).not.toHaveBeenCalled();
  });

  it("without one the administrator goes to their provider, and what was open is kept for the way back", async () => {
    calls.readSignInMethods.mockResolvedValue({ local: { set: false } });
    calls.startStepUp.mockResolvedValue(undefined);
    const { s } = await started();
    await s.openProven("administrator_set", "adm-u-gran", {}, "people", { admin: { personId: "u-gran" } });
    expect(s.form).toBeNull();
    expect(calls.startStepUp).toHaveBeenCalledWith({ intent: "administrator_set", returnTo: "/administration?stepup=administrator_set" });
    const kept = JSON.parse(sessionStorage.getItem("orbit-local-user-draft") ?? "null");
    expect(kept).toMatchObject({ intent: "administrator_set", admin: { personId: "u-gran" } });
  });

  it("a handover that never left says so and keeps nothing in storage", async () => {
    calls.readSignInMethods.mockResolvedValue({ local: { set: false } });
    calls.startStepUp.mockRejectedValue(refusal("provider_handover_unreadable"));
    const { s } = await started();
    await s.prove("administrator_set", "people", { admin: { personId: "u-gran" } });
    expect(sessionStorage.getItem("orbit-local-user-draft")).toBeNull();
    expect(s.said.people).toMatchObject({ bad: true, text: expect.stringMatching(/^Not started/) });
  });

  it("a handover refused while a form is open is said in that form", async () => {
    calls.readSignInMethods.mockResolvedValue({ local: { set: false } });
    calls.startStepUp.mockRejectedValue(refusal("too_many_attempts"));
    const { s } = await started();
    s.provenIntent = "administrator_set";
    await s.openProven("administrator_set", "adm-u-gran", {}, "people", {});
    expect(s.form).toBe("adm-u-gran");
    s.card("adm-u-gran");
    await s.prove("administrator_set", "people", {});
    expect(s.cards["adm-u-gran"].problem).toBe("too many attempts at once; try again shortly");
  });

  it("a proof is spent by the request, so a second send proves again instead of sending", async () => {
    calls.readSignInMethods.mockResolvedValue({ local: { set: false } });
    calls.startStepUp.mockResolvedValue(undefined);
    const { s } = await started();
    s.provenIntent = "system_create";
    const work = vi.fn(async () => {});
    await s.send("system_create", "newsys", "systems", { systemName: "Shed" }, work);
    expect(work).toHaveBeenCalledTimes(1);
    expect(s.provenIntent).toBeNull();
    await s.send("system_create", "newsys", "systems", { systemName: "Shed" }, work);
    expect(work, "no proof left, so nothing is sent").toHaveBeenCalledTimes(1);
    expect(calls.startStepUp).toHaveBeenCalledTimes(1);
  });

  it("with a password a send is sent and ignores a second press while out", async () => {
    const { s } = await started();
    const slow = deferred();
    const work = vi.fn(async () => { await slow.promise; });
    const one = s.send("system_create", "newsys", "systems", {}, work);
    expect(s.send("system_create", "newsys", "systems", {}, work)).toBeUndefined();
    slow.resolve();
    await one;
    expect(work).toHaveBeenCalledTimes(1);
  });
});

describe("a person's setup link", () => {
  const gran = { id: "u-gran", displayName: "Gran Harlow", email: "gran@harlow.example" };

  it("says where the link went and until when, and closes the form", async () => {
    calls.sendSetupLink.mockResolvedValue({ sentTo: "gran@harlow.example", expiresAt: "2027-01-10T09:00:00.000Z", sendError: null });
    calls.readAdminScreen.mockResolvedValue(aView());
    const { s } = await started();
    await s.openLink("link-u-gran", "people", gran);
    expect(s.draft).toMatchObject({ days: 7, person: gran });
    s.draft.days = 3;
    s.draft.password = "correct horse";
    await s.sendLink("link-u-gran", "people", gran);
    expect(calls.sendSetupLink).toHaveBeenCalledWith("u-gran", { expiresInDays: 3, currentPassword: "correct horse" });
    expect(s.said.people.bad).toBe(false);
    expect(s.said.people.text).toMatch(/^Setup link sent to gran@harlow\.example, valid until .*10/);
    expect(s.form).toBeNull();
  });

  it("a refused email names the person and offers to try again", async () => {
    const { s } = await started();
    expect(s.deliveryOf(gran, { sentTo: "gran@harlow.example", expiresAt: "2027-01-10T09:00:00.000Z", sendError: "smtp_rejected" }))
      .toEqual({ text: "Gran wasn’t emailed", bad: true, why: "The mail server refused the message", again: gran });
  });

  it("a refused send says why, in the form that is open", async () => {
    calls.sendSetupLink.mockRejectedValue(refusal("recent_authentication_required"));
    const { s } = await started();
    await s.openLink("link-u-gran", "people", gran);
    s.draft.password = "wrong";
    await s.sendLink("link-u-gran", "people", gran);
    expect(s.cards["link-u-gran"].problem).toBe("that isn't your current password — nothing was created");
    expect(s.form).toBe("link-u-gran");
  });
});

describe("hiding the recovery bundle's row", () => {
  const unsaved = (over = {}) => aView({ recoveryBundle: { exported: false }, ...over });
  const shown = (/** @type {any} */ s) => s.needs.some((/** @type {any} */ row) => row.id === "bundle");

  it("is kept for this administrator and takes the row away", async () => {
    calls.dismissRecoveryBundleWarning.mockResolvedValue(undefined);
    const { s } = await started({ view: unsaved() });
    expect(shown(s)).toBe(true);
    await s.hideBundle();
    expect(calls.dismissRecoveryBundleWarning).toHaveBeenCalledTimes(1);
    expect(shown(s)).toBe(false);
  });

  it("says it was not saved and leaves the row when the server refuses", async () => {
    calls.dismissRecoveryBundleWarning.mockRejectedValue(new Error("server said no"));
    const { s } = await started({ view: unsaved() });
    await s.hideBundle();
    expect(shown(s)).toBe(true);
    expect(s.said.needs).toMatchObject({ bad: true });
    /* Orbit's words first, then the server's reason (#1340); the bare reason alone is not enough. */
    expect(s.said.needs.text).toBe("Not saved — server said no");
  });

  it("works when the account could not be read", async () => {
    calls.dismissRecoveryBundleWarning.mockResolvedValue(undefined);
    const { s } = await started({ view: unsaved({ user: null }) });
    expect(shown(s)).toBe(true);
    await s.hideBundle();
    expect(calls.dismissRecoveryBundleWarning).toHaveBeenCalledTimes(1);
    expect(shown(s)).toBe(false);
  });
});

/* #1990 R2a: the row goes away by the time the server stored (from the answer to the save), not by the browser's own clock. */
describe("hiding the recovery bundle's row, whatever the browser's clock says (#1990 R2a)", () => {
  const ROTATED = "2026-12-20T09:00:00.000Z";
  const unsaved = () => aView({ recoveryBundle: { exported: false, rotationCompletedAt: ROTATED } });
  const shown = (/** @type {any} */ s) => s.needs.some((/** @type {any} */ row) => row.id === "bundle");
  const stored = (/** @type {string} */ at) => ({ preference: { recoveryBundleWarningDismissedAt: at } });
  afterEach(() => { vi.useRealTimers(); });
  const clockAt = (/** @type {string} */ iso) => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(iso)); };

  it("a slow browser clock (before the key change): the row still goes at once, as the server stored a later time", async () => {
    clockAt("2026-12-01T09:00:00.000Z");
    calls.dismissRecoveryBundleWarning.mockResolvedValue(stored("2026-12-25T09:00:00.000Z"));
    const { s } = await started({ view: unsaved() });
    expect(shown(s)).toBe(true);
    await s.hideBundle();
    expect(shown(s)).toBe(false);
  });

  it("a fast browser clock: the row stays when the server stored a time before the key change", async () => {
    clockAt("2027-01-15T09:00:00.000Z");
    calls.dismissRecoveryBundleWarning.mockResolvedValue(stored("2026-12-10T09:00:00.000Z"));
    const { s } = await started({ view: unsaved() });
    await s.hideBundle();
    expect(shown(s)).toBe(true);
  });

  it("a correct clock and a later stored time: the row goes", async () => {
    clockAt("2026-12-25T09:00:00.000Z");
    calls.dismissRecoveryBundleWarning.mockResolvedValue(stored("2026-12-25T09:00:00.000Z"));
    const { s } = await started({ view: unsaved() });
    await s.hideBundle();
    expect(shown(s)).toBe(false);
  });
});

describe("saying a value is saved without repeating it", () => {
  it("replaces the success line, and lets a failure or a stale screen through as it is", () => {
    const say = vi.fn();
    const saved = mod.valueSaved("saved", say);
    saved("the limit is now 40 MB");
    saved("could not save", { failure: true });
    saved("done — Orbit could not refresh this screen, so reload to see the new version");
    expect(say.mock.calls.map((call) => call[0])).toEqual([
      "saved", "could not save", "done — Orbit could not refresh this screen, so reload to see the new version",
    ]);
  });
});
