// @vitest-environment happy-dom
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { all, availability, loader, maybe, one, openDoor, press, serve, settle, textOf, words } from "../support/sign-in-door-2172.mjs";

/*
 * #2172 step 8, section C1 and C2, from the specification alone: what the
 * sign-in card says about a forgotten password, for each combination of
 * `passwordReset`, `localAccounts`, the contact address and the provider.
 * The real sign-in card is mounted over a stubbed fetch (support file).
 *
 *   C1  `forgot your password?` is a pressable quiet line only when
 *       `methods.passwordReset` is exactly true.
 *   C2  Otherwise, when `localAccounts` is true, the same words as plain text
 *       with `ask your administrator to reset it` (or `ask <address> to reset
 *       it`, the address bold). Methods unreadable: neither line.
 */

beforeAll(() => loader.setup("lib/flight/SignIn.svelte"));
afterEach(() => {
  loader.unmount();
  vi.unstubAllGlobals();
});
afterAll(() => loader.teardown());

const FORGOT = "forgot your password?";
const CONTACT = "help@example.org";

/** Opens the door and, in the mixed door, the local card; leaves the sign-in card up. */
async function signInCard(avail) {
  serve({ avail });
  await openDoor("/login");
  const local = maybe("button", "local login");
  if (local) await press(local);
  one("heading", "Sign in to Orbit");
}

const asControl = () => all("button", /forgot your password/u).length + all("link", /forgot your password/u).length;

describe("C1: the quiet line is pressable only when passwordReset is exactly true", () => {
  it.each([
    ["local-only door", { oidc: false }],
    ["local-only door with a contact address", { oidc: false, contactAddress: CONTACT }],
    ["mixed door, once local login is opened", { oidc: true }],
  ])("%s: `forgot your password?` is one button, and no plain-text version stands beside it", async (_what, more) => {
    await signInCard(availability({ passwordReset: true, ...more }));
    const line = one("button", FORGOT);
    expect(line.getAttribute("type")).toBe("button");
    expect(all("button", /ask your administrator|to reset it/u)).toEqual([]);
    expect(words()).not.toMatch(/ask your administrator to reset it/u);
    expect(words()).not.toMatch(/to reset it/u);
    // the one line, not a second copy of the words
    expect(words().split(FORGOT).length - 1).toBe(1);
  });

  it("the line stands after the Sign in button, and after the provider line when there is one", async () => {
    await signInCard(availability({ passwordReset: true, oidc: true }));
    const act = one("button", "Sign in");
    const provider = one("button", "continue with your identity provider");
    const forgot = one("button", FORGOT);
    expect(act.compareDocumentPosition(forgot) & Node.DOCUMENT_POSITION_FOLLOWING, "after the Sign in button").toBeTruthy();
    expect(provider.compareDocumentPosition(forgot) & Node.DOCUMENT_POSITION_FOLLOWING, "after the provider line").toBeTruthy();
  });

  it("with no provider the line is still after the Sign in button", async () => {
    await signInCard(availability({ passwordReset: true, oidc: false }));
    expect(maybe("button", "continue with your identity provider")).toBeNull();
    expect(one("button", "Sign in").compareDocumentPosition(one("button", FORGOT)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it.each([
    ["false", false],
    ["the string \"true\"", "true"],
    ["the number 1", 1],
    ["null", null],
    ["missing", undefined],
  ])("passwordReset %s is not a switch: no control says `forgot your password?` (a loose truth test would offer it)", async (_what, value) => {
    const avail = availability({ oidc: false });
    if (value === undefined) delete avail.methods.passwordReset;
    else avail.methods.passwordReset = value;
    await signInCard(avail);
    expect(asControl()).toBe(0);
  });
});

describe("C2: when it is not offered, the card says to ask someone, as plain words", () => {
  it.each([
    ["no contact address", null, "ask your administrator to reset it"],
    ["a contact address", CONTACT, `ask ${CONTACT} to reset it`],
  ])("passwordReset false, local accounts on, %s: both lines, in order, and neither a button nor a link", async (_what, contact, second) => {
    await signInCard(availability({ oidc: false, passwordReset: false, contactAddress: contact }));
    expect(words()).toMatch(new RegExp(`${FORGOT.replace("?", "\\?")}\\s*${second}`, "u"));
    expect(asControl()).toBe(0);
    expect(all("button", /to reset it/u)).toEqual([]);
    expect(all("link", /to reset it/u)).toEqual([]);
    // plain text: nothing pressable holds the words, and there is no slash between the two lines
    expect(words()).not.toMatch(/password\?\s*\/\s*ask/u);
    for (const control of document.body.querySelectorAll("button, a, [role=button], [role=link]")) {
      expect(textOf(control), "a control holding the words").not.toMatch(/forgot your password|to reset it/u);
    }
  });

  it("with a contact address the address is bold and nothing else is", async () => {
    await signInCard(availability({ oidc: false, passwordReset: false, contactAddress: CONTACT }));
    const bold = [...document.body.querySelectorAll("b, strong")].filter((node) => textOf(node) === CONTACT);
    expect(bold.length).toBe(1);
    expect(textOf(bold[0].parentElement)).toMatch(/ask help@example\.org to reset it/u);
  });

  it("a contact address is shown as text, never as markup", async () => {
    const hostile = "<img src=x onerror=alert(1)>@example.org";
    await signInCard(availability({ oidc: false, passwordReset: false, contactAddress: hostile }));
    expect(document.body.querySelector("img[src='x']")).toBeNull();
    expect(words()).toContain(hostile);
  });

  it("the plain-text lines come after the Sign in button, and after the provider line in the mixed door", async () => {
    await signInCard(availability({ oidc: true, passwordReset: false }));
    const act = one("button", "Sign in");
    const provider = one("button", "continue with your identity provider");
    const tail = [...document.body.querySelectorAll("*")].find((node) => node.children.length === 0 && textOf(node).startsWith(FORGOT));
    expect(tail, "the plain-text line").toBeDefined();
    expect(act.compareDocumentPosition(tail) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(provider.compareDocumentPosition(tail) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("local accounts off: neither line, in either wording", async () => {
    await signInCard(availability({ oidc: false, passwordReset: false, localAccounts: false, contactAddress: CONTACT }));
    expect(words()).not.toContain(FORGOT);
    expect(words()).not.toContain("to reset it");
    await settle(2);
  });

  it("local accounts off but passwordReset true: still no line (a reset needs a local account)", async () => {
    await signInCard(availability({ oidc: false, passwordReset: true, localAccounts: false }));
    expect(asControl()).toBe(0);
    expect(words()).not.toContain(FORGOT);
  });

  it("the methods cannot be read: neither line, on the door or on any card it opens", async () => {
    const avail = availability({ oidc: false });
    delete avail.methods;
    serve({ avail });
    await openDoor("/login");
    const local = maybe("button", "local login");
    if (local) await press(local);
    expect(words()).not.toContain(FORGOT);
    expect(words()).not.toContain("to reset it");
  });

  it("an instance not yet claimed shows neither line", async () => {
    serve({ avail: availability({ claimed: false }) });
    await openDoor("/login");
    expect(words()).not.toContain(FORGOT);
    expect(words()).not.toContain("to reset it");
  });
});

describe("the other cards are not given the line", () => {
  it("the mixed door itself (before local login is opened) carries neither line", async () => {
    serve({ avail: availability({ oidc: true, passwordReset: true }) });
    await openDoor("/login");
    expect(words()).not.toContain(FORGOT);
    expect(words()).not.toContain("to reset it");
  });
});
