import { registerHooks } from "node:module";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { clearClaimCookie, hasClaimProof, sealClaimProof, setClaimCookie } from "orbit/lib/auth/bootstrap";
import * as authCookies from "orbit/lib/auth/cookies";
import { openLoginTransaction, sealLoginTransaction } from "orbit/lib/auth/crypto";
import { clearStepUpProofCookie, setStepUpProofCookie } from "orbit/lib/auth/recent-auth";
import * as invitationCookies from "orbit/server/invitations/cookie";
import { callRoute } from "../integration/support/request-event";
import { engineHttp } from "../support/engine-http.mjs";

/*
 * #1326, ADR-0035 F: the engine's cookie jar behaves, and is written, as
 * Kit's was. A browser arrives after the upgrade with cookies the old stack
 * wrote, and a test elsewhere may read a Set-Cookie line as text, so both the
 * behaviour and the exact spelling are held here. The reference spelling is
 * tests/integration/support/request-event.ts, measured against Kit's own.
 */
const COLD_IMPORT_TIMEOUT_MS = 30_000;
/** Letters, digits, - and _ only, as every value the engine writes. */
const VALUE = "fake-cookie_VALUE-1";
const configuration = (secureCookies) => ({ secureCookies, sessionTtlSeconds: 604_800, sessionSecret: "0".repeat(64), appUrl: "https://orbit.example" });

let cookieJar;
beforeAll(async () => {
  ({ cookieJar } = await engineHttp("cookies"));
}, COLD_IMPORT_TIMEOUT_MS);

const jar = (cookie) => cookieJar(new Headers(cookie === undefined ? {} : { cookie }));

/** What the reference writes for the same calls. */
async function reference(write) {
  const answer = await callRoute((event) => {
    write(event.cookies);
    return new Response(null);
  }, { url: "http://127.0.0.1:3000/api/x" });
  return answer.headers.getSetCookie();
}

/** Every place the engine writes a cookie. */
const WRITERS = {
  setSessionCookie: (cookies, config) => authCookies.setSessionCookie(cookies, VALUE, config),
  clearSessionCookie: (cookies, config) => authCookies.clearSessionCookie(cookies, config),
  setTransactionCookie: (cookies, config) => authCookies.setTransactionCookie(cookies, `${VALUE}..${VALUE}`, config),
  clearTransactionCookie: (cookies, config) => authCookies.clearTransactionCookie(cookies, config),
  setPendingSignInCookie: (cookies, config) => authCookies.setPendingSignInCookie(cookies, VALUE, config, 600),
  clearPendingSignInCookie: (cookies, config) => authCookies.clearPendingSignInCookie(cookies, config),
  setPasswordChangeCookie: (cookies, config) => authCookies.setPasswordChangeCookie(cookies, VALUE, config, 600),
  clearPasswordChangeCookie: (cookies, config) => authCookies.clearPasswordChangeCookie(cookies, config),
  setStepUpProofCookie: (cookies, config) => setStepUpProofCookie(cookies, VALUE, config),
  clearStepUpProofCookie: (cookies, config) => clearStepUpProofCookie(cookies, config),
  setClaimCookie: (cookies, config) => setClaimCookie(cookies, VALUE, config),
  clearClaimCookie: (cookies, config) => clearClaimCookie(cookies, config),
  setInvitationCookie: (cookies, config) => invitationCookies.setInvitationCookie(cookies, VALUE, config),
  clearInvitationCookie: (cookies, config) => invitationCookies.clearInvitationCookie(cookies, config),
  setInvitedLandingCookie: (cookies, config) => invitationCookies.setInvitedLandingCookie(cookies, config),
};

