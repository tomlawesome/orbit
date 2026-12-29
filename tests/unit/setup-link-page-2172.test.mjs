// @vitest-environment happy-dom
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { all, answer, availability, control, loader, maybe, one, press, serve, settle, textOf, type, words } from "../support/sign-in-door-2172.mjs";

/*
 * #2172 step 8, B3 to B5, from the specification alone: the page at
 * /setup/<token>, mounted for real over a stubbed fetch.
 *
 *   B3  A dead link: heading `This link doesn’t work any more`, no fields, no
 *       act button. With `canReset`: quiet lines `send me a new one` (link to
 *       /login?password=forgot) and `sign in` (link to /login). Without:
 *       `Ask your administrator for a new one.` and `sign in`.
 *   B4  A link that dies while the page is open turns the page into the same
 *       dead card; the old line is no longer drawn; `canReset` is read then,
 *       in the browser.
 *   B5  The live form is today's, plus `at least 12 characters` under the
 *       first field, tied to it by `aria-describedby`.
 */
import { STAGED_PAGE_TIMEOUT_MS } from "../../web/src/lib/data/staged-page.js";

const PAGE = "routes/setup/[token]/+page.svelte";
const TOKEN = "fake-link-token-2172";
const SETUP = "/api/auth/local/setup";
const AVAILABILITY = "/api/auth/availability";
const DEAD = "This link doesn’t work any more";
const OLD_LINE = "This link has been used already, or it has expired.";
const PASSWORD = "a-long-enough-password";

beforeAll(() => loader.setup(PAGE));
afterEach(() => {
  loader.unmount();
  vi.unstubAllGlobals();
});
afterAll(() => loader.teardown());

async function open(data, answers = {}) {
  const served = serve({ answers });
  await loader.mount(PAGE, { data: { token: TOKEN, ...data } });
  await settle(10);
  return served;
}

const refused = (code, status = 400) => () => answer(status, { error: { code, message: "x" } });

describe("B3: the dead card", () => {
  it.each([
    ["canReset true", { live: false, canReset: true }],
    ["canReset false", { live: false, canReset: false }],
    ["canReset not given", { live: false }],
  ])("%s: the heading, no field, no act button, and the old line is not drawn", async (_what, data) => {
    await open(data);
    one("heading", DEAD);
    expect(all("textbox")).toEqual([]);
    expect(all("password")).toEqual([]);
    expect(all("button", /continue/iu)).toEqual([]);
    expect(document.body.querySelector("input")).toBeNull();
    expect(words()).not.toContain(OLD_LINE);
  });

  it("with canReset: `send me a new one` goes to /login?password=forgot and `sign in` to /login, and no administrator line", async () => {
    await open({ live: false, canReset: true });
    expect(control("send me a new one").getAttribute("href")).toBe("/login?password=forgot");
    expect(control("sign in").getAttribute("href")).toBe("/login");
    expect(all("link", "send me a new one").length).toBe(1);
    expect(words()).not.toContain("Ask your administrator for a new one.");
  });

  it.each([
    ["canReset false", { live: false, canReset: false }],
    ["canReset not given", { live: false }],
    ["canReset the string \"true\"", { live: false, canReset: "true" }],
  ])("%s: `Ask your administrator for a new one.` and `sign in`, and nothing offers a new link", async (_what, data) => {
    await open(data);
    expect(words()).toContain("Ask your administrator for a new one.");
    expect(control("sign in").getAttribute("href")).toBe("/login");
    expect(maybe("link", "send me a new one")).toBeNull();
    expect(maybe("button", "send me a new one")).toBeNull();
  });

  it("the page asks nothing of the engine just by being drawn dead", async () => {
    const served = await open({ live: false, canReset: true });
    expect(served.requests).toEqual([]);
  });

  it("the token is nowhere on a dead page", async () => {
    await open({ live: false, canReset: true });
    expect(document.body.innerHTML).not.toContain(TOKEN);
    expect(document.head.innerHTML).not.toContain(TOKEN);
  });
});

