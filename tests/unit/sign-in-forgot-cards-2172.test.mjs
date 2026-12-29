// @vitest-environment happy-dom
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { STAGED_PAGE_TIMEOUT_MS } from "../../web/src/lib/data/staged-page.js";

import {
  all, answer, availability, control, deferred, loader, maybe, one, openDoor, press, serve, settle, textOf, type, words,
} from "../support/sign-in-door-2172.mjs";

/*
 * #2172 step 8, C3 to C9, from the specification alone: the Ask card, the
 * Sent card, the way back, the address-bar way in, the address kept out of
 * every trace, and where keyboard focus goes. The real sign-in card is mounted
 * over a stubbed fetch (tests/support/sign-in-door-2172.mjs).
 */

beforeAll(() => loader.setup("lib/flight/SignIn.svelte"));
afterEach(() => {
  loader.unmount();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
});
afterAll(() => loader.teardown());

const RESET = "/api/auth/local/reset";
const LOGIN = "/api/auth/local/login";
const ASK_NOTE = "Type your email and we’ll send you a link to choose a new one.";
const FAILED = "That didn’t work. Try again.";
const ADDRESS = "ann.example@example.org";
const sent = (address) => `If we can reset the password for ${address} by email, a link is on its way. Open it soon, it doesn’t last long.`;

/** Opens the sign-in card (through "local login" in the mixed door) with the reset answered as `reset`. */
async function door({ avail = availability({ oidc: false }), reset = () => answer(202), more = {}, url = "/login" } = {}) {
  const served = serve({ avail, answers: { [RESET]: reset, ...more } });
  await openDoor(url);
  const local = maybe("button", "local login");
  if (local) await press(local);
  return served;
}

const emailField = () => /** @type {HTMLInputElement} */ (one("textbox", "Email address"));
const asked = () => /** @type {HTMLElement} */ (one("heading", "Forgot your password?"));

async function toAsk(address = ADDRESS) {
  if (address) await type(emailField(), address);
  await press(one("button", "forgot your password?"));
}
async function send() {
  await press(one("button", "Send me a link"));
}

describe("C3: pressing the quiet line shows the Ask card", () => {
  it("heading, note, one email field holding what was typed on the door, Send me a link, back to sign in", async () => {
    await door();
    await toAsk();
    asked();
    expect(words()).toContain(ASK_NOTE);
    expect(all("textbox").length, "one field").toBe(1);
    expect(all("password"), "no password field").toEqual([]);
    expect(emailField().value).toBe(ADDRESS);
    one("button", "Send me a link");
    control("back to sign in");
    expect(maybe("heading", "Sign in to Orbit")).toBeNull();
  });

  it("Send me a link is disabled while the field is empty and ready once there is an address", async () => {
    await door();
    await toAsk("");
    expect(/** @type {HTMLButtonElement} */ (one("button", "Send me a link")).disabled).toBe(true);
    await type(emailField(), ADDRESS);
    expect(/** @type {HTMLButtonElement} */ (one("button", "Send me a link")).disabled).toBe(false);
  });

  it("the typed password and an earlier refusal line do not come across to the Ask card, or back", async () => {
    await door({ more: { [LOGIN]: () => answer(401, { error: { code: "credentials_invalid", message: "x" } }) } });
    await type(emailField(), ADDRESS);
    await type(one("password", "Password"), "a-wrong-password-here");
    await press(one("button", "Sign in"));
    expect(words()).toContain("That email address and password do not match an Orbit account.");
    await press(one("button", "forgot your password?"));
    expect(words()).not.toContain("do not match an Orbit account");
    expect(all("password")).toEqual([]);
    await press(control("back to sign in"));
    expect(words()).not.toContain("do not match an Orbit account");
    expect(/** @type {HTMLInputElement} */ (one("password", "Password")).value).toBe("");
  });

  it("nothing is sent by pressing the quiet line itself", async () => {
    const served = await door();
    await toAsk();
    expect(served.to(RESET)).toEqual([]);
  });
});

