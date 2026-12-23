/**
 * #1326: the API answers what it answered before its handlers moved.
 *
 * The recording in tests/fixtures/api-answers-1326.json was taken from the
 * stack before any handler moved into the engine. This replays the same
 * requests, over real HTTP against the built app, and compares status, every
 * header and body; tests/integration/support/api-answers.ts has the list and
 * names, with a reason each, the few values that differ between two runs.
 *
 * The same harness as tests/integration/page-csp.test.ts: the real shim beside
 * the real adapter output, run by `node`. Needs the built app
 * (`pnpm --filter orbit-web build`) and the integration database: run through
 * `node scripts/test-integration.mjs tests/integration/api-answers-1326.test.ts`.
 *
 * With ORBIT_RECORD_API_ANSWERS set to a path it writes what it got there
 * instead of comparing. Only scripts/dev/record-api-answers.mjs sets it.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { until } from "../../scripts/test-wait.mjs";
import { ADMIN_ROUTES, ask, LOST_VERSION_HEADER, memberProbeName, PROBES, untilBooted, VARIES, type Answer, type Recording, type Session, type Sessions } from "./support/api-answers";
import { closeDatabase } from "../../src/db";
import { cleanupIntegrationEnvironment, createIntegrationFixture } from "./support/fixtures";
import { createMigrationTestDatabase, runMigrations, type MigrationTestDatabase } from "./support/migration-fixture";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const recordingPath = join(repo, "tests", "fixtures", "api-answers-1326.json");
const buildDirectory = join(repo, "web", "build");
const shimCopy = join(buildDirectory, `orbit-api-answers-${randomUUID().slice(0, 8)}.mjs`);
const documentsRoot = mkdtempSync(join(tmpdir(), "orbit-api-answers-documents-"));
const recordTo = process.env.ORBIT_RECORD_API_ANSWERS;

const STARTUP_DEADLINE_MS = 60_000;

/**
 * In CI this file runs beside others in one database, and the settings rows
 * (versions, overrides, the maintenance state, the workers' rows) are not reset
 * between files. The recording holds a database nobody has touched, so this
 * file makes a freshly migrated one of its own on the same server, for the
 * fixture and for the spawned app, and drops it afterwards.
 */
let ownDatabase: MigrationTestDatabase | undefined;
const callersDatabaseUrl = process.env.DATABASE_URL;

let child: ChildProcess | undefined;
let output = "";
let origin = "";
let session: Session;
let sessions: Sessions;

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

/** What the server is told: nothing of ORBIT_* leaks in from the caller, so a version or a fixture switch cannot colour an answer. */
function serverEnvironment(port: number): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("ORBIT_"))),
    APP_URL: origin,
    ORIGIN: origin,
    HOST: "127.0.0.1",
    PORT: String(port),
    /* As the image sets it (Dockerfile): the hook's own limits are then the only ones. */
    BODY_SIZE_LIMIT: "Infinity",
    DOCUMENTS_ROOT: documentsRoot,
    DOCUMENTS_QUARANTINE_ROOT: join(documentsRoot, "quarantine"),
    DOCUMENT_KEK: "00".repeat(32),
    DOCUMENT_SCAN_MODE: "disabled",
    /* No worker runs, so no tick can change a state between two probes. */
    WORKER_ENABLED: "false",
    ORBIT_CONFIG_SCHEMA_VERSION: "1",
  };
  for (const name of ["PROTOCOL_HEADER", "HOST_HEADER", "ADDRESS_HEADER", "SOCKET_PATH", "LISTEN_PID", "LISTEN_FDS", "TIKA_URL"]) delete environment[name];
  return environment;
}

beforeAll(async () => {
  if (recordTo && process.env.CI === "true") throw new Error("CI never records: it replays what is committed");
  if (!existsSync(join(buildDirectory, "index.js"))) {
    throw new Error("web/build/index.js is missing: build the app first (pnpm --filter orbit-web build)");
  }
  /* The db client reads DATABASE_URL when it first connects, so any connection another part of this process made is closed first. */
  await closeDatabase();
  ownDatabase = await createMigrationTestDatabase("api_answers");
  await runMigrations(ownDatabase.url, join(repo, "drizzle"));
  process.env.DATABASE_URL = ownDatabase.url;
  const fixture = await createIntegrationFixture("api-answers");
  copyFileSync(join(repo, "scripts", "web-server.mjs"), shimCopy);
  const port = await freePort();
  origin = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [shimCopy], { cwd: join(repo, "web"), env: serverEnvironment(port), stdio: ["ignore", "pipe", "pipe"] });
  child.stdout?.on("data", (chunk) => (output += chunk));
  child.stderr?.on("data", (chunk) => (output += chunk));
  const exited = new Promise<string>((resolve) => {
    child?.once("exit", (code) => resolve(`the app exited with ${code}; output:\n${output}`));
  });
  await until("the app answers /api/health", () => new Promise<boolean>((resolve) => {
    const request = http.get({ host: "127.0.0.1", port, path: "/api/health", agent: false }, (response) => {
      response.resume();
      resolve(true);
    });
    request.on("error", () => resolve(false));
  }), { unless: exited });
  session = await fixture.session("member");
  sessions = { member: session, admin: await fixture.session("admin") };
  await untilBooted(origin, session, exited);
}, STARTUP_DEADLINE_MS + 5_000);

