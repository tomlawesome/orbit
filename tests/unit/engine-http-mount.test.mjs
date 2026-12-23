import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { nextTurn, until } from "../../scripts/test-wait.mjs";
import { DOCUMENT_MAX_BYTES_CEILING } from "../../src/server/documents/config";
import { ask, context, countedBody, engineHttp, shellServer } from "../support/engine-http.mjs";

/*
 * #1326, ADR-0035 A, D and F: the engine's one front door, its real table,
 * and the first routes behind it. What the engine modules answer is stood in
 * for; the router, the wrapper, the limits and the handlers are the real ones.
 */
const COLD_IMPORT_TIMEOUT_MS = 30_000;
const MIB = 1_048_576;
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const HTTP = `${ROOT}src/server/http`;

/** Slice 1 of #1326, with the methods each route had. */
const MOVED = {
  "/api/about": ["GET"],
  "/api/health": ["GET"],
  "/api/reviewed-intake/approve": ["POST"],
  "/api/system-status": ["GET"],
  "/api/whats-new": ["GET"],
  "/api/whats-new/dismiss": ["POST"],
};
/** Of those, the ones that had a `fixture` at 626e5ea69. */
const HAD_FIXTURE = [["/api/about", "GET"], ["/api/system-status", "GET"], ["/api/whats-new", "GET"]];