describe("C4: sending", () => {
  it("posts {email} to /api/auth/local/reset, once, as JSON", async () => {
    const served = await door();
    await toAsk();
    await send();
    const calls = served.to(RESET);
    expect(calls.length).toBe(1);
    expect(calls[0].method).toBe("POST");
    expect(Object.keys(calls[0].body)).toEqual(["email"]);
    expect(calls[0].body.email.trim()).toBe(ADDRESS);
    expect(String(/** @type {any} */ (calls[0].init.headers)["content-type"])).toMatch(/application\/json/u);
  });

  it.each([
    ["202 with no body", () => answer(202)],
    ["202 with a body", () => answer(202, { sent: true })],
    ["200", () => answer(200, {})],
  ])("%s shows the Sent card", async (_what, reset) => {
    await door({ reset });
    await toAsk();
    await send();
    one("heading", "Check your email");
    expect(maybe("heading", "Forgot your password?")).toBeNull();
  });

  it.each([
    ["403 csrf_failed", () => answer(403, { error: { code: "csrf_failed", message: "x" } })],
    ["413 request_too_large", () => answer(413, { error: { code: "request_too_large", message: "x" } })],
    ["503 sign_in_unavailable", () => answer(503, { error: { code: "sign_in_unavailable", message: "x" } })],
    ["500 with no body", () => answer(500)],
    ["429 too_many_attempts", () => answer(429, { error: { code: "too_many_attempts", message: "x" } })],
    ["a refused fetch", () => { throw new TypeError("Failed to fetch"); }],
  ])("%s keeps the Ask card and the address, and says exactly the one line", async (_what, reset) => {
    await door({ reset });
    await toAsk();
    await send();
    asked();
    expect(emailField().value).toBe(ADDRESS);
    expect(words()).toContain(FAILED);
    expect(words()).not.toContain("Too many attempts");
    expect(maybe("heading", "Check your email")).toBeNull();
    // and a second try is possible
    expect(/** @type {HTMLButtonElement} */ (one("button", "Send me a link")).disabled).toBe(false);
  });

  it("while the request is in flight Send is disabled and a second press sends nothing more", async () => {
    const held = deferred();
    const served = await door({ reset: () => held.promise });
    await toAsk();
    await send();
    expect(/** @type {HTMLButtonElement} */ (one("button", "Send me a link")).disabled).toBe(true);
    await send();
    expect(served.to(RESET).length).toBe(1);
    held.resolve(answer(202));
    await settle(20);
    one("heading", "Check your email");
  });

  it("the failure line goes when a later try is answered", async () => {
    let calls = 0;
    await door({ reset: () => (++calls === 1 ? answer(503) : answer(202)) });
    await toAsk();
    await send();
    expect(words()).toContain(FAILED);
    await send();
    one("heading", "Check your email");
    expect(words()).not.toContain(FAILED);
  });
});

