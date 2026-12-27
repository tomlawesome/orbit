import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import { describe, expect, it } from "vitest";

/**
 * #1405: no route can be added that forgets the encryption-key gate.
 *
 * The gate lives in the `api()` wrapper (src/server/http/wrap.ts, which
 * `read()` and `write()` build on), so a route is covered by being built with
 * one of the three. This is the same idea as ADR-0013's exact file list, not a
 * pattern: every route file either uses the wrapper or is named here, and the
 * ones named here each carry their own reason and, where they can start a
 * session or touch the encrypted data, their own call to `assertKeyUsable()`.
 *
 *  - /api/health is the healthcheck: 200 `maintenance` while locked, by design.
 *  - /api/auth/availability is what the door reads to learn the instance is locked.
 *  - /api/auth/callback is the identity provider's return, not wrapped (it
 *    answers with redirects, and a thrown error would become a JSON body), so
 *    it calls the gate itself, first.
 *  - /api/settings/mail-relay/verify is a link in a mail, also not wrapped for
 *    the same redirect reason; it reads a session and the encrypted sender
 *    addresses, so it calls the gate itself too.
 *
 * `openWhileKeyUnusable` names the three routes that stay open: sign-out, for
 * a member to leave, and the two public reads that tell a page the key is
 * unusable (#1326 slice 6). It appears nowhere else.
 *
 * #1326: the handlers move, area by area, from web/src/routes/api into
 * src/server/http/routes, and the wrapper with them (src/server/http/wrap.ts).
 * Both folders are read for as long as both exist, no route may be in both,
 * and together they must be exactly the literal list in
 * api-route-set-contract.test.mjs, so a route cannot leave this check by moving.
 */

const routesRoot = new URL("../../web/src/routes/api/", import.meta.url).pathname;

/** Every +server.js under the shell's old folder; none, and no folder, once the last has moved. */
function routeFiles(directory) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return routeFiles(path);
    return entry.name === "+server.js" ? [path] : [];
  });
}

const engineRoot = new URL("../../src/server/http/routes/", import.meta.url).pathname;
const engineWrapper = new URL("../../src/server/http/wrap", import.meta.url).pathname;
const engineSource = new URL("../../src/", import.meta.url).pathname;

/** Every module under the engine's routes folder but a test beside one; absent until the first handler moves. */
function engineRouteFiles(directory) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return engineRouteFiles(path);
    return /\.ts$/u.test(entry.name) && !/\.test\.ts$/u.test(entry.name) ? [path] : [];
  });
}

const routes = [
  ...routeFiles(routesRoot).map((file) => ({
    name: relative(routesRoot, file).replace(/\/\+server\.js$/, ""),
    engine: false,
    file,
    source: readFileSync(file, "utf8"),
  })),
  ...engineRouteFiles(engineRoot).map((file) => ({
    name: relative(engineRoot, file).replace(/\.ts$/, ""),
    engine: true,
    file,
    source: readFileSync(file, "utf8"),
  })),
];

/** The literal list of routes, read from the test that holds it: the one copy. */
function expectedRoutes() {
  const contract = readFileSync(new URL("./api-route-set-contract.test.mjs", import.meta.url), "utf8");
  const list = /^const EXPECTED_ROUTES = \[\n([\s\S]*?)^\]\.sort\(\);$/mu.exec(contract)?.[1] ?? "";
  return [...list.matchAll(/^ {2}"\/api\/([^"]+)",$/gmu)].map((match) => match[1]).sort();
}

/** An import of `module` (a path under src/ without its extension) in an engine file, by alias or by relative path. */
function importsFromEngine(source, file, names, module) {
  const imports = source.matchAll(/import\s*\{([^}]*)\}\s*from\s*["']([^"']+)["']/gu);
  return [...imports].some(([, imported, specifier]) => {
    const bare = specifier.replace(/\.[jt]s$/u, "");
    const path = bare.startsWith("@/") ? join(engineSource, bare.slice(2)) : bare.startsWith(".") ? resolve(dirname(file), bare) : null;
    return path === module && imported.split(",").some((one) => names.includes(one.trim().split(/\s+as\s+/u)[0]));
  });
}