describe("the lines it writes", () => {
  it.each([
    ["everything", ["n", "v", { path: "/", httpOnly: true, secure: true, sameSite: "lax", maxAge: 600, priority: "high" }],
      "n=v; Max-Age=600; Path=/; HttpOnly; Secure; Priority=High; SameSite=Lax"],
    ["only what is asked for: no defaults of its own", ["n", "v", { path: "/" }], "n=v; Path=/"],
    ["false is not written", ["n", "v", { path: "/", httpOnly: false, secure: false }], "n=v; Path=/"],
    ["a life of nothing", ["n", "", { path: "/", maxAge: 0 }], "n=; Max-Age=0; Path=/"],
    ["a narrower path", ["n", "v", { path: "/api/auth/callback", sameSite: "strict" }], "n=v; Path=/api/auth/callback; SameSite=Strict"],
    ["a value that needs encoding", ["n", "a b;c%é", { path: "/" }], "n=a%20b%3Bc%25%C3%A9; Path=/"],
  ])("%s", (_what, call, line) => {
    const cookies = jar();
    cookies.set(...call);
    expect(cookies.setCookieHeaders()).toEqual([line]);
  });

  it("nothing when nothing was set, whatever the request held", () => {
    expect(jar("a=1; b=2").setCookieHeaders()).toEqual([]);
  });

  it("one line for each cookie, in the order first set", () => {
    const cookies = jar();
    cookies.set("a", "1", { path: "/" });
    cookies.set("b", "2", { path: "/" });
    cookies.set("a", "3", { path: "/", httpOnly: true });
    expect(cookies.setCookieHeaders(), "a second set of the same name and path replaces the first").toEqual(["a=3; Path=/; HttpOnly", "b=2; Path=/"]);
  });

  it("two lines for one name on two paths", () => {
    const cookies = jar();
    cookies.set("a", "1", { path: "/" });
    cookies.set("a", "2", { path: "/api/x" });
    expect(cookies.setCookieHeaders()).toEqual(["a=1; Path=/", "a=2; Path=/api/x"]);
  });

  it("delete writes the empty value with no life", () => {
    const cookies = jar("a=1");
    cookies.delete("a", { path: "/", httpOnly: true });
    expect(cookies.setCookieHeaders()).toEqual(["a=; Max-Age=0; Path=/; HttpOnly"]);
  });

  it("serialize gives the line and sets nothing", () => {
    const cookies = jar();
    expect(cookies.serialize("n", "a b", { path: "/", httpOnly: true, secure: true, sameSite: "lax", maxAge: 5 }))
      .toBe("n=a%20b; Max-Age=5; Path=/; HttpOnly; Secure; SameSite=Lax");
    expect(cookies.setCookieHeaders()).toEqual([]);
    expect(cookies.get("n")).toBeUndefined();
  });
});

describe("the lines for every cookie the engine sets", () => {
  it.each(Object.keys(WRITERS).flatMap((name) => [[name, "https", true], [name, "http", false]]))("%s over %s is the line of today", async (name, _scheme, secure) => {
    const config = configuration(secure);
    const cookies = jar();
    WRITERS[name](cookies, config);
    const lines = cookies.setCookieHeaders();
    expect(lines).toHaveLength(1);
    expect(lines).toEqual(await reference((sink) => WRITERS[name](sink, config)));
  });

  it("the session's, spelled out", () => {
    const cookies = jar();
    authCookies.setSessionCookie(cookies, VALUE, configuration(true));
    expect(cookies.setCookieHeaders()).toEqual([`__Host-orbit-session=${VALUE}; Max-Age=604800; Path=/; HttpOnly; Secure; Priority=High; SameSite=Lax`]);
  });

  it("the landing marker is read as often as asked, and gone once cleared", () => {
    const config = configuration(true);
    const name = invitationCookies.invitedLandingCookieName(config);
    const cookies = jar(`${name}=1`);
    expect(invitationCookies.readInvitedLandingCookie(cookies, config)).toBe(true);
    expect(invitationCookies.readInvitedLandingCookie(cookies, config)).toBe(true);
    expect(cookies.setCookieHeaders()).toEqual([]);
    invitationCookies.clearInvitedLandingCookie(cookies, config);
    expect(invitationCookies.readInvitedLandingCookie(cookies, config)).toBe(false);
    expect(cookies.setCookieHeaders()).toEqual([`${name}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`]);
  });
});