afterAll(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise((resolve) => child?.once("exit", resolve));
    // Not SIGTERM: the app's graceful drain can outlast the hook, and no test here looks at how it ends.
    child.kill("SIGKILL");
    await exited;
  }
  rmSync(shimCopy, { force: true });
  rmSync(documentsRoot, { recursive: true, force: true });
  await cleanupIntegrationEnvironment();
  await closeDatabase();
  if (callersDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = callersDatabaseUrl;
  await ownDatabase?.cleanup();
});

describe.runIf(recordTo)("recording", () => {
  it("writes the answers", async () => {
    const answers: { probe: (typeof PROBES)[number]; answer: Answer }[] = [];
    for (const probe of PROBES) answers.push({ probe, answer: await ask(origin, probe, sessions) });
    const recording: Recording = {
      about: "What the API answered before any handler moved into the engine (#1326). Made by scripts/dev/record-api-answers.mjs; never edited by hand.",
      varies: VARIES,
      answers,
    };
    /* One line for each answer: a changed one is then one line of a diff. */
    const { answers: _answers, ...top } = recording;
    const head = JSON.stringify(top, null, 2).replace(/\n\}$/u, "");
    writeFileSync(String(recordTo), `${head},\n  "answers": [\n${answers.map((one) => `    ${JSON.stringify(one)}`).join(",\n")}\n  ]\n}\n`);
  });
});

describe.skipIf(recordTo)("the API answers what it answered before its handlers moved (#1326)", () => {
  const recording = recordTo ? undefined : (JSON.parse(readFileSync(recordingPath, "utf8")) as Recording);

  it("replays exactly the probes that were recorded", () => {
    expect(new Set(PROBES.map(({ name }) => name)).size, "two probes share a name").toBe(PROBES.length);
    /* Through JSON, as the file was: an absent field and an undefined one are the same request. */
    expect(JSON.parse(JSON.stringify(PROBES))).toEqual(recording?.answers.map(({ probe }) => probe));
  });

  /* From the recording alone, so it needs no server: the proof that every administration route refuses a member who is not an administrator. */
  it("records administrator_required for a plain member on every administration method", () => {
    const refused = ADMIN_ROUTES.map((row) => {
      const answer = recording?.answers.find((one) => one.probe.name === memberProbeName(row))?.answer;
      const code = (() => { try { return JSON.parse(answer?.body ?? "").error?.code; } catch { return undefined; } })();
      return [`${row.method} ${row.path}`, answer?.status, code];
    });
    expect(refused).toEqual(ADMIN_ROUTES.map((row) => [`${row.method} ${row.path}`, 403, "administrator_required"]));
  });

  it.each(PROBES.map((probe) => [probe.name, probe] as const))("%s", async (name, probe) => {
    const expected = recording?.answers.find((one) => one.probe.name === name)?.answer;
    expect(expected, "no recorded answer").toBeDefined();
    const answer = await ask(origin, probe, sessions);
    if (!LOST_VERSION_HEADER.probes.has(name) || expected === undefined) return expect(answer).toEqual(expected);
    /* The one allowed difference: the header may be missing, nothing else may. The recording must still hold it. Its value is the build's own, so one that is there is only held to be a number. */
    const { [LOST_VERSION_HEADER.header]: recorded, ...rest } = expected.headers;
    expect(recorded, "the recording keeps the header").toMatch(/^\d+$/u);
    const { [LOST_VERSION_HEADER.header]: got, ...restGot } = answer.headers;
    if (got !== undefined) expect(got).toMatch(/^\d+$/u);
    expect({ ...answer, headers: restGot }).toEqual({ ...expected, headers: rest });
  });
});