const usesWrapper = ({ source, engine, file }) =>
  engine
    ? importsFromEngine(source, file, ["api", "read", "write"], engineWrapper)
    : /import\s*\{[^}]*\b(?:api|read|write)\b[^}]*\}\s*from\s*["']\$lib\/server\/api\.js["']/u.test(source);

const importsTheGate = ({ source, engine, file }) =>
  engine
    ? importsFromEngine(source, file, ["assertKeyUsable"], join(engineSource, "server/key-state"))
    : /from\s*["']orbit\/server\/key-state["']/u.test(source);

const NOT_WRAPPED = ["auth/availability", "auth/callback", "health", "settings/mail-relay/verify"];
const CALLS_THE_GATE_ITSELF = ["auth/callback", "settings/mail-relay/verify"];

describe("every API route is behind the encryption-key gate (#1405)", () => {
  it("finds the routes", () => {
    expect(routes.length).toBeGreaterThan(50);
  });

  it("finds each route once: none is in both folders", () => {
    const names = routes.map((route) => route.name);
    expect(names.filter((name, at) => names.indexOf(name) !== at)).toEqual([]);
  });

  it("finds exactly the routes of the literal list, both folders together", () => {
    const expected = expectedRoutes();
    expect(expected.length, "the list was not read").toBeGreaterThan(50);
    expect(routes.map((route) => route.name).sort()).toEqual(expected);
  });

  it("uses the api wrapper in every route but exactly the four named", () => {
    const unwrapped = routes.filter((route) => !usesWrapper(route)).map((route) => route.name).sort();
    expect(unwrapped).toEqual(NOT_WRAPPED);
  });

  it.each(CALLS_THE_GATE_ITSELF)("calls assertKeyUsable() itself in %s", (name) => {
    const route = routes.find((candidate) => candidate.name === name);
    expect(route, `${name} is not a route`).toBeDefined();
    expect(route.source).toMatch(/\bassertKeyUsable\s*\(/u);
    expect(importsTheGate(route), `${name} does not import assertKeyUsable from the engine's key state`).toBe(true);
  });

  it("lets the callback's gate failure land on the error screen, inside its own try", () => {
    const callback = routes.find((route) => route.name === "auth/callback");
    const tryAt = callback.source.indexOf("try {");
    const gateAt = callback.source.search(/\bassertKeyUsable\s*\(/u);
    expect(tryAt).toBeGreaterThan(-1);
    expect(gateAt).toBeGreaterThan(tryAt);
  });

  it("names openWhileKeyUnusable in exactly three routes: sign-out and the two public reads", () => {
    const using = routes.filter((route) => route.source.includes("openWhileKeyUnusable")).map((route) => route.name).sort();
    expect(using).toEqual(["auth/logout", "instance/state", "maintenance"]);
  });

  it("has the wrapper itself open the gate", () => {
    const shell = new URL("../../web/src/lib/server/api.js", import.meta.url).pathname;
    const engine = existsSync(`${engineWrapper}.ts`);
    const file = engine ? `${engineWrapper}.ts` : shell;
    const wrapper = readFileSync(file, "utf8");
    expect(wrapper).toMatch(/\bassertKeyUsable\s*\(/u);
    expect(wrapper).toContain("openWhileKeyUnusable");
    expect(importsTheGate({ source: wrapper, engine, file })).toBe(true);
  });

  it("has one copy of the wrapper: once it is the engine's, the shell's builds on it (#1326)", () => {
    const shell = new URL("../../web/src/lib/server/api.js", import.meta.url).pathname;
    if (!existsSync(`${engineWrapper}.ts`)) {
      expect(existsSync(shell), "neither wrapper exists").toBe(true);
      return;
    }
    if (!existsSync(shell)) {
      expect(routes.filter((route) => !route.engine).map((route) => route.name), "routes left in web/ with no wrapper").toEqual([]);
      return;
    }
    const source = readFileSync(shell, "utf8");
    expect(source).toMatch(/from\s*["']orbit\/server\/http\/wrap["']/u);
    expect(source, "the shell's wrapper opens the gate itself: a second copy").not.toMatch(/\bassertKeyUsable\s*\(/u);
  });
});
