import { inspect } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

import { answerWith } from "../../web/src/lib/data/answer-with.js";
import { AVAILABILITY_FIXTURES } from "../../web/src/lib/data/fixtures/sign-in.js";
import { FAILURES, asked, linesAsked, withEngine } from "../support/shell-fetch.mjs";

/*
 * #2172 step 8, B1 and B2, from the specification alone: the load of
 * /setup/<token> asks the engine whether the link is live and, for a dead
 * link only, whether a new one can be asked for by mail. Every answer is
 * planted, so nothing of the engine is loaded or mocked here.
 *
 *   B1  The load posts the token to /api/auth/local/setup/view and hands the
 *       page `live`. Only a clear `live: false` shows the dead card; when the
 *       check cannot be answered the form is drawn as today.
 *   B2  Only for a dead link the load also reads /api/auth/availability and
 *       hands over `canReset`: true only when `methods.passwordReset` is true;
 *       unreadable is false.
 */
const FILE = new URL("../../web/src/routes/setup/[token]/+page.server.js", import.meta.url);
const TOKEN = "fake-link-token-2172";
const VIEW = "/api/auth/local/setup/view";
const AVAILABILITY = "/api/auth/availability";
const says = (body, status = 200) => () => Response.json(body, { status });
const methods = (more) => answerWith(AVAILABILITY_FIXTURES.local, { methods: { ...AVAILABILITY_FIXTURES.local.methods, ...more } });

function eventFor(answers) {
  const url = new URL(`/setup/${TOKEN}`, "http://orbit.invalid");
  return withEngine({
    url,
    locals: {},
    params: { token: TOKEN },
    route: { id: null },
    request: new Request(url),
    cookies: { get: () => undefined, set: vi.fn(), delete: vi.fn() },
    setHeaders: vi.fn(),
    depends: () => {},
    parent: async () => ({}),
  }, answers);
}

/** What the load does: `{ data }`, or `{ error }` for the error page. */
async function visit(answers) {
  const event = eventFor(answers);
  // chunk-inputs: web/src/routes/setup/**
  const { load } = await import(/* @vite-ignore */ FILE.href);
  try {
    return { event, data: await load(event) };
  } catch (error) {
    return { event, error };
  }
}

afterEach(() => vi.unstubAllGlobals());

describe("B1: the link's own check", () => {
  it("posts the token, alone, in a JSON body to the view route", async () => {
    const { event, data } = await visit({ [VIEW]: says({ live: true }) });
    expect(data).toBeDefined();
    const [first] = asked(event);
    expect(first.line).toBe(`POST ${VIEW}`);
    expect(JSON.parse(first.body)).toEqual({ token: TOKEN });
    expect(first.request.headers.get("content-type")).toMatch(/application\/json/u);
  });

  it("a live link: the page gets the token and live true, and nothing else is asked", async () => {
    const { event, data } = await visit({ [VIEW]: says({ live: true }), [AVAILABILITY]: says(methods({ passwordReset: true })) });
    expect(data).toMatchObject({ token: TOKEN, live: true });
    expect(linesAsked(event)).toEqual([`POST ${VIEW}`]);
    expect(data.canReset, "canReset is for a dead link only").not.toBe(true);
  });

  it("a dead link: the page gets live false, and the availability is read second", async () => {
    const { event, data } = await visit({ [VIEW]: says({ live: false }), [AVAILABILITY]: says(methods({ passwordReset: true })) });
    expect(data).toMatchObject({ token: TOKEN, live: false });
    expect(linesAsked(event)).toEqual([`POST ${VIEW}`, `GET ${AVAILABILITY}`]);
  });

  it.each(FAILURES)("when the check %s the form is drawn (no error page), live is not false, and availability is not read", async (_how, fail) => {
    const { event, data, error } = await visit({ [VIEW]: fail, [AVAILABILITY]: says(methods({ passwordReset: true })) });
    expect(error, "the load must not throw").toBeUndefined();
    expect(data.token).toBe(TOKEN);
    expect(data.live).not.toBe(false);
    expect(linesAsked(event)).toEqual([`POST ${VIEW}`]);
  });

  it.each([
    ["a 404", says({ error: { code: "not_found" } }, 404)],
    ["a 429", says({ error: { code: "too_many_attempts" } }, 429)],
    ["a 503", says({ error: { code: "sign_in_unavailable" } }, 503)],
    ["a 200 with no live in it", says({})],
    ["a 200 with live as the string \"false\"", says({ live: "false" })],
    ["a 200 with live as 0", says({ live: 0 })],
    ["a 200 with live null", says({ live: null })],
    ["a 200 that is null", says(null)],
  ])("%s is no answer: the form is drawn, not the dead card", async (_what, reply) => {
    const { data, error } = await visit({ [VIEW]: reply });
    expect(error).toBeUndefined();
    expect(data.live).not.toBe(false);
  });

  it("nothing the load gives or any error it could give carries the engine's private text", async () => {
    for (const [, fail] of FAILURES) {
      const { data, error } = await visit({ [VIEW]: fail });
      expect(inspect({ data, error }, { depth: 10, showHidden: true })).not.toContain("database.invalid");
    }
  });

  it("is still dynamic: never prerendered", async () => {
    // chunk-inputs: web/src/routes/setup/**
    const module = await import(/* @vite-ignore */ FILE.href);
    expect(module.ssr).toBe(true);
    expect(module.prerender).toBe(false);
  });
});

describe("B2: canReset, for a dead link only", () => {
  const dead = (availability) => visit({ [VIEW]: says({ live: false }), [AVAILABILITY]: availability });

  it.each([
    ["passwordReset true", true, says(methods({ passwordReset: true }))],
    ["passwordReset false", false, says(methods({ passwordReset: false }))],
    ["passwordReset the string \"true\"", false, says(methods({ passwordReset: "true" }))],
    ["passwordReset 1", false, says(methods({ passwordReset: 1 }))],
    ["passwordReset null", false, says(methods({ passwordReset: null }))],
    ["passwordReset missing", false, says(methods({}))],
    // own-answer: an availability answer with no methods in it, which the engine never sends
    ["no methods at all", false, says({ configured: true, claimed: true })],
    // own-answer: methods that are not an object, which the engine never sends
    ["methods that are not an object", false, says({ configured: true, claimed: true, methods: "yes" })],
    ["an answer that is null", false, says(null)],
  ])("%s gives canReset exactly %s", async (_what, expected, availability) => {
    const { data } = await dead(availability);
    expect(data.live).toBe(false);
    expect(data.canReset).toBe(expected);
  });

  it.each(FAILURES)("an availability read that %s gives canReset false, and the dead link is still shown as dead", async (_how, fail) => {
    const { data, error } = await dead(fail);
    expect(error, "the load must not throw").toBeUndefined();
    expect(data).toMatchObject({ token: TOKEN, live: false, canReset: false });
  });

  it("a 503 or a 404 from availability gives canReset false", async () => {
    for (const status of [503, 404]) {
      const { data } = await dead(says({ error: { code: "x" } }, status));
      expect(data.canReset).toBe(false);
    }
  });

  it("the availability read carries the token nowhere: not the address, a header or the body", async () => {
    const { event } = await dead(says(methods({ passwordReset: true })));
    const read = asked(event).find((one) => one.line === `GET ${AVAILABILITY}`);
    expect(read.request.url).not.toContain(TOKEN);
    expect(JSON.stringify([...read.request.headers])).not.toContain(TOKEN);
    expect(read.body ?? "").not.toContain(TOKEN);
  });
});