const mocks = vi.hoisted(() => {
  const names = ["registerNode", "warmAboutFacts", "getAboutFacts", "getPublicReadiness", "getSystemStatus", "readWhatsNew", "dismissWhatsNew",
    "approveReviewedIntake", "shutDownDatabase", "closeDatabase", "requireSession", "assertCsrf", "assertOutsideMaintenance", "readEffectiveUploadLimit"];
  return {
    ...Object.fromEntries(names.map((name) => [name, vi.fn()])),
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
});
vi.mock("orbit/server/boot", () => ({ registerNode: mocks.registerNode }));
vi.mock("orbit/server/about", () => ({ warmAboutFacts: mocks.warmAboutFacts, getAboutFacts: mocks.getAboutFacts }));
vi.mock("orbit/server/readiness", () => ({ getPublicReadiness: mocks.getPublicReadiness }));
vi.mock("orbit/server/system-status", () => ({ getSystemStatus: mocks.getSystemStatus }));
vi.mock("orbit/server/whats-new", () => ({ readWhatsNew: mocks.readWhatsNew, dismissWhatsNew: mocks.dismissWhatsNew }));
vi.mock("orbit/server/reviewed-intake", () => ({ approveReviewedIntake: mocks.approveReviewedIntake }));
vi.mock("orbit/db", () => ({ shutDownDatabase: mocks.shutDownDatabase, closeDatabase: mocks.closeDatabase }));
vi.mock("orbit/server/maintenance", () => ({ assertOutsideMaintenance: mocks.assertOutsideMaintenance }));
vi.mock("orbit/server/upload-limit", async (importOriginal) => ({ ...(await importOriginal()), readEffectiveUploadLimit: mocks.readEffectiveUploadLimit }));
vi.mock("orbit/lib/auth/session", () => ({ requireSession: mocks.requireSession, assertCsrf: mocks.assertCsrf }));
vi.mock("orbit/lib/env", () => ({ getAuthConfig: () => ({ secureCookies: false }) }));
vi.mock("orbit/lib/logger", async (importOriginal) => ({ ...(await importOriginal()), log: mocks.log }));

const USABLE = { verdict: "usable", heldKeyId: "a".repeat(24) };

let mount;
let setKeyStateForTests;
beforeAll(async () => {
  ({ setKeyStateForTests } = await import("../../src/server/key-state"));
  setKeyStateForTests(USABLE);
  mount = await engineHttp("mount");
}, COLD_IMPORT_TIMEOUT_MS);

beforeEach(() => {
  for (const mock of [...Object.values(mocks), ...Object.values(mocks.log)]) mock.mockReset?.();
  mocks.requireSession.mockResolvedValue({ user: { id: "u1" } });
  mocks.readEffectiveUploadLimit.mockResolvedValue(50 * MIB);
  mocks.getAboutFacts.mockResolvedValue({ engine: "about" });
  mocks.getSystemStatus.mockResolvedValue({ engine: "status" });
  mocks.readWhatsNew.mockResolvedValue({ version: "9.9.9", releases: ["engine"] });
  mocks.getPublicReadiness.mockResolvedValue({ status: "ready" });
});
afterEach(() => {
  vi.useRealTimers();
  delete process.env.ORBIT_FIXTURES;
});

describe("what the mount is", () => {
  it("exports six names and nothing else", () => {
    expect(Object.keys(mount).sort()).toEqual(["drainUnread", "handle", "holdBody", "log", "start", "stop"]);
  });

  it("log is the engine's logger", () => {
    expect(mount.log).toBe(mocks.log);
  });

  it("does nothing when it is imported: no database, no environment, no listener left behind", async () => {
    const program = `
      import net from "node:net";
      let connects = 0;
      net.Socket.prototype.connect = function () { connects += 1; throw new Error("a connection"); };
      const names = ["SIGTERM", "SIGINT", "beforeExit", "exit", "uncaughtException", "unhandledRejection", "sveltekit:shutdown"];
      const count = () => names.map((name) => process.listenerCount(name)).join();
      const before = count();
      const mount = await import(process.argv[1]);
      console.log("mount " + JSON.stringify({ connects, same: before === count(), handle: typeof mount.handle }));
    `;
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", program, `${HTTP}/mount.ts`], {
      cwd: ROOT,
      env: { PATH: process.env.PATH, ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let said = "";
    let complained = "";
    child.stdout.on("data", (part) => { said += part; });
    child.stderr.on("data", (part) => { complained += part; });
    /* It leaves on its own: a timer or a socket left open would hold it here. */
    const code = await new Promise((resolve) => { child.once("close", resolve); });
    expect(complained).toBe("");
    expect(code).toBe(0);
    expect(said.trim()).toBe('mount {"connects":0,"same":true,"handle":"function"}');
  }, COLD_IMPORT_TIMEOUT_MS);

  it("imports no handler until one is asked for, and names each in plain text for the bundler", async () => {
    for (const file of ["mount", "routes", "router", "wrap"]) {
      const source = readFileSync(`${HTTP}/${file}.ts`, "utf8");
      const imports = ts.createSourceFile(file, source, ts.ScriptTarget.Latest).statements
        .filter((statement) => (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) && statement.moduleSpecifier)
        .map((statement) => statement.moduleSpecifier.text);
      expect(imports.filter((from) => /(?:^|\/)routes\//u.test(from)), file).toEqual([]);
    }
    const { routes } = await engineHttp("routes");
    const table = readFileSync(`${HTTP}/routes.ts`, "utf8");
    for (const { id } of routes) {
      expect(table, id).toMatch(new RegExp(`import\\(\\s*"\\./routes/${id.slice("/api/".length).replace(/[[\]]/gu, "\\$&")}(?:\\.ts)?"\\s*,?\\s*\\)`, "u"));
    }
  });
});

describe("start and stop", () => {
  it("start boots, then warms the About facts without waiting for them", async () => {
    const order = [];
    mocks.registerNode.mockImplementation(async () => { order.push("boot"); });
    mocks.warmAboutFacts.mockImplementation(() => { order.push("warm"); return new Promise(() => {}); });
    await mount.start();
    await until("the facts are being warmed", () => order.length === 2);
    expect(order).toEqual(["boot", "warm"]);
  });

  it("start does not fail when the warm-up does", async () => {
    const unhandled = [];
    const note = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", note);
    try {
      const failed = Promise.reject(new Error("no sidecar"));
      const caught = vi.spyOn(failed, "catch");
      const then = vi.spyOn(failed, "then");
      mocks.warmAboutFacts.mockReturnValue(failed);
      await expect(mount.start()).resolves.toBeUndefined();
      await until("the failure is taken", () => caught.mock.calls.length + then.mock.calls.length > 0);
      await nextTurn();
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", note);
    }
  });

  it("start rejects when boot fails, and warms nothing", async () => {
    const failure = new Error("configuration_invalid");
    mocks.registerNode.mockRejectedValue(failure);
    await expect(mount.start()).rejects.toBe(failure);
    expect(mocks.warmAboutFacts).not.toHaveBeenCalled();
  });

  it("stop says so, then closes the database for good", async () => {
    const order = [];
    mocks.log.info.mockImplementation((entry) => order.push(entry));
    mocks.shutDownDatabase.mockImplementation(async () => { order.push("closed"); });
    await mount.stop();
    expect(order).toEqual([{ event: "shutdown.signal", state: "stopping", reason: "signal_received", action: "none", impact: "none" }, "closed"]);
    expect(mocks.closeDatabase, "the reopenable close").not.toHaveBeenCalled();
    expect(mocks.log.warn).not.toHaveBeenCalled();
  });

  it("stop logs a close that fails by its code, and does not reject", async () => {
    mocks.shutDownDatabase.mockRejectedValue(new Error("secret-host-detail refused"));
    await expect(mount.stop()).resolves.toBeUndefined();
    expect(mocks.log.warn.mock.calls).toEqual([[{ event: "database.connection", state: "degraded", reason: "unexpected_failure", action: "none", impact: "none" }]]);
  });
});

describe("holdBody, for a request the engine's router does not handle", () => {
  const UPLOAD = "/api/households/[householdId]/item-document-preview";
  const sized = (bytes) => ask("/anything", { method: "POST", body: countedBody(bytes).stream, headers: { "content-length": String(bytes) } });

  it("hands back a request with no body, and one within its limit, as they came", async () => {
    for (const request of [ask("/home"), sized(MIB)]) expect(await mount.holdBody(request, "/home")).toBe(request);
  });

  it.each([null, "/home", "/api/workspace"])("holds %s to the small limit", async (pattern) => {
    const refused = await mount.holdBody(sized(MIB + 1), pattern);
    expect(refused).toBeInstanceOf(Response);
    expect(refused.status).toBe(413);
    expect(await refused.json()).toMatchObject({ error: { code: "request_too_large" } });
    expect(mocks.readEffectiveUploadLimit).not.toHaveBeenCalled();
  });

  it("holds an upload route to the administrator's limit, read each time", async () => {
    const request = sized(2 * MIB);
    expect(await mount.holdBody(request, UPLOAD)).toBe(request);
    mocks.readEffectiveUploadLimit.mockResolvedValue(MIB);
    const refused = await mount.holdBody(sized(2 * MIB), UPLOAD);
    expect(refused.status).toBe(413);
    expect(await refused.json()).toMatchObject({ error: { code: "document_too_large" } });
  });

  /* The harness has no database: the read could only fail, and slowly. */
  it("with a harness in its context, takes the ceiling for an upload and asks no database", async () => {
    const harness = () => undefined;
    const request = sized(2 * MIB);
    mocks.readEffectiveUploadLimit.mockResolvedValue(MIB);
    expect(await mount.holdBody(request, UPLOAD, context({ harness }))).toBe(request);
    const refused = await mount.holdBody(sized(DOCUMENT_MAX_BYTES_CEILING + 1), UPLOAD, context({ harness }));
    expect(refused.status).toBe(413);
    expect(await refused.json()).toMatchObject({ error: { code: "document_too_large" } });
    expect(mocks.readEffectiveUploadLimit).not.toHaveBeenCalled();
  });

  it("with a context but no harness, reads the configured limit, whatever ORBIT_FIXTURES says", async () => {
    process.env.ORBIT_FIXTURES = "1";
    mocks.readEffectiveUploadLimit.mockResolvedValue(MIB);
    expect((await mount.holdBody(sized(2 * MIB), UPLOAD, context())).status).toBe(413);
    expect(mocks.readEffectiveUploadLimit).toHaveBeenCalledTimes(1);
  });

  it("counts a body with no declared length as it streams", async () => {
    const held = await mount.holdBody(ask("/anything", { method: "POST", body: countedBody(4 * MIB).stream }), "/home");
    expect(held).toBeInstanceOf(Request);
    await expect(held.arrayBuffer()).rejects.toMatchObject({ code: "request_too_large", status: 413 });
  });
});

describe("drainUnread", () => {
  it("reads an unread body to its end", async () => {
    const { stream, state } = countedBody(MIB);
    mount.drainUnread(ask("/x", { method: "POST", body: stream }));
    await until("the body is read to its end", () => state.ended);
    expect(state.cancelled).toBeUndefined();
  });

  it("leaves alone no body, a read one and one being read", async () => {
    expect(() => mount.drainUnread(ask("/x"))).not.toThrow();
    const read = ask("/x", { method: "POST", body: "text" });
    await read.text();
    expect(() => mount.drainUnread(read)).not.toThrow();
    const reading = ask("/x", { method: "POST", body: countedBody(10).stream });
    const reader = reading.body.getReader();
    mount.drainUnread(reading);
    expect((await reader.read()).value.byteLength).toBe(10);
  });

  it("cuts a sender that stops, once 30 seconds bring no byte", async () => {
    vi.useFakeTimers();
    let cancelled = false;
    const body = new ReadableStream({ pull: () => new Promise(() => {}), cancel: () => { cancelled = true; } }, { highWaterMark: 0 });
    mount.drainUnread(ask("/x", { method: "POST", body }));
    await vi.advanceTimersByTimeAsync(29_999);
    expect(cancelled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(cancelled).toBe(true);
  });
});

describe("the table", () => {
  const onDisk = () => readdirSync(`${HTTP}/routes`, { recursive: true }).filter((file) => file.endsWith(".ts") && !file.includes(".test."))
    .map((file) => `/api/${file.slice(0, -".ts".length)}`).sort();

  it("has one entry for each handler file, and none without one", async () => {
    const { routes } = await engineHttp("routes");
    expect(routes.map(({ id }) => id).sort()).toEqual(onDisk());
  });

  it("holds the routes of slice 1 with the methods they had, and no other export", async () => {
    const { routes } = await engineHttp("routes");
    for (const [id, methods] of Object.entries(MOVED)) {
      const entry = routes.find((route) => route.id === id);
      expect(entry, id).toBeDefined();
      expect(Object.keys(await entry.load()).sort(), id).toEqual(methods);
    }
  });

  it("no route of slice 1 is left in the old folder", () => {
    for (const id of Object.keys(MOVED)) expect(existsSync(`${ROOT}web/src/routes${id}/+server.js`), id).toBe(false);
  });

  it("one GET /api/health loads that handler and no other", async () => {
    const { createRouter } = await engineHttp("router");
    const { routes } = await engineHttp("routes");
    const loaded = [];
    const counting = routes.map(({ id, load }) => ({ id, load: () => { loaded.push(id); return load(); } }));
    const answer = await createRouter(counting).handle(ask("/api/health"), context());
    expect(answer.status).toBe(200);
    expect(new Set(loaded)).toEqual(new Set(["/api/health"]));
  });
});

describe("the routes of slice 1, through handle", () => {
  const handle = (request, over) => mount.handle(request, context(over));
  const get = (path, over) => handle(ask(path), over);

  it("health: signed out, 200 when ready, 503 only when degraded", async () => {
    for (const [status, code] of [["ready", 200], ["maintenance", 200], ["degraded", 503]]) {
      mocks.getPublicReadiness.mockResolvedValue({ status, detail: "private" });
      const answer = await get("/api/health");
      expect(answer.status).toBe(code);
      expect(answer.headers.get("cache-control")).toBe("no-store");
      expect(await answer.json()).toEqual({ status, service: "orbit", timestamp: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/u) });
    }
    expect(mocks.requireSession).not.toHaveBeenCalled();
  });

  it.each([
    ["/api/about", { about: { engine: "about" } }],
    ["/api/system-status", { status: { engine: "status" } }],
    ["/api/whats-new", { version: "9.9.9", releases: ["engine"] }],
  ])("%s answers from the engine, whatever ORBIT_FIXTURES says, when no harness is passed", async (path, body) => {
    for (const fixtures of [undefined, "1"]) {
      if (fixtures) process.env.ORBIT_FIXTURES = fixtures;
      const answer = await get(path);
      const text = await answer.text();
      expect(answer.status).toBe(200);
      expect(JSON.parse(text)).toEqual(body);
      expect(answer.headers.get("content-type")).toBe("application/json");
      expect(answer.headers.get("content-length")).toBe(String(Buffer.byteLength(text)));
      expect(answer.headers.get("cache-control")).toBe("no-store");
    }
    expect(mocks.requireSession).toHaveBeenCalledTimes(2);
  });

  it("what's new is read for the session's own user", async () => {
    await get("/api/whats-new?userId=u2");
    expect(mocks.readWhatsNew).toHaveBeenCalledWith("u1", { runningVersion: process.env.ORBIT_VERSION ?? null });
  });

  it("dismissing what's new writes the version for that user, and refuses one that is not text", async () => {
    const answer = await handle(ask("/api/whats-new/dismiss", { json: { version: "1.2.3", userId: "u2" } }));
    expect(await answer.json()).toEqual({ ok: true });
    expect(mocks.dismissWhatsNew.mock.calls).toEqual([["u1", "1.2.3", { runningVersion: process.env.ORBIT_VERSION ?? null }]]);
    expect(mocks.assertCsrf).toHaveBeenCalledTimes(1);

    const refused = await handle(ask("/api/whats-new/dismiss", { json: { version: 1 } }));
    expect(refused.status).toBe(422);
    expect(await refused.json()).toMatchObject({ error: { code: "validation_failed" } });
    expect(mocks.dismissWhatsNew).toHaveBeenCalledTimes(1);
  });

  it("approving a reviewed intake passes the body on for that user, after the CSRF check", async () => {
    mocks.approveReviewedIntake.mockResolvedValue({ approved: "i1" });
    const answer = await handle(ask("/api/reviewed-intake/approve", { json: { intake: "i1" } }));
    expect(await answer.json()).toEqual({ approved: "i1" });
    expect(mocks.approveReviewedIntake.mock.calls).toEqual([["u1", { intake: "i1" }]]);
    expect(mocks.assertCsrf).toHaveBeenCalledTimes(1);
  });

  it("a body over the small limit is a 413 and reaches no engine call", async () => {
    const { stream, state } = countedBody(2 * MIB);
    const answer = await handle(ask("/api/whats-new/dismiss", { method: "POST", body: stream, headers: { "content-length": String(2 * MIB) } }));
    expect(answer.status).toBe(413);
    expect(mocks.requireSession).not.toHaveBeenCalled();
    await until("the refused body is read away", () => state.ended);
  });

  it("with a harness that has no answer and no usable key, the key gate is skipped and the handler runs", async () => {
    setKeyStateForTests({ verdict: "unusable", reason: "missing" });
    try {
      const request = () => ask("/api/whats-new/dismiss", { json: { version: "1.2.3" } });
      expect((await handle(request(), { harness: () => undefined })).status).toBe(200);
      expect(mocks.dismissWhatsNew).toHaveBeenCalledTimes(1);
      expect((await handle(request())).status, "with no harness the gate holds").toBe(503);
      expect(mocks.dismissWhatsNew).toHaveBeenCalledTimes(1);
    } finally {
      setKeyStateForTests(USABLE);
    }
  });

  it("answers null for a route still in web/, and for one nobody has", async () => {
    expect(await get("/api/nothing-here")).toBeNull();
  });
});

describe("the shell's fixtures", () => {
  it("has no entry for a route or method the engine does not serve", async () => {
    const { fixtureRoutes } = await shellServer("fixture-routes");
    const { routes } = await engineHttp("routes");
    for (const [id, methods] of Object.entries(fixtureRoutes)) {
      const entry = routes.find((route) => route.id === id);
      expect(entry, `${id} is in the engine's table`).toBeDefined();
      const module = await entry.load();
      for (const method of Object.keys(methods)) expect(module[method], `${method} ${id}`).toBeTypeOf("function");
    }
  });

  it.each(HAD_FIXTURE)("still has the one %s had for %s", async (id, method) => {
    const { fixtureRoutes } = await shellServer("fixture-routes");
    expect(fixtureRoutes[id]?.[method]).toBeTypeOf("function");
  });

  it("answers those through handle, as today, with no session read, HEAD included", async () => {
    const { harness } = await shellServer("fixture-routes");
    const { ABOUT_FIXTURE } = await import("../../web/src/lib/data/fixtures/about.js");
    const { SYSTEM_STATUS_FIXTURE } = await import("../../web/src/lib/data/fixtures/system-status.js");
    const expected = { "/api/about": { about: ABOUT_FIXTURE }, "/api/system-status": { status: SYSTEM_STATUS_FIXTURE }, "/api/whats-new": { version: null, releases: [] } };
    for (const [path, body] of Object.entries(expected)) {
      const answer = await mount.handle(ask(path), context({ harness }));
      const text = await answer.text();
      expect(JSON.parse(text), path).toEqual(JSON.parse(JSON.stringify(body)));
      expect(answer.headers.get("cache-control")).toBe("no-store");
      expect(answer.headers.get("content-length")).toBe(String(Buffer.byteLength(text)));
      const head = await mount.handle(ask(path, { method: "HEAD" }), context({ harness }));
      expect(head.status).toBe(200);
      expect(head.body).toBeNull();
      expect(head.headers.get("content-length")).toBe(String(Buffer.byteLength(text)));
    }
    expect(mocks.requireSession).not.toHaveBeenCalled();
  });

  it("answers nothing for the rest, so the real handler runs", async () => {
    const { harness } = await shellServer("fixture-routes");
    for (const match of [{ id: "/api/health", method: "GET" }, { id: "/api/about", method: "POST" }, { id: "constructor", method: "name" }, { id: "/api/nothing-here", method: "GET" }]) {
      expect(await harness(match, {}), `${match.method} ${match.id}`).toBeUndefined();
    }
    const answer = await mount.handle(ask("/api/health"), context({ harness }));
    expect(await answer.json()).toMatchObject({ status: "ready" });
  });
});

describe("one copy of the body limits, and a contract of types alone", () => {
  const NAMES = ["ARCHIVE_ROUTES", "DISCARD_STALL_MS", "SMALL_BODY_LIMIT", "UPLOAD_ROUTES", "archiveBodyLimit", "bodyLimitFor", "discardBody", "limitRequestBody", "tooLarge"];

  it("body-limit.ts exports what the shell's module did", async () => {
    expect(Object.keys(await engineHttp("body-limit")).sort()).toEqual(NAMES);
  });

  it("the shell's module, which the archive routes use until slice 4, is the engine's and not a copy", async () => {
    const engine = await engineHttp("body-limit");
    const shell = await shellServer("body-limit");
    expect(Object.keys(shell).sort()).toEqual(NAMES);
    for (const name of NAMES) expect(shell[name], name).toBe(engine[name]);
  });

  it("src/lib/contract.ts has no run-time code and names ApiEvent", () => {
    const source = readFileSync(`${ROOT}src/lib/contract.ts`, "utf8");
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext, removeComments: true, verbatimModuleSyntax: true } });
    expect(outputText.replace(/export \{\s*\};?/gu, "").trim()).toBe("");
    const file = ts.createSourceFile("contract.ts", source, ts.ScriptTarget.Latest);
    const exported = file.statements.flatMap((statement) => {
      if (ts.isExportDeclaration(statement) && statement.exportClause && ts.isNamedExports(statement.exportClause)) return statement.exportClause.elements.map((element) => element.name.text);
      const isExported = statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
      return isExported && (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) ? [statement.name.text] : [];
    });
    expect(exported).toContain("ApiEvent");
  });
});

/*
 * #1326 slice 1: `start` imports the boot module. A failed import used to be
 * printed; behind the shell's `catch` it was lost, and the process ended with
 * 1 and nothing said. Last in the file: it resets the module registry to load
 * the mount afresh, and the tests above hold the first one.
 */
describe("start, when the boot module cannot be loaded", () => {
  const cause = new Error("the boot module is broken");
  const working = () => ({ registerNode: mocks.registerNode });
  /** Whether a logged entry holds the cause itself, or its message, wherever it sits. */
  const names = (value, seen = new Set()) => {
    if (value === cause) return true;
    if (typeof value === "string") return value.includes(cause.message);
    if (value === null || typeof value !== "object" || seen.has(value)) return false;
    seen.add(value);
    return [...Object.values(value), ...(value instanceof Error ? [value.message, value.cause] : [])].some((one) => names(one, seen));
  };

  afterEach(() => {
    vi.doMock("orbit/server/boot", working);
    vi.resetModules();
  });

  it("logs one error with the cause, through the engine's logger, then rejects", async () => {
    vi.doMock("orbit/server/boot", () => { throw cause; });
    vi.resetModules();
    const fresh = await engineHttp("mount");

    await expect(fresh.start()).rejects.toBeDefined();

    expect(mocks.log.error).toHaveBeenCalledTimes(1);
    expect(names(mocks.log.error.mock.calls[0]), "the cause is in what was logged").toBe(true);
    expect(mocks.registerNode).not.toHaveBeenCalled();
    expect(mocks.warmAboutFacts).not.toHaveBeenCalled();
  });

  it("logs nothing more when registerNode itself rejects: it has said what is wrong", async () => {
    vi.doMock("orbit/server/boot", working);
    vi.resetModules();
    const fresh = await engineHttp("mount");
    const failure = new Error("configuration_invalid");
    mocks.registerNode.mockRejectedValue(failure);

    await expect(fresh.start()).rejects.toBe(failure);

    for (const level of Object.values(mocks.log)) expect(level).not.toHaveBeenCalled();
  });
});
