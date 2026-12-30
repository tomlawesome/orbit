import { inspect } from "node:util";
import { readFileSync, readdirSync } from "node:fs";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CSRF, FAILURES, asked, isRedirect, linesAsked, withEngine } from "../support/shell-fetch.mjs";
import { SESSION_FIXTURE } from "../../web/src/lib/data/fixtures/workspace.js";
import { answerWith } from "../../web/src/lib/data/answer-with.js";
import { SIGNED_OUT_FIXTURE } from "../../web/src/lib/data/fixtures/sign-in.js";

/*
 * #1326 slice 6b, part 2: each page load asks the engine over its API. Every
 * answer is planted, so nothing of the engine is loaded or mocked here.
 */
const ROUTES = new URL("../../web/src/routes/", import.meta.url);
const TOKEN = "fake-link-token-1326";
const ME = answerWith(SESSION_FIXTURE, { user: { id: "user-1", displayName: "Ned Harlow", isInstanceAdmin: false }, activeHouseholdId: "household-1", csrfToken: CSRF });
const SESSION = "/api/auth/session";
const REDEEM = "/api/invitations/redeem";
const BEGIN = "/api/invitations/begin";
const VIEW = "/api/auth/approve/view";
const SENDERS = "/api/settings/mail-relay/senders";
const NOTICE = "/api/maintenance";
const says = (body, status = 200) => () => Response.json(body, { status });
const signedOut = says(SIGNED_OUT_FIXTURE, 401);

function eventFor(path, answers = {}, locals = {}) {
  const url = new URL(path, "http://orbit.invalid");
  return withEngine({
    url,
    locals,
    params: { token: TOKEN },
    route: { id: null },
    request: new Request(url),
    cookies: { get: () => undefined, set: vi.fn(), delete: vi.fn() },
    setHeaders: vi.fn(),
    depends: () => {},
    parent: async () => ({}),
  }, answers);
}

async function loadOf(file) {
  // chunk-inputs: web/src/routes/**
  return (await import(/* @vite-ignore */ new URL(file, ROUTES).href)).load;
}

/** What a load does: `{ data }`, `{ to }` for a redirect, or `{ error }` for the error page. */
async function run(file, event) {
  try {
    return { data: await (await loadOf(file))(event) };
  } catch (thrown) {
    return isRedirect(thrown) ? { to: `${thrown.status} ${thrown.location}` } : { error: thrown };
  }
}

/** The error page, and an error that gives nothing away to whatever logs it. */
function expectErrorPage(outcome) {
  expect(outcome).toHaveProperty("error");
  const said = inspect(outcome.error, { depth: 10, showHidden: true });
  expect(said).not.toContain(TOKEN);
  expect(said).not.toContain("orbit.invalid");
  expect(said).not.toContain(CSRF);
}

beforeEach(() => vi.stubEnv("ORBIT_FIXTURES", ""));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.doUnmock("$app/env");
  vi.resetModules();
});

describe("the invitation link", () => {
  const FILE = "invite/[token]/+page.server.js";
  const visit = async (answers) => {
    const event = eventFor(`/invite/${TOKEN}`, answers);
    return { event, outcome: await run(FILE, event) };
  };
  const answer = (state) => says({ state, inviterName: "Asha Vale" });
  const drawn = (state) => ({ data: { state, inviterName: "Asha Vale" } });
  const [asksSession, redeems, begins] = [`GET ${SESSION}`, `POST ${REDEEM}`, `POST ${BEGIN}`];

  it.each([
    ["signed in, joined", { [SESSION]: says(ME), [REDEEM]: answer("joined") }, { to: "303 /" }, [asksSession, redeems]],
    ["signed in, already a member", { [SESSION]: says(ME), [REDEEM]: answer("already_member") }, { to: "303 /" }, [asksSession, redeems]],
    ["signed in, somebody else's", { [SESSION]: says(ME), [REDEEM]: answer("mismatch") }, drawn("mismatch"), [asksSession, redeems]],
    ["signed in, unknown", { [SESSION]: says(ME), [REDEEM]: answer("unknown") }, drawn("unknown"), [asksSession, redeems]],
    ["signed out, open", { [SESSION]: signedOut, [BEGIN]: answer("open") }, { to: "303 /api/auth/login" }, [asksSession, begins]],
    ["signed out, unknown", { [SESSION]: signedOut, [BEGIN]: answer("unknown") }, drawn("unknown"), [asksSession, begins]],
    ["signed out in between, open", { [SESSION]: says(ME), [REDEEM]: signedOut, [BEGIN]: answer("open") }, { to: "303 /api/auth/login" }, [asksSession, redeems, begins]],
  ])("%s", async (_name, answers, expected, lines) => {
    const { event, outcome } = await visit(answers);
    expect(outcome).toEqual(expected);
    expect(linesAsked(event)).toEqual(lines);
    for (const { line, request, body } of asked(event).slice(1)) {
      expect(JSON.parse(body)).toEqual({ token: TOKEN });
      expect(request.headers.get("x-csrf-token")).toBe(line === redeems ? CSRF : null);
    }
  });

  describe.each([...FAILURES, ["is refused with a 403", says({ error: { code: "csrf" } }, 403)]])("one call %s: the error page", (_how, fail) => {
    it.each([
      [SESSION, { [SESSION]: fail }],
      [REDEEM, { [SESSION]: says(ME), [REDEEM]: fail }],
      [BEGIN, { [SESSION]: signedOut, [BEGIN]: fail }],
    ])("%s", async (path, answers) => {
      const { event, outcome } = await visit(answers);
      expectErrorPage(outcome);
      expect(linesAsked(event)).toContainEqual(expect.stringContaining(path));
    });
  });
});

