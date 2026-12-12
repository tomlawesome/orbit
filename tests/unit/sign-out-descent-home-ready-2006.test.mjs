import { readFileSync, existsSync } from "node:fs";

import { describe, expect, it } from "vitest";

/**
 * #2006: the sign-out descent's home test must wait for home's readiness
 * inside its 150 s climb wait, not inside the static-page helper's 15 s
 * action limit (owner decision 136a). The spec runs only on the rig, so this
 * is a source-level guard, in the manner of e2e-no-hardcoded-origin.test.mjs.
 */

const root = new URL("../../", import.meta.url).pathname;
const spec = readFileSync(`${root}web/tests/rig/sign-out-descent.spec.js`, "utf8");

/* Isolating the home-menu test's body: find the text `sign out from home's
   menu reaches the dusk`, take the first `async (` after it, and from the `{`
   that follows its `=>` count braces to the matching `}`. Counting braces (not
   lines or indentation) survives reformatting; string and template literals
   in the body are skipped so a brace inside a message cannot unbalance it. */
function homeMenuBody() {
  const title = spec.indexOf("sign out from home's menu reaches the dusk");
  if (title < 0) throw new Error("home-menu test title not found");
  const arrow = spec.indexOf("=>", title);
  const open = spec.indexOf("{", arrow);
  let depth = 0;
  for (let i = open; i < spec.length; i++) {
    const c = spec[i];
    if (c === '"' || c === "'" || c === "`") {
      for (i++; i < spec.length && spec[i] !== c; i++) if (spec[i] === "\\") i++;
      continue;
    }
    if (c === "/" && spec[i + 1] === "*") { i = spec.indexOf("*/", i) + 1; continue; }
    if (c === "/" && spec[i + 1] === "/") { i = spec.indexOf("\n", i); continue; }
    if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return spec.slice(open, i + 1);
  }
  throw new Error("home-menu test body not closed");
}

const body = homeMenuBody();

/* #2039: the spec names its limits (`const LAUNCH_ENDS_MS = 150_000;`) and
   waits through clock-support's waitFor(page, fn, arg, { timeout, pace }); a
   limit is read as a number or as a named constant resolved to its number. */
