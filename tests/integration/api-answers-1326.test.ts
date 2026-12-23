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
import { ADMIN_ROUTES, ask, CALLERS, HOUSEHOLD_ROUTES, householdProbes, LOST_VERSION_HEADER, memberProbeName, PLACEHOLDERS, PROBES, SEQUENCE, strayIds, untilBooted, VARIES, type Answer, type Recording, type Session, type Sessions } from "./support/api-answers";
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
  sessions = {
    member: session,
    admin: await fixture.session("admin"),
    owner: await fixture.session("owner"),
    outsider: await fixture.session("outsider"),
    /* Sent in place of the placeholders, and swapped back wherever they come out of an answer. */
    names: {
      [PLACEHOLDERS.household]: fixture.household.id,
      [PLACEHOLDERS.owner]: fixture.users.owner.id,
      [PLACEHOLDERS.member]: fixture.users.member.id,
      [PLACEHOLDERS.outsider]: fixture.users.outsider.id,
      [PLACEHOLDERS.admin]: fixture.users.admin.id,
      [PLACEHOLDERS.disabled]: fixture.users.disabled.id,
      [PLACEHOLDERS.secondOwner]: fixture.users.secondOwner.id,
      [PLACEHOLDERS.secondHousehold]: fixture.secondHousehold.id,
      [PLACEHOLDERS.householdName]: fixture.household.name,
      [PLACEHOLDERS.secondHouseholdName]: fixture.secondHousehold.name,
    },
  };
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


/**
 * The refusals of the 14 household-data routes, as a literal table to lay
 * beside the route files: method, route, who asked, which body, and the status
 * and code the old stack answered. Written from the engine's rules (the access
 * checks of src/server/workspace-access.ts, invitations.ts, workspace-repository.ts,
 * household-lifecycle.ts, join-requests.ts and mail-in/imap-inbox.ts, and the
 * session and CSRF checks of web/src/lib/server/api.js), then compared with the
 * recording. A refusal is any answer with an error code, or a dry run's
 * `refusal` (status 200, as that route answers); a caller who is let in has no
 * row, and the test holds that such a probe answered 200 with neither.
 * `malformed` and `nocsrf` are the owner, with malformed JSON and with no token.
 */