describe("C5: the Sent card", () => {
  async function sentCard(options = {}, address = ADDRESS) {
    await door(options);
    await toAsk(address);
    await send();
    one("heading", "Check your email");
  }

  it("says the one sentence in a status region, the address bold, then the spam line", async () => {
    await sentCard();
    const [status] = all("status");
    expect(textOf(status)).toBe(sent(ADDRESS));
    const bold = [...status.querySelectorAll("b, strong")];
    expect(bold.map(textOf)).toEqual([ADDRESS]);
    expect(words()).toContain("Nothing yet? Have a look in spam first.");
  });

  it("outer spaces come off the address; its case is kept", async () => {
    await sentCard({}, "  Ann.Example@Example.ORG  ");
    expect(textOf(all("status")[0])).toBe(sent("Ann.Example@Example.ORG"));
  });

  it("without a contact address it says ask your administrator; with one, ask that address", async () => {
    await sentCard();
    expect(words()).toMatch(/still nothing\?\s*ask your administrator/u);
    loader.unmount();
    await sentCard({ avail: availability({ oidc: false, contactAddress: "help@example.org" }) });
    expect(words()).toMatch(/still nothing\?\s*ask help@example\.org/u);
    expect(words()).not.toContain("ask your administrator");
  });

  it("the identity-provider line is there when a provider is offered and not otherwise", async () => {
    await sentCard({ avail: availability({ oidc: true }) });
    one("button", "continue with your identity provider");
    loader.unmount();
    await sentCard({ avail: availability({ oidc: false }) });
    expect(maybe("button", "continue with your identity provider")).toBeNull();
  });

  it("is the same card for every address once the address itself is swapped, however the answer went", async () => {
    const shapes = [];
    for (const address of ["ann.example@example.org", "no.such.person@example.org", "x+tag@sub.example.org"]) {
      await sentCard({}, address);
      const card = /** @type {HTMLElement} */ (one("heading", "Check your email").closest("form, section, div"));
      shapes.push(card.outerHTML.split(address).join("ADDRESS"));
      loader.unmount();
    }
    expect(shapes[1]).toBe(shapes[0]);
    expect(shapes[2]).toBe(shapes[0]);
    expect(shapes[0]).toContain("ADDRESS");
  });

  it("an address that looks like markup is drawn as text", async () => {
    await sentCard({}, "<img src=x onerror=alert(1)>@example.org");
    expect(document.body.querySelector("img[src='x']")).toBeNull();
    expect(textOf(all("status")[0])).toContain("<img src=x onerror=alert(1)>@example.org");
  });
});

describe("C6: back to sign in", () => {
  it("from Sent returns to the sign-in card with the address kept and an empty password", async () => {
    await door();
    await toAsk();
    await send();
    await press(control("back to sign in"));
    one("heading", "Sign in to Orbit");
    expect(emailField().value).toBe(ADDRESS);
    expect(/** @type {HTMLInputElement} */ (one("password", "Password")).value).toBe("");
    one("button", "forgot your password?");
    expect(maybe("heading", "Check your email")).toBeNull();
  });

  it("from Ask returns to the sign-in card with the address as it was edited there", async () => {
    await door();
    await toAsk();
    await type(emailField(), "someone.else@example.org");
    await press(control("back to sign in"));
    one("heading", "Sign in to Orbit");
    expect(emailField().value).toBe("someone.else@example.org");
  });
});

describe("C7: /login?password=forgot", () => {
  it.each([
    ["local-only door", availability({ oidc: false })],
    ["mixed door", availability({ oidc: true })],
  ])("%s opens the Ask card, and the parameter is out of the address bar before the first request, returnTo kept", async (_what, avail) => {
    const served = serve({ avail, answers: { [RESET]: () => answer(202) } });
    await openDoor("/login?password=forgot&returnTo=%2Fhome");
    asked();
    expect(location.search).not.toContain("password");
    expect(new URLSearchParams(location.search).get("returnTo")).toBe("/home");
    expect(served.requests.length).toBeGreaterThan(0);
    for (const request of served.requests) expect(request.addressBar, `${request.path} was asked with the parameter still in the address`).not.toContain("password=forgot");
    expect(emailField().value).toBe("");
  });

  it("a reload of the cleaned address is the plain door", async () => {
    serve({ avail: availability({ oidc: false }) });
    await openDoor("/login?password=forgot");
    loader.unmount();
    serve({ avail: availability({ oidc: false }) });
    await openDoor(`/login${location.search}`);
    one("heading", "Sign in to Orbit");
    expect(maybe("heading", "Forgot your password?")).toBeNull();
  });

  it.each([
    ["passwordReset false", availability({ oidc: false, passwordReset: false })],
    ["passwordReset the string \"true\"", availability({ oidc: false, passwordReset: "true" })],
    ["an unclaimed instance", availability({ claimed: false })],
  ])("%s: the ordinary face shows, not the Ask card", async (_what, avail) => {
    serve({ avail });
    await openDoor("/login?password=forgot");
    expect(maybe("heading", "Forgot your password?")).toBeNull();
    expect(maybe("button", "Send me a link")).toBeNull();
  });

  it("a different value of the parameter is left alone and the plain door shows", async () => {
    serve({ avail: availability({ oidc: false }) });
    await openDoor("/login?password=other");
    expect(maybe("heading", "Forgot your password?")).toBeNull();
    one("heading", "Sign in to Orbit");
  });
});