describe("a live link, or a check that could not be answered, draws the form as today", () => {
  it.each([
    ["live true", { live: true }],
    ["no answer to the check (live not given)", {}],
  ])("%s: two password fields and Continue, and no dead card", async (_what, data) => {
    await open(data);
    one("password", "Password");
    one("password", "Password again");
    one("button", "Continue");
    expect(maybe("heading", DEAD)).toBeNull();
  });
});

describe("B4: a link that dies while the page is open", () => {
  async function fill() {
    await type(one("password", "Password"), PASSWORD);
    await type(one("password", "Password again"), PASSWORD);
    await press(one("button", "Continue"));
  }

  it("setup_token_invalid turns the page into the dead card with a way to ask when the instance can reset", async () => {
    const served = await open({ live: true }, {
      [SETUP]: refused("setup_token_invalid"),
      [AVAILABILITY]: () => answer(200, availability({ passwordReset: true })),
    });
    await fill();
    one("heading", DEAD);
    expect(all("password")).toEqual([]);
    expect(all("button", "Continue")).toEqual([]);
    expect(control("send me a new one").getAttribute("href")).toBe("/login?password=forgot");
    expect(control("sign in").getAttribute("href")).toBe("/login");
    expect(words()).not.toContain(OLD_LINE);
    expect(served.to(AVAILABILITY).length, "canReset is read now, in the browser").toBe(1);
    expect(served.to(AVAILABILITY)[0].method).toBe("GET");
  });

  it.each([
    ["passwordReset false", () => answer(200, availability({ passwordReset: false }))],
    ["passwordReset the string \"true\"", () => answer(200, availability({ passwordReset: "true" }))],
    ["a 503", () => answer(503, { error: { code: "sign_in_unavailable", message: "x" } })],
    ["a 200 nobody can read", () => new Response("<!doctype html>", { status: 200 })],
    ["a refused fetch", () => { throw new TypeError("Failed to fetch"); }],
  ])("when availability gives %s the dead card says to ask the administrator", async (_what, reply) => {
    await open({ live: true }, { [SETUP]: refused("setup_token_invalid"), [AVAILABILITY]: reply });
    await fill();
    one("heading", DEAD);
    expect(words()).toContain("Ask your administrator for a new one.");
    expect(maybe("link", "send me a new one")).toBeNull();
    expect(control("sign in").getAttribute("href")).toBe("/login");
  });

  it.each([
    ["too_many_attempts", 429, "Too many attempts. Try again shortly."],
    ["password_rejected", 400, "That password is too short or too long."],
    ["something unknown", 500, "That didn’t work. Try again."],
  ])("%s is not a dead link: the form stays, with its own line, and availability is not read", async (code, status, line) => {
    const served = await open({ live: true }, { [SETUP]: refused(code, status), [AVAILABILITY]: () => answer(200, availability()) });
    await fill();
    expect(maybe("heading", DEAD)).toBeNull();
    one("password", "Password");
    expect(words()).toContain(line);
    expect(served.to(AVAILABILITY)).toEqual([]);
  });

  it("a refused fetch is not a dead link either", async () => {
    await open({ live: true }, { [SETUP]: () => { throw new TypeError("Failed to fetch"); } });
    await fill();
    expect(maybe("heading", DEAD)).toBeNull();
    one("password", "Password");
  });

  it("the old line is not drawn for a refused link, whatever the form says before", async () => {
    await open({ live: true }, { [SETUP]: refused("setup_token_invalid"), [AVAILABILITY]: () => answer(200, availability()) });
    await fill();
    expect(document.body.innerHTML).not.toContain("used already");
  });
});

