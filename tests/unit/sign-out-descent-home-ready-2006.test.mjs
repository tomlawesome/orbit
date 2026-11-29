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

/* Today's numeric timeouts in the spec, read from dev (0305c6512). */
const TIMEOUTS_TODAY = [
  "setTimeout(120_000", "setTimeout(240_000",
  "timeout: 150_000", "timeout: 30_000", "timeout: 30_000", "timeout: 30_000",
  "timeout: 30_000", "timeout: 30_000", "timeout: 30_000", "timeout: 60_000",
].sort();

describe("sign-out descent waits for home's readiness (#2006)", () => {
  it("the home-menu test does not reach home through signedIn(\"/home\"", () => {
    expect(body).not.toMatch(/signedIn\(\s*["'`]\/home/);
  });

  it("the home-menu test loads home with page.goto on a /home path", () => {
    expect(body).toMatch(/page\.goto\(\s*["'`]\/home/);
  });

  it("one waitForFunction awaits homeReady and no launching, with the 150 s limit, between goto and openMenu", () => {
    const waits = [...body.matchAll(/waitForFunction\(/g)];
    const ready = waits.filter((m) => {
      const rest = body.slice(m.index, m.index + 600);
      const end = rest.search(/timeout:\s*[\d_]+\s*\}\s*\)/);
      const call = end < 0 ? rest : rest.slice(0, end + 40);
      return /homeReady\s*===\s*["']true["']/.test(call) && /launching/.test(call);
    });
    expect(ready).toHaveLength(1);
    const at = ready[0].index;
    expect(body.slice(at, at + 600)).toMatch(/timeout:\s*150_000\b/);
    const goto = body.search(/page\.goto\(/);
    const menu = body.indexOf("openMenu(");
    expect(goto).toBeGreaterThanOrEqual(0);
    expect(at).toBeGreaterThan(goto);
    expect(menu).toBeGreaterThan(at);
  });

  it("the spec's numeric timeout literals are unchanged", () => {
    const found = [...spec.matchAll(/timeout:\s*[\d_]+|setTimeout\(\s*[\d_]+/g)]
      .map((m) => m[0].replace(/\s+/g, " ").replace("( ", "("))
      .sort();
    expect(found).toEqual(TIMEOUTS_TODAY);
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