const REFUSALS: [method: string, route: string, caller: string, what: string, status: number, code: string][] = [
  ["GET", "/api/workspace", "out", "", 401, "session_required"],
  ["POST", "/api/workspace/commands", "out", "a command it refuses", 401, "session_required"],
  ["POST", "/api/workspace/commands", "owner", "a command it refuses", 422, "section_not_found"],
  ["POST", "/api/workspace/commands", "member", "a command it refuses", 403, "owner_required"],
  ["POST", "/api/workspace/commands", "outsider", "a command it refuses", 404, "household_not_found"],
  ["POST", "/api/workspace/commands", "admin", "a command it refuses", 422, "section_not_found"],
  ["POST", "/api/workspace/commands", "out", "a dry run", 401, "session_required"],
  ["POST", "/api/workspace/commands", "member", "a dry run", 200, "owner_required"],
  ["POST", "/api/workspace/commands", "outsider", "a dry run", 200, "household_not_found"],
  ["PUT", "/api/preferences", "out", "a body it refuses", 401, "session_required"],
  ["PUT", "/api/preferences", "owner", "a body it refuses", 422, "validation_failed"],
  ["PUT", "/api/preferences", "member", "a body it refuses", 422, "validation_failed"],
  ["PUT", "/api/preferences", "outsider", "a body it refuses", 422, "validation_failed"],
  ["PUT", "/api/preferences", "admin", "a body it refuses", 422, "validation_failed"],
  ["GET", "/api/push/config", "out", "", 401, "session_required"],
  ["POST", "/api/push/subscriptions", "out", "a body it refuses", 401, "session_required"],
  ["POST", "/api/push/subscriptions", "owner", "a body it refuses", 422, "validation_failed"],
  ["POST", "/api/push/subscriptions", "member", "a body it refuses", 422, "validation_failed"],
  ["POST", "/api/push/subscriptions", "outsider", "a body it refuses", 422, "validation_failed"],
  ["POST", "/api/push/subscriptions", "admin", "a body it refuses", 422, "validation_failed"],
  ["DELETE", "/api/push/subscriptions", "out", "a body it refuses", 401, "session_required"],
  ["DELETE", "/api/push/subscriptions", "owner", "a body it refuses", 422, "validation_failed"],
  ["DELETE", "/api/push/subscriptions", "member", "a body it refuses", 422, "validation_failed"],
  ["DELETE", "/api/push/subscriptions", "outsider", "a body it refuses", 422, "validation_failed"],
  ["DELETE", "/api/push/subscriptions", "admin", "a body it refuses", 422, "validation_failed"],
  ["GET", "/api/imap-inbox", "out", "", 401, "session_required"],
  ["GET", "/api/imap-inbox/[receiptId]?householdId=<household>", "out", "", 401, "session_required"],
  ["GET", "/api/imap-inbox/[receiptId]?householdId=<household>", "owner", "", 404, "inbox_receipt_not_found"],
  ["GET", "/api/imap-inbox/[receiptId]?householdId=<household>", "member", "", 404, "inbox_receipt_not_found"],
  ["GET", "/api/imap-inbox/[receiptId]?householdId=<household>", "outsider", "", 404, "inbox_receipt_not_found"],
  ["GET", "/api/imap-inbox/[receiptId]?householdId=<household>", "admin", "", 404, "inbox_receipt_not_found"],
  ["PUT", "/api/imap-inbox/[receiptId]", "out", "a receipt that is not there", 401, "session_required"],
  ["PUT", "/api/imap-inbox/[receiptId]", "owner", "a receipt that is not there", 404, "inbox_receipt_not_found"],
  ["PUT", "/api/imap-inbox/[receiptId]", "member", "a receipt that is not there", 404, "inbox_receipt_not_found"],
  ["PUT", "/api/imap-inbox/[receiptId]", "outsider", "a receipt that is not there", 404, "household_not_found"],
  ["PUT", "/api/imap-inbox/[receiptId]", "admin", "a receipt that is not there", 404, "household_not_found"],
  ["DELETE", "/api/imap-inbox/[receiptId]", "out", "", 401, "session_required"],
  ["DELETE", "/api/imap-inbox/[receiptId]", "owner", "", 404, "inbox_receipt_not_found"],
  ["DELETE", "/api/imap-inbox/[receiptId]", "member", "", 404, "inbox_receipt_not_found"],
  ["DELETE", "/api/imap-inbox/[receiptId]", "outsider", "", 404, "inbox_receipt_not_found"],
  ["DELETE", "/api/imap-inbox/[receiptId]", "admin", "", 404, "inbox_receipt_not_found"],
  ["GET", "/api/imap-inbox/[receiptId]/attachments/[attachmentId]/preview", "out", "", 401, "session_required"],
  ["GET", "/api/imap-inbox/[receiptId]/attachments/[attachmentId]/preview", "owner", "", 404, "inbox_receipt_not_found"],
  ["GET", "/api/imap-inbox/[receiptId]/attachments/[attachmentId]/preview", "member", "", 404, "inbox_receipt_not_found"],
  ["GET", "/api/imap-inbox/[receiptId]/attachments/[attachmentId]/preview", "outsider", "", 404, "inbox_receipt_not_found"],
  ["GET", "/api/imap-inbox/[receiptId]/attachments/[attachmentId]/preview", "admin", "", 404, "inbox_receipt_not_found"],
  ["GET", "/api/join-requests", "out", "", 401, "session_required"],
  ["POST", "/api/join-requests/[requestId]", "out", "a request that is not there", 401, "session_required"],
  ["POST", "/api/join-requests/[requestId]", "owner", "a request that is not there", 404, "request_not_found"],
  ["POST", "/api/join-requests/[requestId]", "member", "a request that is not there", 404, "request_not_found"],
  ["POST", "/api/join-requests/[requestId]", "outsider", "a request that is not there", 404, "request_not_found"],
  ["POST", "/api/join-requests/[requestId]", "admin", "a request that is not there", 404, "request_not_found"],
  ["POST", "/api/households/[householdId]/join-requests", "out", "", 401, "session_required"],
  ["POST", "/api/households/[householdId]/join-requests", "owner", "", 409, "already_member"],
  ["POST", "/api/households/[householdId]/join-requests", "member", "", 409, "already_member"],
  ["GET", "/api/households/[householdId]/invitations", "out", "", 401, "session_required"],
  ["GET", "/api/households/[householdId]/invitations", "outsider", "", 404, "household_not_found"],
  ["POST", "/api/households/[householdId]/invitations", "out", "an address it refuses", 401, "session_required"],
  ["POST", "/api/households/[householdId]/invitations", "owner", "an address it refuses", 422, "invalid_email"],
  ["POST", "/api/households/[householdId]/invitations", "member", "an address it refuses", 403, "owner_required"],
  ["POST", "/api/households/[householdId]/invitations", "outsider", "an address it refuses", 404, "household_not_found"],
  ["POST", "/api/households/[householdId]/invitations", "admin", "an address it refuses", 422, "invalid_email"],
  ["DELETE", "/api/households/[householdId]/invitations", "out", "an invitation that is not there", 401, "session_required"],
  ["DELETE", "/api/households/[householdId]/invitations", "owner", "an invitation that is not there", 404, "invitation_not_found"],
  ["DELETE", "/api/households/[householdId]/invitations", "member", "an invitation that is not there", 403, "owner_required"],
  ["DELETE", "/api/households/[householdId]/invitations", "outsider", "an invitation that is not there", 404, "household_not_found"],
  ["DELETE", "/api/households/[householdId]/invitations", "admin", "an invitation that is not there", 404, "invitation_not_found"],
  ["GET", "/api/households/[householdId]/members", "out", "", 401, "session_required"],
  ["GET", "/api/households/[householdId]/members", "outsider", "", 404, "household_not_found"],
  ["POST", "/api/households/[householdId]/members", "out", "a person who is not there", 401, "session_required"],
  ["POST", "/api/households/[householdId]/members", "owner", "a person who is not there", 404, "user_not_found"],
  ["POST", "/api/households/[householdId]/members", "member", "a person who is not there", 403, "owner_required"],
  ["POST", "/api/households/[householdId]/members", "outsider", "a person who is not there", 404, "household_not_found"],
  ["POST", "/api/households/[householdId]/members", "admin", "a person who is not there", 404, "user_not_found"],
  ["DELETE", "/api/households/[householdId]/members", "out", "the owner", 401, "session_required"],
  ["DELETE", "/api/households/[householdId]/members", "owner", "the owner", 409, "owner_protected"],
  ["DELETE", "/api/households/[householdId]/members", "member", "the owner", 409, "owner_protected"],
  ["DELETE", "/api/households/[householdId]/members", "outsider", "the owner", 404, "household_not_found"],
  ["DELETE", "/api/households/[householdId]/members", "admin", "the owner", 409, "owner_protected"],
  ["PATCH", "/api/households/[householdId]/members", "out", "a person who is not a member", 401, "session_required"],
  ["PATCH", "/api/households/[householdId]/members", "owner", "a person who is not a member", 409, "member_not_found"],
  ["PATCH", "/api/households/[householdId]/members", "member", "a person who is not a member", 403, "owner_required"],
  ["PATCH", "/api/households/[householdId]/members", "outsider", "a person who is not a member", 404, "household_not_found"],
  ["PATCH", "/api/households/[householdId]/members", "admin", "a person who is not a member", 409, "member_not_found"],
  ["POST", "/api/households/[householdId]/lifecycle", "out", "delete, a name that is wrong", 401, "session_required"],
  ["POST", "/api/households/[householdId]/lifecycle", "owner", "delete, a name that is wrong", 422, "household_confirmation_failed"],
  ["POST", "/api/households/[householdId]/lifecycle", "member", "delete, a name that is wrong", 404, "household_not_found"],
  ["POST", "/api/households/[householdId]/lifecycle", "outsider", "delete, a name that is wrong", 404, "household_not_found"],
  ["POST", "/api/households/[householdId]/lifecycle", "admin", "delete, a name that is wrong", 422, "household_confirmation_failed"],
  ["POST", "/api/households/[householdId]/lifecycle", "out", "restore, nothing is deleted", 401, "session_required"],
  ["POST", "/api/households/[householdId]/lifecycle", "owner", "restore, nothing is deleted", 409, "household_not_recoverable"],
  ["POST", "/api/households/[householdId]/lifecycle", "member", "restore, nothing is deleted", 404, "household_not_found"],
  ["POST", "/api/households/[householdId]/lifecycle", "outsider", "restore, nothing is deleted", 404, "household_not_found"],
  ["POST", "/api/households/[householdId]/lifecycle", "admin", "restore, nothing is deleted", 409, "household_not_recoverable"],
  ["POST", "/api/households/[householdId]/lifecycle", "out", "hard_delete, a name that is wrong", 401, "session_required"],
  ["POST", "/api/households/[householdId]/lifecycle", "owner", "hard_delete, a name that is wrong", 403, "administrator_required"],
  ["POST", "/api/households/[householdId]/lifecycle", "member", "hard_delete, a name that is wrong", 403, "administrator_required"],
  ["POST", "/api/households/[householdId]/lifecycle", "outsider", "hard_delete, a name that is wrong", 403, "administrator_required"],
  ["POST", "/api/households/[householdId]/lifecycle", "admin", "hard_delete, a name that is wrong", 422, "household_hard_delete_confirmation_failed"],
  ["POST", "/api/workspace/commands", "malformed", "", 400, "invalid_json"],
  ["POST", "/api/workspace/commands", "nocsrf", "", 403, "csrf_failed"],
  ["PUT", "/api/preferences", "malformed", "", 400, "invalid_json"],
  ["PUT", "/api/preferences", "nocsrf", "", 403, "csrf_failed"],
  ["POST", "/api/push/subscriptions", "malformed", "", 400, "invalid_json"],
  ["POST", "/api/push/subscriptions", "nocsrf", "", 403, "csrf_failed"],
  ["DELETE", "/api/push/subscriptions", "malformed", "", 400, "invalid_json"],
  ["DELETE", "/api/push/subscriptions", "nocsrf", "", 403, "csrf_failed"],
  ["PUT", "/api/imap-inbox/[receiptId]", "malformed", "", 400, "invalid_json"],
  ["PUT", "/api/imap-inbox/[receiptId]", "nocsrf", "", 403, "csrf_failed"],
  ["DELETE", "/api/imap-inbox/[receiptId]", "malformed", "", 404, "inbox_receipt_not_found"],
  ["DELETE", "/api/imap-inbox/[receiptId]", "nocsrf", "", 403, "csrf_failed"],
  ["POST", "/api/join-requests/[requestId]", "malformed", "", 400, "invalid_json"],
  ["POST", "/api/join-requests/[requestId]", "nocsrf", "", 403, "csrf_failed"],
  ["POST", "/api/households/[householdId]/join-requests", "malformed", "", 409, "already_member"],
  ["POST", "/api/households/[householdId]/join-requests", "nocsrf", "", 403, "csrf_failed"],
  ["POST", "/api/households/[householdId]/invitations", "malformed", "", 400, "invalid_json"],
  ["POST", "/api/households/[householdId]/invitations", "nocsrf", "", 403, "csrf_failed"],
  ["DELETE", "/api/households/[householdId]/invitations", "malformed", "", 400, "invalid_json"],
  ["DELETE", "/api/households/[householdId]/invitations", "nocsrf", "", 403, "csrf_failed"],
  ["POST", "/api/households/[householdId]/members", "malformed", "", 400, "invalid_json"],
  ["POST", "/api/households/[householdId]/members", "nocsrf", "", 403, "csrf_failed"],
  ["DELETE", "/api/households/[householdId]/members", "malformed", "", 400, "invalid_json"],
  ["DELETE", "/api/households/[householdId]/members", "nocsrf", "", 403, "csrf_failed"],
  ["PATCH", "/api/households/[householdId]/members", "malformed", "", 400, "invalid_json"],
  ["PATCH", "/api/households/[householdId]/members", "nocsrf", "", 403, "csrf_failed"],
  ["POST", "/api/households/[householdId]/lifecycle", "malformed", "", 400, "invalid_json"],
  ["POST", "/api/households/[householdId]/lifecycle", "nocsrf", "", 403, "csrf_failed"],
];