describe("reading", () => {
  it("reads the request's cookies, decoded, and undefined for one that is not there", () => {
    const cookies = jar("a=1; b=a%20b%3Bc; c=x=y;  d = spaced ; e=");
    expect(["a", "b", "c", "d", "e", "f"].map((name) => cookies.get(name))).toEqual(["1", "a b;c", "x=y", "spaced", "", undefined]);
  });

  it("the first cookie of a name wins", () => {
    expect(jar("a=first; a=second").get("a")).toBe("first");
  });

  it("gives the raw value when it cannot be decoded", () => {
    expect(jar("a=%zz").get("a")).toBe("%zz");
  });

  it("is not caught out by a name every object has", () => {
    expect(jar("a=1").get("constructor")).toBeUndefined();
    expect(jar("__proto__=x").get("toString")).toBeUndefined();
  });

  it("reads back what was set earlier in the request, before the request's own", () => {
    const cookies = jar("a=old");
    cookies.set("a", "a b", { path: "/" });
    cookies.set("new", "n", { path: "/" });
    expect(cookies.get("a")).toBe("a b");
    expect(cookies.get("new")).toBe("n");
  });

  it("does not see one that was cleared", () => {
    const cookies = jar("a=1; b=2");
    cookies.delete("a", { path: "/" });
    cookies.set("b", "", { path: "/", maxAge: 0 });
    expect(cookies.get("a")).toBeUndefined();
    expect(cookies.get("b")).toBeUndefined();
    expect(cookies.getAll()).toEqual([]);
  });

  it("getAll lists the request's and the new ones, by name and value", () => {
    const cookies = jar("a=1; b=2%203");
    cookies.set("b", "new", { path: "/" });
    cookies.set("c", "3", { path: "/" });
    expect(cookies.getAll().sort((one, other) => one.name.localeCompare(other.name))).toEqual([
      { name: "a", value: "1" }, { name: "b", value: "new" }, { name: "c", value: "3" },
    ]);
  });

  it("works with no Cookie header at all", () => {
    expect(jar().get("a")).toBeUndefined();
    expect(jar().getAll()).toEqual([]);
  });
});

describe("the short-lived proof cookies are host-bound (#2151 API-R5)", () => {
  const secure = configuration(true);
  const plain = configuration(false);
  const SETTERS = [
    ["the provider sign-in", "oidc", (cookies, config) => authCookies.setTransactionCookie(cookies, VALUE, config), (cookies, config) => authCookies.clearTransactionCookie(cookies, config), 600],
    ["the step-up proof", "step-up", (cookies, config) => setStepUpProofCookie(cookies, VALUE, config), (cookies, config) => clearStepUpProofCookie(cookies, config), 120],
    ["the claim proof", "claim", (cookies, config) => setClaimCookie(cookies, VALUE, config), (cookies, config) => clearClaimCookie(cookies, config), 300],
  ];

  it.each(SETTERS)("%s: on HTTPS, set as __Host-orbit-%s with Path=/, no Domain", async (_what, name, set, _clear, seconds) => {
    const [line] = await reference((cookies) => set(cookies, secure));
    expect(line.split(";")[0]).toBe(`__Host-orbit-${name}=${VALUE}`);
    const parts = line.split("; ");
    expect(parts).toEqual(expect.arrayContaining([`Max-Age=${seconds}`, "Path=/", "HttpOnly", "Secure", "SameSite=Lax"]));
    expect(parts.some((part) => /^domain=/iu.test(part))).toBe(false);
  });

  it.each(SETTERS)("%s: on HTTPS, cleared as __Host-orbit-%s with Path=/ and Max-Age=0", async (_what, name, _set, clear) => {
    const [line] = await reference((cookies) => clear(cookies, secure));
    expect(line).toBe(`__Host-orbit-${name}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`);
  });

  it.each(SETTERS)("%s: on plain HTTP, set as orbit-%s with Path=/ and no Secure", async (_what, name, set, clear, seconds) => {
    const [line] = await reference((cookies) => set(cookies, plain));
    expect(line).toBe(`orbit-${name}=${VALUE}; Max-Age=${seconds}; Path=/; HttpOnly; SameSite=Lax`);
    const [cleared] = await reference((cookies) => clear(cookies, plain));
    expect(cleared).toBe(`orbit-${name}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax`);
  });
});