describe("B5: the live form, plus the rule line", () => {
  it("`at least 12 characters` stands under the first field and above the second, tied to the first by aria-describedby", async () => {
    await open({ live: true });
    const first = one("password", "Password");
    const second = one("password", "Password again");
    const rule = [...document.body.querySelectorAll("*")].find((node) => node.children.length === 0 && textOf(node) === "at least 12 characters");
    expect(rule, "the rule line, in these words").toBeDefined();
    expect(first.compareDocumentPosition(rule) & Node.DOCUMENT_POSITION_FOLLOWING, "after the first field").toBeTruthy();
    expect(rule.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING, "before the second field").toBeTruthy();
    const described = first.getAttribute("aria-describedby");
    expect(described, "the first field is tied to the line").toBeTruthy();
    expect(described.split(/\s+/u).map((id) => document.getElementById(id)).filter(Boolean)).toContain(rule);
  });

  it("the line says only that, once (the renew card's longer line is not borrowed)", async () => {
    await open({ live: true });
    expect(words().split("at least 12 characters").length - 1).toBe(1);
    expect(words()).not.toContain("not the old one");
  });

  it("Continue posts {token, password} to the setup route and goes straight in (no dead card, no refusal line)", async () => {
    // own-answer: the setup route's own answer to a saved password, not a session read
    const served = await open({ live: true }, { [SETUP]: () => answer(200, { authenticated: true }) });
    await type(one("password", "Password"), PASSWORD);
    await type(one("password", "Password again"), PASSWORD);
    await press(one("button", "Continue"));
    const [call] = served.to(SETUP);
    expect(call.method).toBe("POST");
    expect(call.body).toEqual({ token: TOKEN, password: PASSWORD });
    expect(maybe("heading", DEAD)).toBeNull();
    expect(served.to(AVAILABILITY)).toEqual([]);
  });
});

describe("D2: a link that dies under the page", () => {
  const typed = () => [...document.body.querySelectorAll("input[type=password]")].map((field) => /** @type {HTMLInputElement} */ (field).value);

  it("both passwords are cleared before the availability read begins", async () => {
    /** @type {string[][]} */
    const atTheRead = [];
    await open({ live: true }, {
      [SETUP]: refused("setup_token_invalid"),
      [AVAILABILITY]: async () => { await settle(4); atTheRead.push(typed()); return answer(200, availability({ passwordReset: true })); },
    });
    await type(one("password", "Password"), PASSWORD);
    await type(one("password", "Password again"), PASSWORD);
    await press(one("button", "Continue"));
    expect(atTheRead.length).toBe(1);
    expect(atTheRead[0], "the passwords were still in the fields when the read began").toEqual(["", ""]);
  });

  it("the availability read gives up after STAGED_PAGE_TIMEOUT_MS, counts as cannot mail, and the dead card names the administrator", async () => {
    let unsignalled = 0;
    await open({ live: true }, {
      [SETUP]: refused("setup_token_invalid"),
      [AVAILABILITY]: ({ init }) => new Promise((_resolve, reject) => {
        if (!init?.signal) { unsignalled += 1; return; }
        init.signal.addEventListener("abort", () => reject(init.signal.reason));
      }),
    });
    await type(one("password", "Password"), PASSWORD);
    await type(one("password", "Password again"), PASSWORD);
    const timeouts = [];
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      timeouts.push({ ms, run: () => controller.abort(new DOMException("The operation timed out.", "TimeoutError")) });
      return controller.signal;
    });
    await press(one("button", "Continue"));
    expect(unsignalled, "the read carries no timeout signal, so a stall leaves the card waiting for ever").toBe(0);
    expect(timeouts.map(({ ms }) => ms)).toContain(STAGED_PAGE_TIMEOUT_MS);
    for (const limit of timeouts) limit.run();
    await settle(20);
    one("heading", DEAD);
    expect(words()).toContain("Ask your administrator for a new one.");
    expect(maybe("link", "send me a new one")).toBeNull();
    expect(all("password")).toEqual([]);
  });
});