describe("the approval link", () => {
  const visit = (answer) => {
    const event = eventFor(`/approve/${TOKEN}`, { [VIEW]: answer });
    return run("approve/[token]/+page.server.js", event).then((outcome) => ({ event, outcome }));
  };

  it.each([
    [{ instance: "orbit.invalid", device: "Firefox", where: "203.0.113.9", requestedAt: "24 December 2026, 07:30 UTC", expiresAt: "24 December 2026, 07:45 UTC", state: "pending" }],
    [null],
  ])("draws %j", async (request) => {
    const { event, outcome } = await visit(says({ request }));
    expect(outcome).toEqual({ data: { token: TOKEN, request } });
    expect(linesAsked(event)).toEqual([`POST ${VIEW}`]);
    expect(JSON.parse(asked(event)[0].body)).toEqual({ token: TOKEN });
  });

  it.each(FAILURES)("is the error page when its call %s", async (_how, fail) => {
    const { event, outcome } = await visit(fail);
    expectErrorPage(outcome);
    expect(linesAsked(event)).toHaveLength(1);
  });
});

describe("the maintenance screen", () => {
  const entries = [{ id: "u-2", kind: "update", body: "Nearly there.", publishedAt: "2026-12-24T07:00:00.000Z" }];
  const visit = async (answer) => {
    const event = eventFor("/maintenance", { [NOTICE]: answer });
    return { event, outcome: await run("maintenance/+page.server.js", event) };
  };

  it.each([
    ["none", { kind: "none" }, { to: "303 /" }],
    ["key", { kind: "key", contactAddress: "help@example.test" }, { data: { maintenance: { kind: "key", entries: [], expectedEndAt: null, contactAddress: "help@example.test" } } }],
    ["window", { kind: "window", entries, expectedEndAt: "2026-12-24T09:00:00.000Z" }, { data: { maintenance: { kind: "window", entries, expectedEndAt: "2026-12-24T09:00:00.000Z", contactAddress: null } } }],
  ])("%s", async (_name, notice, expected) => {
    const { event, outcome } = await visit(says(notice));
    expect(outcome).toEqual(expected);
    expect(linesAsked(event)).toEqual([`GET ${NOTICE}`]);
    if (outcome.data) expect(event.setHeaders).toHaveBeenCalledWith({ "cache-control": "no-store" });
  });

  it("is the key screen, not a way home, when the hook asked for it and no state was read", async () => {
    const event = Object.assign(eventFor("/maintenance", { [NOTICE]: says({ kind: "none" }) }), { isSubRequest: true });
    expect(await run("maintenance/+page.server.js", event)).toEqual({ data: { maintenance: { kind: "key", entries: [], expectedEndAt: null, contactAddress: null } } });
  });

  it.each(FAILURES)("is the error page when its call %s", async (_how, fail) => {
    const { event, outcome } = await visit(fail);
    expectErrorPage(outcome);
    expect(linesAsked(event)).toHaveLength(1);
  });
});

describe("the mail check's landing", () => {
  const invalid = { data: { state: "invalid", address: null, released: 0, displayName: "Ned Harlow" } };
  const row = { id: "row-1", address: "ned@example.test", verified: true };
  const visit = async (search, answer, locals = { session: ME }) => {
    const event = eventFor(`/settings/mail/checked${search}`, { [SENDERS]: answer }, locals);
    return { event, outcome: await run("settings/mail/checked/+page.server.js", event) };
  };

  it.each([
    ["its own checked row", says({ senders: [row] }), { data: { state: "checked", address: "ned@example.test", released: 2, displayName: "Ned Harlow" } }],
    ["a row that is not checked", says({ senders: [{ ...row, verified: false }] }), invalid],
    ["a session that ended meanwhile", signedOut, invalid],
  ])("%s", async (_name, answer, expected) => {
    const { event, outcome } = await visit("?id=row-1&released=2", answer);
    expect(outcome).toEqual(expected);
    expect(linesAsked(event)).toEqual([`GET ${SENDERS}`]);
  });

  it.each([["no id", "?released=2", { session: ME }, "Ned Harlow"], ["no session", "?id=row-1", {}, ""]])("asks nothing with %s", async (_name, search, locals, displayName) => {
    const { event, outcome } = await visit(search, says({ senders: [row] }), locals);
    expect(outcome).toEqual({ data: { ...invalid.data, displayName } });
    expect(linesAsked(event)).toEqual([]);
  });

  it.each(FAILURES)("is the error page when its call %s", async (_how, fail) => {
    const { event, outcome } = await visit("?id=row-1", fail);
    expectErrorPage(outcome);
    expect(linesAsked(event)).toHaveLength(1);
  });
});