describe("a browser that comes back after the upgrade, with cookies the old stack wrote", () => {
  const config = configuration(true);
  /** The Cookie header a browser makes of the old stack's Set-Cookie lines. */
  const returning = async (write) => (await reference(write)).map((line) => line.split(";")[0]).join("; ");

  it("its session, pending sign-in and step-up proof are read as they were written", async () => {
    const header = await returning((cookies) => {
      authCookies.setSessionCookie(cookies, VALUE, config);
      authCookies.setPendingSignInCookie(cookies, `${VALUE}-pending`, config, 600);
      setStepUpProofCookie(cookies, `${VALUE}..${VALUE}.${VALUE}`, config);
    });
    const cookies = jar(header);
    expect(cookies.get("__Host-orbit-session")).toBe(VALUE);
    expect(cookies.get("__Host-orbit-pending")).toBe(`${VALUE}-pending`);
    expect(cookies.get("__Host-orbit-step-up")).toBe(`${VALUE}..${VALUE}.${VALUE}`);
  });

  it("a sealed value still opens: the claim, and the sign-in under way", async () => {
    const claim = await sealClaimProof(config);
    const transaction = { state: "s", nonce: "n", codeVerifier: "v", returnTo: "/home" };
    const sealed = await sealLoginTransaction(transaction, config);
    const cookies = jar(await returning((sink) => {
      setClaimCookie(sink, claim, config);
      authCookies.setTransactionCookie(sink, sealed, config);
    }));
    expect(await hasClaimProof(cookies, config)).toBe(true);
    expect(await openLoginTransaction(cookies.get("__Host-orbit-oidc"), config)).toMatchObject(transaction);
  });
});

/*
 * Kit does not encode every value: one made only of characters a cookie may
 * hold is written as it is, + / = and : among them. This runs Kit's own jar
 * beside the engine's, so neither the spelling nor the reading is retyped.
 */
