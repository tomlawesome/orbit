import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/*
 * #2145: a test takes its session and availability answers from the stored
 * ones (web/src/lib/data/fixtures/sign-in.js, workspace.js), not from a literal
 * of its own. The scan does not cover health answers: no rule tells a health
 * answer's `status: "ready"` from the engine's internal readiness values and
 * the door's input samples without false hits, so those are kept by hand. A test about a broken, missing or late answer keeps its
 * own, with `// own-answer: <reason>` on the line above.
 *
 * What counts as a hand-written answer, line by line:
 *  - a `csrfToken` or `authenticated` key (object literal, or JSON in a string);
 *  - a `configured` key beside `phase`, `claimed` or `methods` on the same line;
 *  - `error: "unauthenticated"`, a signed-out answer the engine never sends.
 * Not matched: `x-csrf-token`, `.csrfToken` read off a response, a function
 * named csrfTokenFor..., a type annotation (`{ csrfToken: string }`), a comment,
 * a change asked of a stored answer (`answerWith(` on the line), and an expectation (`expect(`, `.toEqual(` ... on the line or the one above)
 * about the engine's own route.
 */

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SELF = new Set(["tests/unit/sign-in-answers-2145.test.mjs", "tests/unit/answer-with-2145.test.mjs"]);
const KEY = /(?:^|[^\w.$-])\\?["']?(?:csrfToken|authenticated)\\?["']?\s*:/;
const DOOR = /(?:^|[^\w.$-])\\?["']?configured\\?["']?\s*:/;
const DOOR_BESIDE = /(?:^|[^\w.$-])\\?["']?(?:phase|claimed|methods)\\?["']?\s*:/;
const NOT_SIGNED_IN = /\berror\\?["']?\s*:\s*\\?["']unauthenticated\b/;
const EXPECTATION = /\bexpect\(|\.(?:toEqual|toStrictEqual|toMatchObject|toBe|toHaveBeenCalledWith)\(/;
const TYPE_ONLY = /(?:csrfToken|authenticated)\??\s*:\s*(?:string|boolean)\b/;
const MARKER = /^\s*\/\/\s*own-answer:\s*(\S.*)$/;
const MARKER_EMPTY = /^\s*\/\/\s*own-answer:\s*$/;

/** The hand-written answers in a source text: [{ line, empty }], `empty` when a marker has no reason. */
function handWritten(text) {
  const lines = text.split("\n");
  const found = [];
  lines.forEach((source, index) => {
    if (/^\s*(?:\/\/|\*|\/\*)/.test(source) || /\banswerWith\(/.test(source) || EXPECTATION.test(source) || EXPECTATION.test(lines[index - 1] ?? "")) return;
    const matches = (KEY.test(source) && !TYPE_ONLY.test(source)) || (DOOR.test(source) && DOOR_BESIDE.test(source)) || NOT_SIGNED_IN.test(source);
    if (!matches) return;
    const above = lines[index - 1] ?? "";
    if (MARKER.test(above)) return;
    found.push({ line: index + 1, empty: MARKER_EMPTY.test(above) });
  });
  return found;
}

describe("the scan for hand-written sign-in answers (#2145)", () => {
  const hits = (text) => handWritten(text).map((one) => one.line);

  it("finds a session answer with csrfToken beside user, alone, or as JSON in a string", () => {
    expect(hits('const a = { user: { id: "u1" }, csrfToken: "t" };')).toEqual([1]);
    expect(hits('reply(200, { csrfToken: "token" })')).toEqual([1]);
    expect(hits('new Response(JSON.stringify({ user: {}, csrfToken: "t" }))')).toEqual([1]);
    expect(hits("const body = '{\"csrfToken\":\"t\"}';")).toEqual([1]);
    expect(hits('const body = "{\\"csrfToken\\":\\"t\\"}";')).toEqual([1]);
    expect(hits("{\n  user: {},\n  csrfToken: 'c',\n}")).toEqual([3]);
  });

  it("finds an authenticated literal and an availability answer", () => {
    expect(hits("json({ authenticated: false })")).toEqual([1]);
    expect(hits("const body = '{\"authenticated\":false}';")).toEqual([1]);
    expect(hits('route.fulfill({ status: 401, json: { error: "unauthenticated" } })')).toEqual([1]);
    expect(hits('json({ phase: "running", configured: true })')).toEqual([1]);
    expect(hits("{ configured: true, claimed: false, methods: { local: true } }")).toEqual([1]);
  });

  it("passes an answer with the marker above, and refuses a marker with no reason", () => {
    expect(hits("// own-answer: the session answer arrives late\nreply(200, { csrfToken: 't' })")).toEqual([]);
    expect(handWritten("// own-answer:\nreply(200, { csrfToken: 't' })")).toEqual([{ line: 2, empty: true }]);
    expect(handWritten("// own-answer:   \nreply(200, { csrfToken: 't' })")).toEqual([{ line: 2, empty: true }]);
    expect(hits("// own-answer: a reason\n\nreply(200, { csrfToken: 't' })")).toEqual([3]);
  });

  it("does not match a request header, a response being read, or an expectation about the engine's route", () => {
    expect(hits('headers: { "x-csrf-token": csrf }')).toEqual([]);
    expect(hits("const csrf = csrfTokenForSession(session, config);")).toEqual([]);
    expect(hits("const { csrfToken } = await response.json(); use(body.csrfToken);")).toEqual([]);
    expect(hits('expect(await response.json()).toEqual({ state: "approved", authenticated: true });')).toEqual([]);
    expect(hits("expect(availabilityOf(body)).toEqual({ configured: true, phase: 'running' });")).toEqual([]);
    expect(hits("sendingView = { configured: true, host: 'smtp.example' };")).toEqual([]);
    expect(hits("// reply(200, { csrfToken: 't' })")).toEqual([]);
    expect(hits('json(answerWith(SESSION_FIXTURE, { csrfToken: "t1" }))')).toEqual([]);
    expect(hits("const { csrfToken } = (await r.json()) as { csrfToken: string };")).toEqual([]);
    expect(hits("expect(await response.json()).toEqual({\n  authenticated: false,\n});")).toEqual([]);
  });
});

const SCANNED = ["tests/unit", "web/tests", "tests/e2e"];
const SOURCE = /\.(?:m?[jt]s|[jt]sx)$/;

function sources(directory) {
  return readdirSync(join(ROOT, directory), { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.name === "node_modules") return [];
    if (entry.isDirectory()) return sources(path);
    return SOURCE.test(entry.name) && !SELF.has(path) ? [path] : [];
  });
}

describe("the tests' own sign-in answers (#2145)", () => {
  it("has no hand-written session or availability answer outside the store, unmarked", () => {
    const left = SCANNED.flatMap((directory) => sources(directory)).flatMap((file) =>
      handWritten(readFileSync(join(ROOT, file), "utf8")).map(({ line, empty }) => `${relative(".", file)}:${line}${empty ? " (own-answer with no reason)" : ""}`),
    );
    expect(left, `${left.length} hand-written answers: take them from the store, or mark them "// own-answer: <reason>"`).toEqual([]);
  });
});