/** What the stateful probes answered, in the order they run (SEQUENCE). */
const SEQUENCE_ANSWERS: [name: string, status: number, code: string][] = [
  ["POST /api/households/[householdId]/join-requests, as an outsider", 200, ""],
  ["POST /api/households/[householdId]/join-requests, as an outsider, again", 200, ""],
  ["POST /api/households/[householdId]/join-requests, as an administrator", 200, ""],
  ["GET /api/join-requests, as the owner, two requests open", 200, ""],
  ["GET /api/join-requests, as a member, two requests open", 200, ""],
  ["GET /api/join-requests, as an outsider, two requests open", 200, ""],
  ["GET /api/join-requests, as an administrator, two requests open", 200, ""],
  ["POST /api/join-requests/[requestId], signed out, the outsider's request", 401, "session_required"],
  ["POST /api/join-requests/[requestId], as a member, the outsider's request", 403, "owner_required"],
  ["POST /api/join-requests/[requestId], as an outsider, their own request", 403, "owner_required"],
  ["POST /api/join-requests/[requestId], as an outsider, the administrator's request", 403, "owner_required"],
  ["POST /api/join-requests/[requestId], as the owner, no CSRF token, the outsider's request", 403, "csrf_failed"],
  ["POST /api/join-requests/[requestId], as the owner, a body it refuses", 422, "validation_failed"],
  ["POST /api/join-requests/[requestId], as the owner, declines the administrator's request", 200, ""],
  ["POST /api/join-requests/[requestId], as an administrator, declines the outsider's request", 200, ""],
  ["POST /api/join-requests/[requestId], as a member, a request already decided", 409, "request_closed"],
  ["GET /api/join-requests, as the owner, both decided", 200, ""],
  ["POST /api/push/subscriptions, as the owner, a good subscription", 200, ""],
  ["POST /api/push/subscriptions, as a member, the owner's endpoint", 409, "subscription_conflict"],
  ["POST /api/push/subscriptions, as an outsider, the owner's endpoint", 409, "subscription_conflict"],
  ["POST /api/push/subscriptions, as an administrator, the owner's endpoint", 409, "subscription_conflict"],
  ["DELETE /api/push/subscriptions, as an outsider, the owner's endpoint", 200, ""],
  ["POST /api/push/subscriptions, as a member, the owner's endpoint, after an outsider's DELETE", 409, "subscription_conflict"],
  ["DELETE /api/push/subscriptions, as the owner, their own endpoint", 200, ""],
  ["PUT /api/preferences, as the owner, a theme", 200, ""],
  ["PUT /api/preferences, as a member, a theme", 200, ""],
  ["PUT /api/preferences, as an outsider, a theme", 200, ""],
  ["PUT /api/preferences, as an administrator, a theme", 200, ""],
];