describe("beside Kit's own jar", () => {
  const OPTIONS = { path: "/", httpOnly: true, secure: true, sameSite: "lax", maxAge: 600, priority: "high" };
  const VALUES = ["a+b/c==", "scope:read", "https://orbit.example/home?x=1:2", "+", "/", "=", ":", "a.b-c_d~e", "a b", "a,b", "x;y", 'say "hi"', "back\\slash", "50%", "a%2Fb", "café", "{}", ""];
  let kitCookies;
  beforeAll(async () => {
    vi.stubGlobal("__SVELTEKIT_DEV__", false);
    // The jar imports the app's paths, which exist only in a Kit build.
    const paths = "data:text/javascript,export const base = ''; export const app_dir = '_app';";
    const hooks = registerHooks({
      resolve: (specifier, from, next) => (specifier === "#app/paths" ? { url: paths, format: "module", shortCircuit: true } : next(specifier, from)),
    });
    try {
      kitCookies = await import("../../web/node_modules/@sveltejs/kit/src/runtime/server/cookie.js");
    } finally {
      hooks.deregister();
    }
  }, COLD_IMPORT_TIMEOUT_MS);
  afterAll(() => vi.unstubAllGlobals());

  const kitJar = (cookie) => {
    const url = new URL("https://orbit.example/api/x");
    const { cookies, new_cookies: written, set_trailing_slash: settle } = kitCookies.get_cookies(new Request(url, { headers: cookie === undefined ? {} : { cookie } }), url);
    settle("never");
    return {
      cookies,
      lines: () => {
        const headers = new Headers();
        kitCookies.add_cookies_to_headers(headers, written.values());
        return headers.getSetCookie();
      },
    };
  };
  const pair = (line) => line.split(";")[0];

  it.each(VALUES)("%j has the same header text", (value) => {
    const engine = jar();
    const kit = kitJar();
    engine.set("n", value, OPTIONS);
    kit.cookies.set("n", value, OPTIONS);
    expect(engine.setCookieHeaders()).toEqual(kit.lines());
    expect(engine.serialize("n", value, OPTIONS)).toBe(kit.cookies.serialize("n", value, OPTIONS));
  });

  it.each(VALUES)("%j written by either reads back the same through the other", (value) => {
    const engine = jar();
    const kit = kitJar();
    engine.set("n", value, OPTIONS);
    kit.cookies.set("n", value, OPTIONS);
    expect(jar(pair(kit.lines()[0])).get("n"), "Kit's, by the engine").toBe(value);
    expect(kitJar(pair(engine.setCookieHeaders()[0])).cookies.get("n"), "the engine's, by Kit").toBe(value);
  });

  it("+ / = and : are left as they are", () => {
    const cookies = jar();
    cookies.set("n", "a+b/c=:d", { path: "/" });
    expect(cookies.setCookieHeaders()).toEqual(["n=a+b/c=:d; Path=/"]);
  });

  it("and a Cookie header reads the same, however it was put together", () => {
    for (const header of ["a=1; a=2", "b=%zz", 'c="q"', "d; e=x=y;  f = g ; h=", "i=a+b", ";;", "j", "=k", "constructor=1"]) {
      const byName = (all) => all.map(({ name, value }) => `${name}=${value}`).sort();
      expect(byName(jar(header).getAll()), header).toEqual(byName(kitJar(header).cookies.getAll()));
    }
  });

  it.each(Object.keys(WRITERS))("%s writes the line Kit writes", (name) => {
    const engine = jar();
    const kit = kitJar();
    WRITERS[name](engine, configuration(true));
    WRITERS[name](kit.cookies, configuration(true));
    expect(engine.setCookieHeaders()).toEqual(kit.lines());
  });
});

describe("json()", () => {
  let json;
  beforeAll(async () => {
    ({ json } = await engineHttp("json"));
  }, COLD_IMPORT_TIMEOUT_MS);

  it("sends the type and the length in bytes, not in characters", async () => {
    const answer = json({ name: "café 🪐" });
    const body = await answer.clone().text();
    expect(body).toBe('{"name":"café 🪐"}');
    expect(answer.status).toBe(200);
    expect(answer.headers.get("content-type")).toBe("application/json");
    expect(answer.headers.get("content-length")).toBe(String(Buffer.byteLength(body)));
    expect(Buffer.byteLength(body)).toBeGreaterThan(body.length);
  });

  it("keeps the status and headers it is given, and does not change the caller's", async () => {
    const init = { status: 201, headers: { "cache-control": "no-store", "content-type": "application/problem+json" } };
    const answer = json([], init);
    expect(answer.status).toBe(201);
    expect(answer.headers.get("cache-control")).toBe("no-store");
    expect(answer.headers.get("content-type")).toBe("application/problem+json");
    expect(answer.headers.get("content-length")).toBe("2");
    expect(init).toEqual({ status: 201, headers: { "cache-control": "no-store", "content-type": "application/problem+json" } });
  });

  it("takes a Headers object too", () => {
    expect(json(null, { headers: new Headers({ "x-a": "1" }) }).headers.get("x-a")).toBe("1");
  });
});