const CONSTANTS = Object.fromEntries(
  [...spec.matchAll(/^const ([A-Z_]+) = ([\d_]+);/gm)].map((m) => [m[1], Number(m[2].replaceAll("_", ""))]),
);
/** @param {string} v a number literal or a constant's name */
const limitOf = (v) => (/^[\d_]+$/.test(v) ? Number(v.replaceAll("_", "")) : CONSTANTS[v]);
const WAIT_CALL = /\b(?:waitForFunction|waitFor)\(/g;
/* One wait call's text: from its opening to the `timeout: X` that closes its options. */
function waitCalls(text) {
  return [...text.matchAll(WAIT_CALL)].map((m) => {
    const rest = text.slice(m.index, m.index + 700);
    const end = rest.search(/timeout:\s*[\w]+/);
    const t = end < 0 ? null : rest.slice(end).match(/timeout:\s*(\w+)/)[1];
    return { index: m.index, call: end < 0 ? rest : rest.slice(0, end + 40), limit: t === null ? null : limitOf(t) };
  });
}
const launchingWaits = (text) => waitCalls(text).filter((w) => /homeReady\s*===\s*["']true["']/.test(w.call) && /launching/.test(w.call));

/* The spec's limits as named constants. Before #2039 they were literals at
   each use (120_000 and 240_000 for setTimeout, 150_000, 60_000 and six
   30_000 for timeout:), read from dev (0305c6512); the sweep names them and
   adds JOURNEY_MS (45_000, faked page time), so the values are pinned here. */
const LIMITS_TODAY = {
  SIGN_OUT_WORLD_TEST_MS: 240_000, SIGN_OUT_TEST_MS: 120_000, DESCENT_PLAYS_MS: 60_000,
  SIGN_OUT_SETTLES_MS: 30_000, LAUNCH_ENDS_MS: 150_000, JOURNEY_MS: 45_000,
};

describe("sign-out descent waits for home's readiness (#2006)", () => {
  it("the home-menu test does not reach home through signedIn(\"/home\"", () => {
    expect(body).not.toMatch(/signedIn\(\s*["'`]\/home/);
  });

  it("the home-menu test loads home with page.goto on a /home path", () => {
    expect(body).toMatch(/page\.goto\(\s*["'`]\/home/);
  });

  it("one wait (waitFor or waitForFunction) awaits homeReady and no launching, with the 150 s limit, between goto and openMenu", () => {
    const ready = launchingWaits(body);
    expect(ready).toHaveLength(1);
    expect(ready[0].limit).toBe(150_000);
    const at = ready[0].index;
    const goto = body.search(/page\.goto\(/);
    const menu = body.indexOf("openMenu(");
    expect(goto).toBeGreaterThanOrEqual(0);
    expect(at).toBeGreaterThan(goto);
    expect(menu).toBeGreaterThan(at);
  });

  it("the spec's timeout values are unchanged: named constants hold the numbers, and every limit resolves to one", () => {
    const { PACE, ...limits } = CONSTANTS; // PACE is the poll step, not a limit
    expect(PACE).toBe(50);
    expect(limits).toEqual(LIMITS_TODAY);
    const used = [...spec.matchAll(/timeout:\s*(\w+)|setTimeout\(\s*(\w+)/g)].map((m) => m[1] ?? m[2]);
    expect(used.length).toBeGreaterThan(0);
    for (const u of used) expect(Object.keys(LIMITS_TODAY), `limit ${u} is not a named constant`).toContain(u);
  });

  it("the settings test still uses signedIn(\"/settings\", \"any-dialect\")", () => {
    expect(spec).toMatch(/signedIn\(\s*["']\/settings["']\s*,\s*["']any-dialect["']\s*\)/);
  });

  it("the Playwright config keeps actionTimeout at 15 s", () => {
    const path = ["web/tests/playwright.config.js", "web/playwright.config.js"].map((p) => root + p).find(existsSync);
    const config = readFileSync(path, "utf8");
    expect(config).toMatch(/const RIG_EXPECT_MS = 15_000;/);
    expect(config).toMatch(/actionTimeout:\s*RIG_EXPECT_MS\b/);
  });
});

/* The forced world is drawn under a software renderer; it draws at half
   pixel ratio so it finishes inside the climb wait. The override lives in
   forceWorld's init script only. */
const fwStart = spec.indexOf("async function forceWorld(");
const fwEnd = spec.indexOf("\n}\n", fwStart);
const forceWorldBody = fwStart < 0 || fwEnd < 0 ? "" : spec.slice(fwStart, fwEnd + 3);
const outsideForceWorld = forceWorldBody ? spec.replace(forceWorldBody, "") : spec;

describe("the forced world draws at half pixel ratio, limits unchanged (#2006)", () => {
  it("forceWorld is found in the spec", () => {
    expect(forceWorldBody).toMatch(/addInitScript/);
  });

  it("forceWorld's init script defines devicePixelRatio as 0.5", () => {
    expect(forceWorldBody).toMatch(
      /Object\.defineProperty\(\s*(?:window|globalThis|self)\s*,\s*["'`]devicePixelRatio["'`][\s\S]*?\b0?\.5\b/,
    );
  });

  it("the override appears nowhere outside forceWorld, and there is no deviceScaleFactor", () => {
    expect(outsideForceWorld).not.toMatch(/devicePixelRatio/);
    expect(spec).not.toMatch(/deviceScaleFactor/);
  });

  it("exactly one 150_000 wait on launching, and setTimeout(240_000) stays", () => {
    const waits = launchingWaits(spec).filter((w) => w.limit === 150_000);
    expect(waits).toHaveLength(1);
    expect([...spec.matchAll(/150_000/g)]).toHaveLength(1);
    expect(spec).toMatch(/test\.setTimeout\(SIGN_OUT_WORLD_TEST_MS\)/);
    expect(CONSTANTS.SIGN_OUT_WORLD_TEST_MS).toBe(240_000);
  });

  it("the three viewport sizes are unchanged", () => {
    expect(spec).toMatch(/label:\s*"phone-narrow",\s*width:\s*400,\s*height:\s*860/);
    expect(spec).toMatch(/label:\s*"narrow desk",\s*width:\s*960,\s*height:\s*760/);
    expect(spec).toMatch(/label:\s*"wide desk",\s*width:\s*1280,\s*height:\s*800/);
  });
});