const CALLER_LABELS: Record<string, string> = { ...Object.fromEntries(CALLERS.map(({ key, label }) => [key, label])), malformed: "as the owner, malformed JSON", nocsrf: "as the owner, no CSRF token" };
const codeOf = (body: string): string => {
  try {
    const parsed = JSON.parse(body) as { error?: { code?: string }; refusal?: { code?: string } };
    return parsed.error?.code ?? parsed.refusal?.code ?? "";
  } catch {
    return "";
  }
};
const answerOf = (recording: Recording | undefined, name: string): Answer | undefined => recording?.answers.find((one) => one.probe.name === name)?.answer;

describe.runIf(recordTo)("recording", () => {
  /* In chunks, each inside the test timeout; the order of the list is kept, and the stateful probes are last. */
  const answers: { probe: (typeof PROBES)[number]; answer: Answer }[] = [];
  const CHUNK = 20;
  for (let from = 0; from < PROBES.length; from += CHUNK) {
    it(`asks probes ${from + 1} to ${Math.min(from + CHUNK, PROBES.length)}`, async () => {
      for (const probe of PROBES.slice(from, from + CHUNK)) answers.push({ probe, answer: await ask(origin, probe, sessions) });
    });
  }
  it("writes the answers", () => {
    expect(answers.length).toBe(PROBES.length);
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

  /* From the recording alone: the refusals of the 14 routes are the table, and nothing else is refused. */
  it("records the refusals of the household-data routes as the literal table", () => {
    const matrix = HOUSEHOLD_ROUTES.flatMap(householdProbes).map(({ name }) => name);
    const expectedNames = REFUSALS.map(([method, route, caller, what]) => (method === "GET" || caller === "malformed" || caller === "nocsrf" || !what ? `${method} ${route}, ${CALLER_LABELS[caller]}` : `${method} ${route}, ${CALLER_LABELS[caller]}, ${what}`));
    const actual = matrix.flatMap((name) => {
      const answer = answerOf(recording, name);
      return answer && (answer.status >= 400 || codeOf(answer.body)) ? [[name, answer.status, codeOf(answer.body)]] : [];
    });
    expect(actual.sort()).toEqual(REFUSALS.map(([, , , , status, code], index) => [expectedNames[index], status, code]).sort());
    for (const name of matrix) {
      const answer = answerOf(recording, name);
      expect(answer, `no recorded answer for ${name}`).toBeDefined();
    }
    const letIn = matrix.filter((name) => !actual.some(([refused]) => refused === name));
    expect(letIn.filter((name) => answerOf(recording, name)?.status !== 200), "a caller who is let in is answered 200").toEqual([]);
  });

  it("records what the stateful probes answered, in order", () => {
    expect(SEQUENCE.map(({ name }) => name)).toEqual(SEQUENCE_ANSWERS.map(([name]) => name));
    expect(SEQUENCE.map(({ name }) => { const answer = answerOf(recording, name); return [name, answer?.status, answer ? codeOf(answer.body) : undefined]; })).toEqual(SEQUENCE_ANSWERS);
  });

  it("holds no id that was not named: every real id in an answer is in its placeholder's place", () => {
    const stray = (recording?.answers ?? []).flatMap(({ probe, answer }) => strayIds(answer).map((id) => `${probe.name}: ${id}`));
    expect(stray).toEqual([]);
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