describe("C8: the address leaves no trace", () => {
  it("not in the page address, storage or the console, through ask, send and back", async () => {
    const spies = ["log", "info", "warn", "error", "debug"].map((name) => vi.spyOn(console, name).mockImplementation(() => {}));
    await door();
    await toAsk();
    await send();
    await press(control("back to sign in"));
    expect(decodeURIComponent(location.href)).not.toContain(ADDRESS);
    expect(location.href).not.toContain("ann");
    expect(JSON.stringify({ ...localStorage })).not.toContain("ann.example");
    expect(JSON.stringify({ ...sessionStorage })).not.toContain("ann.example");
    expect(document.cookie).not.toContain("ann.example");
    for (const spy of spies) expect(JSON.stringify(spy.mock.calls)).not.toContain("ann.example");
    expect(document.title).not.toContain("ann.example");
  });

  it("the address goes in the request body only, never in the request address", async () => {
    const served = await door();
    await toAsk();
    await send();
    for (const request of served.requests) {
      expect(request.path).not.toContain("ann");
      expect(request.search).not.toContain("ann");
    }
  });
});

describe("C9: focus goes to the new card's heading", () => {
  const activeHeading = (name) => {
    const heading = one("heading", name);
    expect(document.activeElement, `focus is on the heading "${name}"`).toBe(heading);
    expect(heading.getAttribute("tabindex"), "a heading that can take focus by script").not.toBeNull();
    return heading;
  };

  it("the first card on load takes no focus", async () => {
    await door();
    expect(document.activeElement === document.body || document.activeElement === null).toBe(true);
  });

  it("pressing the quiet line, Send and back each put focus on the new card's heading, with the ring left open", async () => {
    await door();
    await type(emailField(), ADDRESS);
    await press(one("button", "forgot your password?"));
    activeHeading("Forgot your password?");
    expect(document.body.classList.contains("typing"), "the ring stays open after Ask").toBe(false);
    await send();
    activeHeading("Check your email");
    expect(document.body.classList.contains("typing"), "the ring stays open after Sent").toBe(false);
    await press(control("back to sign in"));
    activeHeading("Sign in to Orbit");
    expect(document.body.classList.contains("typing"), "the ring stays open after back").toBe(false);
  });

  it("the heading shows no focus frame of its own, and Tab goes on from it to the card's first control", async () => {
    await door();
    await toAsk();
    const heading = activeHeading("Forgot your password?");
    expect(heading.getAttribute("tabindex")).toBe("-1");
    expect(heading.matches("input, button, a")).toBe(false);
    // the field is after the heading in the document, so Tab from the heading reaches it
    expect(heading.compareDocumentPosition(emailField()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("focus does not move to the field (which would raise a phone's keyboard)", async () => {
    await door();
    await toAsk();
    expect(document.activeElement).not.toBe(emailField());
  });
});

/** `AbortSignal.timeout` stood in for: each limit asked for, and a handle to run one out without waiting. */
function limits() {
  const asked = [];
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    asked.push({ ms, run: () => controller.abort(new DOMException("The operation timed out.", "TimeoutError")) });
    return controller.signal;
  });
  return asked;
}
/** An answer that never comes, and fails when the request's signal says so. */
const stalls = (/** @type {{ unsignalled: number }} */ seen) => ({ init }) => new Promise((_resolve, reject) => {
  if (!init?.signal) { seen.unsignalled += 1; return; }
  init.signal.addEventListener("abort", () => reject(init.signal.reason));
});

describe("D1: the reset request gives up after the app's own limit", () => {
  it("carries a signal of STAGED_PAGE_TIMEOUT_MS; when it runs out Ask says the one line, keeps the address, and both controls work again", async () => {
    const seen = { unsignalled: 0 };
    await door({ reset: (request) => stalls(seen)(request) });
    await toAsk();
    const timeouts = limits();
    await send();
    expect(seen.unsignalled, "the request carries no timeout signal, so a stall spins for ever").toBe(0);
    expect(timeouts.map(({ ms }) => ms)).toContain(STAGED_PAGE_TIMEOUT_MS);
    expect(/** @type {HTMLButtonElement} */ (control("back to sign in")).disabled, "busy while waiting").toBe(true);
    for (const limit of timeouts) limit.run();
    await settle(20);
    expect(words()).toContain(FAILED);
    one("heading", "Forgot your password?");
    expect(emailField().value).toBe(ADDRESS);
    expect(/** @type {HTMLButtonElement} */ (one("button", "Send me a link")).disabled).toBe(false);
    expect(/** @type {HTMLButtonElement} */ (control("back to sign in")).disabled).toBe(false);
  });
});

describe("D3 (unit): the entry's own history state survives taking a parameter out of the address", () => {
  it.each([
    ["password=forgot", "/login?password=forgot&returnTo=%2Fhome", availability({ oidc: false })],
    ["password=new", "/login?password=new&refusedAt=2026-11-11T21%3A14%3A00.000Z", availability({ oidc: false })],
    ["a claim code in the fragment", "/login#claim=ABCD-EFGH", availability({ claimed: false })],
  ])("%s: replaceState is given history.state, never null", async (_what, url, avail) => {
    const kept = { "sveltekit:history": 3, "sveltekit:navigation": 7 };
    history.replaceState(kept, "", "/before");
    const spy = vi.spyOn(history, "replaceState");
    serve({ avail });
    await openDoor(url);
    const cleaning = spy.mock.calls.filter(([, , to]) => typeof to === "string" && !String(to).includes("password") && !String(to).includes("claim"));
    expect(cleaning.length, "the parameter was taken out of the address").toBeGreaterThan(0);
    for (const [state] of cleaning) expect(state, "the entry's own state was thrown away").not.toBeNull();
  });
});

describe("D4: cases the review found missing", () => {
  it("back to sign in is disabled while a send is in flight, and a press then changes nothing", async () => {
    const held = deferred();
    await door({ reset: () => held.promise });
    await toAsk();
    await send();
    const back = /** @type {HTMLButtonElement} */ (control("back to sign in"));
    expect(back.disabled).toBe(true);
    await press(back);
    asked();
    held.resolve(answer(202));
    await settle(20);
    one("heading", "Check your email");
  });

  describe("on an instance that is still waking", () => {
    afterEach(() => vi.useRealTimers());
    const flush = async (ms = 0) => { for (let turn = 0; turn < 12; turn += 1) await vi.advanceTimersByTimeAsync(ms); };
    /** Opens /login?password=forgot with the first read answered by `first`, later reads by `later`. */
    async function wake(first, later) {
      vi.useFakeTimers();
      let reads = 0;
      serve({ avail: first, answers: { "/api/auth/availability": () => answer(200, ++reads === 1 ? first : later) } });
      /** @type {any} */ (globalThis).happyDOM.setURL("http://localhost/login?password=forgot");
      await loader.mount("lib/flight/SignIn.svelte", {}, { url: "http://localhost/login?password=forgot" });
      await flush();
    }

    it("opens Ask once it is awake, and nothing of the Ask card is shown before", async () => {
      await wake(availability({ oidc: false, phase: "starting" }), availability({ oidc: false }));
      expect(maybe("heading", "Forgot your password?"), "Ask before the instance is awake").toBeNull();
      await flush(4_000);
      asked();
      one("button", "Send me a link");
    });

    it("on a locked one it goes to /maintenance", async () => {
      const replace = vi.spyOn(location, "replace").mockImplementation(() => {});
      await wake(availability({ oidc: false, encryptionKey: "unusable" }), availability({ oidc: false }));
      expect(replace).toHaveBeenCalledWith("/maintenance");
      expect(maybe("heading", "Forgot your password?")).toBeNull();
    });
  });
});