describe("the layout, where the hook read no state", () => {
  const STATE = "/api/instance/state";
  const visit = async (answer) => {
    const event = eventFor("/nobody-serves-this", { [STATE]: answer });
    return { event, outcome: await run("+layout.server.js", event) };
  };
  const data = (documentReading, fixtures = false) => ({ data: { fixtures, documentReading, signedIn: false, isAdmin: false } });
  const reading = says({ key: "usable", maintenance: { active: false, expectedEndAt: null }, documentReading: true });

  it("asks the route", async () => {
    const { event, outcome } = await visit(reading);
    expect(outcome).toEqual(data(true));
    expect(linesAsked(event)).toEqual([`GET ${STATE}`]);
  });

  it.each(FAILURES)("says no when the call %s", async (_how, fail) => {
    vi.stubEnv("TIKA_URL", "http://tika.invalid:9998");
    const { event, outcome } = await visit(fail);
    expect(outcome).toEqual(data(false));
    expect(linesAsked(event)).toHaveLength(1);
  });

  it("says no while building, and asks nothing", async () => {
    vi.stubEnv("TIKA_URL", "http://tika.invalid:9998");
    vi.resetModules();
    vi.doMock("$app/env", () => ({ building: true }));
    const { event, outcome } = await visit(reading);
    expect(outcome).toEqual(data(false));
    expect(linesAsked(event)).toEqual([]);
  });

  it("says yes under fixtures, and asks nothing", async () => {
    vi.stubEnv("ORBIT_FIXTURES", "1");
    const { event, outcome } = await visit(FAILURES[2][1]);
    expect(outcome).toEqual(data(true, true));
    expect(linesAsked(event)).toEqual([]);
  });
});

describe("every load under web/src/routes", () => {
  const files = readdirSync(ROUTES, { recursive: true }).filter((file) => /(^|\/)\+(page|layout)(\.server)?\.[jt]s$/u.test(file)).sort();
  /* The three that may send a POST: the invitation, and the views of an approval and of a setup link (#2172), which write nothing. */
  const MAY_POST = ["approve/[token]/+page.server.js", "invite/[token]/+page.server.js", "setup/[token]/+page.server.js"];
  const engine = (session) => ({
    [SESSION]: session,
    [REDEEM]: says({ state: "unknown", inviterName: null }),
    [BEGIN]: says({ state: "unknown", inviterName: null }),
    [VIEW]: says({ request: null }),
    "/api/auth/local/setup/view": says({ live: true }),
    [NOTICE]: says({ kind: "key", contactAddress: null }),
    [SENDERS]: says({ senders: [] }),
    "/api/release-notes": says({ version: null, releases: [] }),
    "/api/instance/state": says({ key: "usable", maintenance: null, documentReading: true }),
    "/api/workspace": signedOut,
  });

  /** Runs a load signed in and signed out: the methods it sent, and what it gave or threw. */
  async function watch(load) {
    const [methods, data] = [new Set(), []];
    for (const [session, locals] of [[says(ME), { session: ME }], [signedOut, {}]]) {
      const event = eventFor("/any?id=row-1", engine(session), locals);
      vi.stubGlobal("fetch", event.fetch);
      data.push(await (async () => load?.(event))().catch((thrown) => thrown));
      for (const { request } of asked(event)) methods.add(request.method);
    }
    return { methods: [...methods], data };
  }

  it("is found", () => expect(files.length).toBeGreaterThan(15));

  it.each(files)("%s sends a POST only if it is one of the three, and gives no page the CSRF token", async (file) => {
    const { methods, data } = await watch(await loadOf(file));
    expect(methods.filter((method) => method !== "GET")).toEqual(MAY_POST.includes(file) ? ["POST"] : []);
    expect(inspect(data, { depth: 10 })).not.toContain(CSRF);
    /* A branch this did not reach: no write is named in the code either. */
    if (!MAY_POST.includes(file)) expect(writes(readFileSync(new URL(file, ROUTES), "utf8"))).toBe(false);
  });

  const writes = (source) => /\b(?:POST|PUT|PATCH|DELETE)\b|\bmethod\s*:/u.test(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ESNext, removeComments: true } }).outputText);

  it("sees a planted POST, sent or only written down", async () => {
    const sends = ({ fetch }) => fetch("/api/invitations/begin", { method: "POST", body: "{}" });
    expect((await watch(sends)).methods).toEqual(["POST"]);
    expect(writes(`export const load = ${sends}`)).toBe(true);
    expect(writes("/* a POST */ export const load = () => ({});")).toBe(false);
  });
});
