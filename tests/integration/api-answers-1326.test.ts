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
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { until } from "../../scripts/test-wait.mjs";
import { ADMIN_ROUTES, ask, CALLERS, CHANGED_ON_PURPOSE, HOUSEHOLD_ROUTES, householdProbes, LOST_VERSION_HEADER, memberProbeName, PLACEHOLDERS, PROBES, SEQUENCE, SIGN_IN_ROUTES, SIGN_IN_SEQUENCE, signInProbes, strayIds, untilBooted, UPLOAD_ROUTES, UPLOAD_SEQUENCE, uploadProbes, VARIES, withoutTheChange, type Answer, type Given, type Probe, type Recording, type Session, type Sessions } from "./support/api-answers";
import { and, eq, isNotNull } from "drizzle-orm";
import { closeDatabase, getDb } from "../../src/db";
import { documents, localCredentials, sessions as sessionRows, users } from "../../src/db/schema";
import { createLocalUser, issueSetupToken } from "../../src/server/local-credentials";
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
/** Every process beside the app: the stand-in provider and the app's second server (slice 5). */
const beside: ChildProcess[] = [];
const providerRoot = mkdtempSync(join(tmpdir(), "orbit-api-answers-provider-"));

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
function serverEnvironment(port: number, origin: string, more: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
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
  return { ...environment, ...more };
}

/** Whether something answers there. */
const listens = (port: number, path: string, ca?: string): Promise<boolean> => new Promise((resolve) => {
  const options = { host: "127.0.0.1", port, path, agent: false as const };
  const heard = (response: http.IncomingMessage): void => {
    response.resume();
    resolve(true);
  };
  (ca ? https.get({ ...options, ca }, heard) : http.get(options, heard)).on("error", () => resolve(false));
});

/**
 * A second server on the same database, with the stand-in provider of
 * tests/oidc/ as its provider (slice 5). It is started when the probes that
 * need it begin, so nothing earlier can see it. Both listen on loopback only,
 * and its certificate is made here and trusted by that one process.
 */
async function startProvider(): Promise<void> {
  const [key, certificate] = [join(providerRoot, "key.pem"), join(providerRoot, "certificate.pem")];
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "1", "-keyout", key, "-out", certificate, "-subj", "/CN=Orbit test OIDC", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "pipe" });
  const [providerPort, port] = [await freePort(), await freePort()];
  const provider = `https://127.0.0.1:${providerPort}`;
  const own = `http://127.0.0.1:${port}`;
  let said = "";
  const start = (what: string, command: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<string> => {
    const process_ = spawn(process.execPath, command, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    beside.push(process_);
    process_.stdout.on("data", (chunk) => (said += chunk));
    process_.stderr.on("data", (chunk) => (said += chunk));
    return new Promise((resolve) => process_.once("exit", (code) => resolve(`${what} exited with ${code}; output:\n${said}`)));
  };
  const ca = readFileSync(certificate, "utf8");
  const providerGone = start("the stand-in provider", [join(repo, "tests", "oidc", "server.mjs"), key, certificate], repo, {
    PATH: process.env.PATH, TEST_OIDC_ISSUER: `${provider}/`, TEST_OIDC_HOST: "127.0.0.1", TEST_OIDC_PORT: String(providerPort),
  });
  await until("the stand-in provider answers", () => listens(providerPort, "/jwks", ca), { unless: providerGone });
  const serverGone = start("the second server", [shimCopy], join(repo, "web"), serverEnvironment(port, own, {
    ORBIT_AUTH_OIDC: "true",
    OIDC_ISSUER: `${provider}/`,
    /* The stand-in's own client: it knows no other, and nothing else knows it. */
    OIDC_CLIENT_ID: "orbit-browser-tests",
    OIDC_CLIENT_SECRET: "orbit-browser-tests-only-secret",
    NODE_EXTRA_CA_CERTS: certificate,
  }));
  await until("the second server answers /api/health", () => listens(port, "/api/health"), { unless: serverGone });
  await untilBooted(own, session, serverGone);
  Object.assign(sessions.names ?? {}, { "<provider>": provider });
  sessions.provider = { origin: own, certificate: ca };
}

/** The claim code the server printed when it started. It is in its log and nowhere else, and never in the recording. */
const CLAIM_LINE = /enter the code by hand on the sign-in screen: (\S+)|"event":"bootstrap\.claim"[^\n]*?"code":"([^"]+)"/u;

/** What a sign-in probe needs to be true, written straight into the test's own database. The account is made here, for these probes alone. */
async function givenForSignIn(what: Given, names: Record<string, string>, householdId: string): Promise<void> {
  const accountId = names["<account id>"];
  if (what === "the account of the sign-in probes exists, with a setup link") {
    const made = await createLocalUser({ email: "member@example.test", displayName: "Sign-in Probe" });
    names["<account id>"] = made.id;
    names["<setup token>"] = (await issueSetupToken(made.id, "setup")).token;
  } else if (what === "the claim code is read from the server's log") {
    const code = await until("the server to print its claim code", () => { const line = CLAIM_LINE.exec(output); return line?.[1] ?? line?.[2]; });
    names["<claim code>"] = String(code);
  } else if (what === "the account is disabled" || what === "the account is not disabled") {
    await getDb().update(users).set({ disabledAt: what === "the account is disabled" ? new Date() : null }).where(eq(users.id, accountId));
  } else if (what === "the account's session has the household active") {
    await getDb().update(sessionRows).set({ activeHouseholdId: householdId }).where(eq(sessionRows.userId, accountId));
  } else if (what === "a lock on the account, if there is one, lasts") {
    /* Only a lock the server made itself, so the count of wrong passwords that makes one is still the server's. */
    await getDb().update(localCredentials).set({ lockedUntil: new Date(Date.now() + 3_600_000) }).where(and(eq(localCredentials.userId, accountId), isNotNull(localCredentials.lockedUntil)));
  }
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
  child = spawn(process.execPath, [shimCopy], { cwd: join(repo, "web"), env: serverEnvironment(port, origin), stdio: ["ignore", "pipe", "pipe"] });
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
  const ownerSession = await fixture.session("owner");
  sessions = {
    member: session,
    admin: await fixture.session("admin"),
    owner: ownerSession,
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
      [PLACEHOLDERS.item]: fixture.item.id,
      [PLACEHOLDERS.secondItem]: fixture.secondItem.id,
      [PLACEHOLDERS.document]: fixture.document.id,
      [PLACEHOLDERS.secondDocument]: fixture.secondDocument.id,
      [PLACEHOLDERS.archive]: fixture.archive.id,
      "<session id of the owner>": ownerSession.sessionId,
    },
    /* The fixture's household has one document, the member's own; this is how a probe asks about one that is not. */
    given: async (what) => {
      if (what !== "the owner uploaded the document" && what !== "the member uploaded the document") return givenForSignIn(what, sessions.names ?? {}, fixture.household.id);
      const uploader = what === "the owner uploaded the document" ? fixture.users.owner : fixture.users.member;
      await getDb().update(documents).set({ uploadedByUserId: uploader.id }).where(eq(documents.id, fixture.document.id));
    },
  };
  await untilBooted(origin, session, exited);
}, STARTUP_DEADLINE_MS + 5_000);

afterAll(async () => {
  for (const one of [child, ...beside]) {
    if (!one || one.exitCode !== null || one.signalCode !== null) continue;
    const exited = new Promise((resolve) => one.once("exit", resolve));
    // Not SIGTERM: the app's graceful drain can outlast the hook, and no test here looks at how it ends.
    one.kill("SIGKILL");
    await exited;
  }
  rmSync(providerRoot, { recursive: true, force: true });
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
 * session and CSRF checks of src/server/http/wrap.ts), then compared with the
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

/**
 * The refusals of the 13 upload and archive routes (slice 4), as the table
 * above: method, route, who asked, what, status and code. Written from the
 * route files, the hook's body limits and the engine's access checks before
 * anything was recorded, then compared; two rows were wrong, and say why. The fixture's document and archive
 * have no bytes on disk, so `document_unavailable` (503) and, for an archive,
 * `internal_error` (500) are said to a caller who was let in; so are
 * `document_type_unsupported`, `document_empty`, `document_conflict`,
 * `recent_authentication_required` and, for a file that is cut off,
 * `request_malformed`: each is decided after the access check.
 */
const UPLOAD_REFUSALS: [method: string, route: string, caller: string, what: string, status: number, code: string][] = [
  ["DELETE", "/api/documents/[documentId]", "out", "a document that is not there", 401, "session_required"],
  ["DELETE", "/api/documents/[documentId]", "owner", "a document that is not there", 404, "document_not_found"],
  ["DELETE", "/api/documents/[documentId]", "member", "a document that is not there", 404, "document_not_found"],
  ["DELETE", "/api/documents/[documentId]", "outsider", "a document that is not there", 404, "document_not_found"],
  ["DELETE", "/api/documents/[documentId]", "admin", "a document that is not there", 404, "document_not_found"],
  ["DELETE", "/api/documents/[documentId]", "out", "as a staged upload, which it is not", 401, "session_required"],
  ["DELETE", "/api/documents/[documentId]", "owner", "as a staged upload, which it is not", 409, "document_conflict"],
  ["DELETE", "/api/documents/[documentId]", "member", "as a staged upload, which it is not", 409, "document_conflict"],
  ["DELETE", "/api/documents/[documentId]", "outsider", "as a staged upload, which it is not", 404, "document_not_found"],
  ["DELETE", "/api/documents/[documentId]", "admin", "as a staged upload, which it is not", 409, "document_conflict"],
  ["DELETE", "/api/documents/[documentId]", "out", "as a staged upload, the other household's document", 401, "session_required"],
  ["DELETE", "/api/documents/[documentId]", "owner", "as a staged upload, the other household's document", 404, "document_not_found"],
  ["DELETE", "/api/documents/[documentId]", "member", "as a staged upload, the other household's document", 404, "document_not_found"],
  ["DELETE", "/api/documents/[documentId]", "outsider", "as a staged upload, the other household's document", 404, "document_not_found"],
  ["DELETE", "/api/documents/[documentId]", "admin", "as a staged upload, the other household's document", 409, "document_conflict"],
  ["DELETE", "/api/documents/[documentId]", "owner", "the other household's document", 404, "document_not_found"],
  ["DELETE", "/api/documents/[documentId]", "member", "the other household's document", 404, "document_not_found"],
  ["DELETE", "/api/documents/[documentId]", "outsider", "the other household's document", 404, "document_not_found"],
  ["DELETE", "/api/documents/[documentId]", "owner", "an id that is not one", 404, "document_not_found"],
  ["DELETE", "/api/documents/[documentId]", "owner", "no CSRF token", 403, "csrf_failed"],
  ["POST", "/api/documents/[documentId]/restore", "out", "a document that is not there", 401, "session_required"],
  ["POST", "/api/documents/[documentId]/restore", "owner", "a document that is not there", 404, "document_not_found"],
  ["POST", "/api/documents/[documentId]/restore", "member", "a document that is not there", 404, "document_not_found"],
  ["POST", "/api/documents/[documentId]/restore", "outsider", "a document that is not there", 404, "document_not_found"],
  ["POST", "/api/documents/[documentId]/restore", "admin", "a document that is not there", 404, "document_not_found"],
  ["POST", "/api/documents/[documentId]/restore", "out", "a document that is not deleted", 401, "session_required"],
  ["POST", "/api/documents/[documentId]/restore", "owner", "a document that is not deleted", 404, "document_not_found"],
  ["POST", "/api/documents/[documentId]/restore", "member", "a document that is not deleted", 404, "document_not_found"],
  ["POST", "/api/documents/[documentId]/restore", "outsider", "a document that is not deleted", 404, "document_not_found"],
  ["POST", "/api/documents/[documentId]/restore", "admin", "a document that is not deleted", 404, "document_not_found"],
  ["POST", "/api/documents/[documentId]/restore", "out", "the other household's document", 401, "session_required"],
  ["POST", "/api/documents/[documentId]/restore", "owner", "the other household's document", 404, "document_not_found"],
  ["POST", "/api/documents/[documentId]/restore", "member", "the other household's document", 404, "document_not_found"],
  ["POST", "/api/documents/[documentId]/restore", "outsider", "the other household's document", 404, "document_not_found"],
  ["POST", "/api/documents/[documentId]/restore", "admin", "the other household's document", 404, "document_not_found"],
  ["POST", "/api/documents/[documentId]/restore", "owner", "an id that is not one", 404, "document_not_found"],
  ["POST", "/api/documents/[documentId]/restore", "owner", "no CSRF token", 403, "csrf_failed"],
  ["GET", "/api/documents/[documentId]/download", "out", "", 401, "session_required"],
  ["GET", "/api/documents/[documentId]/download", "owner", "", 503, "document_unavailable"],
  ["GET", "/api/documents/[documentId]/download", "member", "", 503, "document_unavailable"],
  ["GET", "/api/documents/[documentId]/download", "outsider", "", 404, "document_not_found"],
  ["GET", "/api/documents/[documentId]/download", "admin", "", 503, "document_unavailable"],
  ["GET", "/api/documents/[documentId]/download", "out", "the other household's document", 401, "session_required"],
  ["GET", "/api/documents/[documentId]/download", "owner", "the other household's document", 404, "document_not_found"],
  ["GET", "/api/documents/[documentId]/download", "member", "the other household's document", 404, "document_not_found"],
  ["GET", "/api/documents/[documentId]/download", "outsider", "the other household's document", 404, "document_not_found"],
  ["GET", "/api/documents/[documentId]/download", "admin", "the other household's document", 503, "document_unavailable"],
  ["GET", "/api/documents/[documentId]/download", "out", "a document that is not there", 401, "session_required"],
  ["GET", "/api/documents/[documentId]/download", "owner", "a document that is not there", 404, "document_not_found"],
  ["GET", "/api/documents/[documentId]/download", "member", "a document that is not there", 404, "document_not_found"],
  ["GET", "/api/documents/[documentId]/download", "outsider", "a document that is not there", 404, "document_not_found"],
  ["GET", "/api/documents/[documentId]/download", "admin", "a document that is not there", 404, "document_not_found"],
  ["GET", "/api/documents/[documentId]/download", "owner", "an id that is not one", 404, "document_not_found"],
  ["GET", "/api/documents/[documentId]/preview", "out", "", 401, "session_required"],
  ["GET", "/api/documents/[documentId]/preview", "owner", "", 503, "document_unavailable"],
  ["GET", "/api/documents/[documentId]/preview", "member", "", 503, "document_unavailable"],
  ["GET", "/api/documents/[documentId]/preview", "outsider", "", 404, "document_not_found"],
  ["GET", "/api/documents/[documentId]/preview", "admin", "", 503, "document_unavailable"],
  ["GET", "/api/documents/[documentId]/preview", "out", "the other household's document", 401, "session_required"],
  ["GET", "/api/documents/[documentId]/preview", "owner", "the other household's document", 404, "document_not_found"],
  ["GET", "/api/documents/[documentId]/preview", "member", "the other household's document", 404, "document_not_found"],
  ["GET", "/api/documents/[documentId]/preview", "outsider", "the other household's document", 404, "document_not_found"],
  ["GET", "/api/documents/[documentId]/preview", "admin", "the other household's document", 503, "document_unavailable"],
  ["GET", "/api/documents/[documentId]/preview", "out", "a document that is not there", 401, "session_required"],
  ["GET", "/api/documents/[documentId]/preview", "owner", "a document that is not there", 404, "document_not_found"],
  ["GET", "/api/documents/[documentId]/preview", "member", "a document that is not there", 404, "document_not_found"],
  ["GET", "/api/documents/[documentId]/preview", "outsider", "a document that is not there", 404, "document_not_found"],
  ["GET", "/api/documents/[documentId]/preview", "admin", "a document that is not there", 404, "document_not_found"],
  ["GET", "/api/documents/[documentId]/preview", "owner", "an id that is not one", 404, "document_not_found"],
  ["GET", "/api/documents/[documentId]/preview", "out", "page 0", 401, "session_required"],
  ["GET", "/api/documents/[documentId]/preview", "owner", "page 0", 400, "document_preview_page_invalid"],
  ["GET", "/api/documents/[documentId]/preview", "member", "page 0", 400, "document_preview_page_invalid"],
  ["GET", "/api/documents/[documentId]/preview", "outsider", "page 0", 400, "document_preview_page_invalid"],
  ["GET", "/api/documents/[documentId]/preview", "admin", "page 0", 400, "document_preview_page_invalid"],
  ["GET", "/api/documents/[documentId]/preview", "owner", "page 1001", 400, "document_preview_page_invalid"],
  ["GET", "/api/documents/[documentId]/preview", "owner", "two pages at once", 400, "document_preview_page_invalid"],
  ["GET", "/api/documents/[documentId]/preview", "owner", "a page that is not a number", 400, "document_preview_page_invalid"],
  ["GET", "/api/documents/[documentId]/preview", "owner", "page 1000", 503, "document_unavailable"],
  ["GET", "/api/portable-archives/[archiveId]/download", "out", "", 401, "session_required"],
  ["GET", "/api/portable-archives/[archiveId]/download", "owner", "", 500, "internal_error"],
  ["GET", "/api/portable-archives/[archiveId]/download", "member", "", 403, "owner_required"],
  ["GET", "/api/portable-archives/[archiveId]/download", "outsider", "", 404, "archive_not_found"],
  ["GET", "/api/portable-archives/[archiveId]/download", "admin", "", 500, "internal_error"],
  ["GET", "/api/portable-archives/[archiveId]/download", "out", "an archive that is not there", 401, "session_required"],
  ["GET", "/api/portable-archives/[archiveId]/download", "owner", "an archive that is not there", 404, "archive_not_found"],
  ["GET", "/api/portable-archives/[archiveId]/download", "member", "an archive that is not there", 404, "archive_not_found"],
  ["GET", "/api/portable-archives/[archiveId]/download", "outsider", "an archive that is not there", 404, "archive_not_found"],
  ["GET", "/api/portable-archives/[archiveId]/download", "admin", "an archive that is not there", 404, "archive_not_found"],
  ["GET", "/api/portable-archives/[archiveId]/download", "owner", "an id that is not one", 500, "internal_error"],
  ["GET", "/api/portable-archives/[archiveId]/download", "outsider", "an id that is not one", 500, "internal_error"],
  ["POST", "/api/portable-archives/import", "out", "an archive file that is cut off", 401, "session_required"],
  ["POST", "/api/portable-archives/import", "owner", "an archive file that is cut off", 403, "recent_authentication_required"],
  ["POST", "/api/portable-archives/import", "member", "an archive file that is cut off", 403, "owner_required"],
  ["POST", "/api/portable-archives/import", "outsider", "an archive file that is cut off", 404, "household_not_found"],
  ["POST", "/api/portable-archives/import", "admin", "an archive file that is cut off", 403, "recent_authentication_required"],
  ["POST", "/api/portable-archives/import", "out", "an archive file that is cut off, the other household", 401, "session_required"],
  ["POST", "/api/portable-archives/import", "owner", "an archive file that is cut off, the other household", 404, "household_not_found"],
  ["POST", "/api/portable-archives/import", "member", "an archive file that is cut off, the other household", 404, "household_not_found"],
  ["POST", "/api/portable-archives/import", "outsider", "an archive file that is cut off, the other household", 404, "household_not_found"],
  ["POST", "/api/portable-archives/import", "admin", "an archive file that is cut off, the other household", 403, "recent_authentication_required"],
  ["POST", "/api/portable-archives/import", "owner", "not multipart", 400, "request_malformed"],
  ["POST", "/api/portable-archives/import", "outsider", "not multipart", 400, "request_malformed"],
  ["POST", "/api/portable-archives/import", "owner", "multipart with no boundary", 400, "request_malformed"],
  ["POST", "/api/portable-archives/import", "outsider", "multipart with no boundary", 400, "request_malformed"],
  ["POST", "/api/portable-archives/import", "owner", "no file part", 400, "request_malformed"],
  ["POST", "/api/portable-archives/import", "outsider", "no file part", 400, "request_malformed"],
  ["POST", "/api/portable-archives/import", "owner", "a file part with another name", 400, "request_malformed"],
  ["POST", "/api/portable-archives/import", "outsider", "a file part with another name", 400, "request_malformed"],
  ["POST", "/api/portable-archives/import", "owner", "no household", 422, "validation_failed"],
  ["POST", "/api/portable-archives/import", "outsider", "no household", 422, "validation_failed"],
  ["POST", "/api/portable-archives/import", "owner", "a household id that is not one", 422, "validation_failed"],
  ["POST", "/api/portable-archives/import", "outsider", "a household id that is not one", 422, "validation_failed"],
  ["POST", "/api/portable-archives/import", "owner", "a short passphrase", 422, "validation_failed"],
  ["POST", "/api/portable-archives/import", "outsider", "a short passphrase", 422, "validation_failed"],
  ["POST", "/api/portable-archives/import", "owner", "conflicts that are not JSON", 422, "validation_failed"],
  ["POST", "/api/portable-archives/import", "outsider", "conflicts that are not JSON", 422, "validation_failed"],
  ["POST", "/api/portable-archives/import", "owner", "no CSRF token", 403, "csrf_failed"],
  ["POST", "/api/portable-archives/import", "owner", "a body over its limit, never sent", 413, "request_too_large"],
  ["POST", "/api/portable-archives/import", "out", "a body over its limit, never sent", 413, "request_too_large"],
  ["POST", "/api/portable-archives/preview", "out", "an archive file that is cut off", 401, "session_required"],
  ["POST", "/api/portable-archives/preview", "owner", "an archive file that is cut off", 400, "request_malformed"],
  ["POST", "/api/portable-archives/preview", "member", "an archive file that is cut off", 403, "owner_required"],
  ["POST", "/api/portable-archives/preview", "outsider", "an archive file that is cut off", 404, "household_not_found"],
  ["POST", "/api/portable-archives/preview", "admin", "an archive file that is cut off", 400, "request_malformed"],
  ["POST", "/api/portable-archives/preview", "out", "an archive file that is cut off, the other household", 401, "session_required"],
  ["POST", "/api/portable-archives/preview", "owner", "an archive file that is cut off, the other household", 404, "household_not_found"],
  ["POST", "/api/portable-archives/preview", "member", "an archive file that is cut off, the other household", 404, "household_not_found"],
  ["POST", "/api/portable-archives/preview", "outsider", "an archive file that is cut off, the other household", 404, "household_not_found"],
  ["POST", "/api/portable-archives/preview", "admin", "an archive file that is cut off, the other household", 400, "request_malformed"],
  ["POST", "/api/portable-archives/preview", "owner", "not multipart", 400, "request_malformed"],
  ["POST", "/api/portable-archives/preview", "outsider", "not multipart", 400, "request_malformed"],
  ["POST", "/api/portable-archives/preview", "owner", "multipart with no boundary", 400, "request_malformed"],
  ["POST", "/api/portable-archives/preview", "outsider", "multipart with no boundary", 400, "request_malformed"],
  ["POST", "/api/portable-archives/preview", "owner", "no file part", 400, "request_malformed"],
  ["POST", "/api/portable-archives/preview", "outsider", "no file part", 400, "request_malformed"],
  ["POST", "/api/portable-archives/preview", "owner", "a file part with another name", 400, "request_malformed"],
  ["POST", "/api/portable-archives/preview", "outsider", "a file part with another name", 400, "request_malformed"],
  ["POST", "/api/portable-archives/preview", "owner", "no household", 422, "validation_failed"],
  ["POST", "/api/portable-archives/preview", "outsider", "no household", 422, "validation_failed"],
  ["POST", "/api/portable-archives/preview", "owner", "a household id that is not one", 422, "validation_failed"],
  ["POST", "/api/portable-archives/preview", "outsider", "a household id that is not one", 422, "validation_failed"],
  ["POST", "/api/portable-archives/preview", "owner", "a short passphrase", 422, "validation_failed"],
  ["POST", "/api/portable-archives/preview", "outsider", "a short passphrase", 422, "validation_failed"],
  ["POST", "/api/portable-archives/preview", "owner", "no CSRF token", 403, "csrf_failed"],
  ["POST", "/api/portable-archives/preview", "owner", "a body over its limit, never sent", 413, "request_too_large"],
  ["POST", "/api/portable-archives/preview", "out", "a body over its limit, never sent", 413, "request_too_large"],
  ["POST", "/api/households/[householdId]/documents", "out", "a file of a kind it refuses", 401, "session_required"],
  ["POST", "/api/households/[householdId]/documents", "owner", "a file of a kind it refuses", 415, "document_type_unsupported"],
  ["POST", "/api/households/[householdId]/documents", "member", "a file of a kind it refuses", 415, "document_type_unsupported"],
  ["POST", "/api/households/[householdId]/documents", "outsider", "a file of a kind it refuses", 404, "household_not_found"],
  ["POST", "/api/households/[householdId]/documents", "admin", "a file of a kind it refuses", 415, "document_type_unsupported"],
  ["POST", "/api/households/[householdId]/documents", "out", "no file", 401, "session_required"],
  ["POST", "/api/households/[householdId]/documents", "owner", "no file", 422, "document_empty"],
  ["POST", "/api/households/[householdId]/documents", "member", "no file", 422, "document_empty"],
  ["POST", "/api/households/[householdId]/documents", "outsider", "no file", 404, "household_not_found"],
  ["POST", "/api/households/[householdId]/documents", "admin", "no file", 422, "document_empty"],
  ["POST", "/api/households/[householdId]/documents", "out", "a file of a kind it refuses, the other household", 401, "session_required"],
  ["POST", "/api/households/[householdId]/documents", "owner", "a file of a kind it refuses, the other household", 404, "household_not_found"],
  ["POST", "/api/households/[householdId]/documents", "member", "a file of a kind it refuses, the other household", 404, "household_not_found"],
  ["POST", "/api/households/[householdId]/documents", "outsider", "a file of a kind it refuses, the other household", 404, "household_not_found"],
  ["POST", "/api/households/[householdId]/documents", "admin", "a file of a kind it refuses, the other household", 415, "document_type_unsupported"],
  ["POST", "/api/households/[householdId]/documents", "owner", "no document id", 422, "document_id_invalid"],
  ["POST", "/api/households/[householdId]/documents", "outsider", "no document id", 422, "document_id_invalid"],
  ["POST", "/api/households/[householdId]/documents", "owner", "a document id that is not one", 422, "document_id_invalid"],
  ["POST", "/api/households/[householdId]/documents", "outsider", "a document id that is not one", 422, "document_id_invalid"],
  ["POST", "/api/households/[householdId]/documents", "owner", "no item id", 422, "item_id_invalid"],
  ["POST", "/api/households/[householdId]/documents", "outsider", "no item id", 422, "item_id_invalid"],
  ["POST", "/api/households/[householdId]/documents", "owner", "an item id that is not one", 422, "item_id_invalid"],
  ["POST", "/api/households/[householdId]/documents", "outsider", "an item id that is not one", 422, "item_id_invalid"],
  ["POST", "/api/households/[householdId]/documents", "owner", "no file name", 422, "document_filename_required"],
  ["POST", "/api/households/[householdId]/documents", "outsider", "no file name", 422, "document_filename_required"],
  ["POST", "/api/households/[householdId]/documents", "owner", "a file name that cannot be decoded", 422, "document_filename_invalid"],
  ["POST", "/api/households/[householdId]/documents", "outsider", "a file name that cannot be decoded", 422, "document_filename_invalid"],
  ["POST", "/api/households/[householdId]/documents", "owner", "a household id that is not one", 404, "household_not_found"],
  ["POST", "/api/households/[householdId]/documents", "owner", "no CSRF token", 403, "csrf_failed"],
  ["POST", "/api/households/[householdId]/documents", "owner", "a body over its limit, never sent", 413, "document_too_large"],
  ["POST", "/api/households/[householdId]/documents", "out", "a body over its limit, never sent", 413, "document_too_large"],
  ["POST", "/api/households/[householdId]/documents", "owner", "the id of a document already held", 409, "document_conflict"],
  ["POST", "/api/households/[householdId]/documents", "owner", "the id of the other household's document", 409, "document_conflict"],
  ["POST", "/api/households/[householdId]/item-document-inspection", "out", "a file of a kind it refuses", 401, "session_required"],
  ["POST", "/api/households/[householdId]/item-document-inspection", "owner", "a file of a kind it refuses", 415, "document_type_unsupported"],
  ["POST", "/api/households/[householdId]/item-document-inspection", "member", "a file of a kind it refuses", 415, "document_type_unsupported"],
  ["POST", "/api/households/[householdId]/item-document-inspection", "outsider", "a file of a kind it refuses", 404, "household_not_found"],
  ["POST", "/api/households/[householdId]/item-document-inspection", "admin", "a file of a kind it refuses", 415, "document_type_unsupported"],
  ["POST", "/api/households/[householdId]/item-document-inspection", "out", "no file", 401, "session_required"],
  ["POST", "/api/households/[householdId]/item-document-inspection", "owner", "no file", 422, "document_empty"],
  ["POST", "/api/households/[householdId]/item-document-inspection", "member", "no file", 422, "document_empty"],
  ["POST", "/api/households/[householdId]/item-document-inspection", "outsider", "no file", 404, "household_not_found"],
  ["POST", "/api/households/[householdId]/item-document-inspection", "admin", "no file", 422, "document_empty"],
  ["POST", "/api/households/[householdId]/item-document-inspection", "out", "a file of a kind it refuses, the other household", 401, "session_required"],
  ["POST", "/api/households/[householdId]/item-document-inspection", "owner", "a file of a kind it refuses, the other household", 404, "household_not_found"],
  ["POST", "/api/households/[householdId]/item-document-inspection", "member", "a file of a kind it refuses, the other household", 404, "household_not_found"],
  ["POST", "/api/households/[householdId]/item-document-inspection", "outsider", "a file of a kind it refuses, the other household", 404, "household_not_found"],
  ["POST", "/api/households/[householdId]/item-document-inspection", "admin", "a file of a kind it refuses, the other household", 415, "document_type_unsupported"],
  ["POST", "/api/households/[householdId]/item-document-inspection", "owner", "no file name", 422, "document_filename_required"],
  ["POST", "/api/households/[householdId]/item-document-inspection", "outsider", "no file name", 422, "document_filename_required"],
  ["POST", "/api/households/[householdId]/item-document-inspection", "owner", "a file name that cannot be decoded", 422, "document_filename_invalid"],
  ["POST", "/api/households/[householdId]/item-document-inspection", "outsider", "a file name that cannot be decoded", 422, "document_filename_invalid"],
  ["POST", "/api/households/[householdId]/item-document-inspection", "owner", "declared bytes below zero", 422, "document_size_invalid"],
  ["POST", "/api/households/[householdId]/item-document-inspection", "outsider", "declared bytes below zero", 422, "document_size_invalid"],
  ["POST", "/api/households/[householdId]/item-document-inspection", "owner", "declared bytes that are not whole", 422, "document_size_invalid"],
  ["POST", "/api/households/[householdId]/item-document-inspection", "outsider", "declared bytes that are not whole", 422, "document_size_invalid"],
  ["POST", "/api/households/[householdId]/item-document-inspection", "owner", "declared bytes that are not a number", 422, "document_size_invalid"],
  ["POST", "/api/households/[householdId]/item-document-inspection", "outsider", "declared bytes that are not a number", 422, "document_size_invalid"],
  ["POST", "/api/households/[householdId]/item-document-inspection", "owner", "a household id that is not one", 422, "invalid_identifier"],
  ["POST", "/api/households/[householdId]/item-document-inspection", "owner", "no CSRF token", 403, "csrf_failed"],
  ["POST", "/api/households/[householdId]/item-document-inspection", "owner", "a body over its limit, never sent", 413, "document_too_large"],
  ["POST", "/api/households/[householdId]/item-document-inspection", "out", "a body over its limit, never sent", 413, "document_too_large"],
  ["POST", "/api/households/[householdId]/item-document-inspection", "owner", "declared bytes that are not what it sends", 422, "document_size_mismatch"],
  ["POST", "/api/households/[householdId]/item-document-inspection", "outsider", "declared bytes that are not what it sends", 404, "household_not_found"],
  ["POST", "/api/households/[householdId]/item-document-inspection", "owner", "declared bytes over the upload limit", 413, "document_too_large"],
  ["POST", "/api/households/[householdId]/item-document-inspection", "outsider", "declared bytes over the upload limit", 404, "household_not_found"],
  ["POST", "/api/households/[householdId]/item-document-preview", "out", "a file of a kind it refuses", 401, "session_required"],
  ["POST", "/api/households/[householdId]/item-document-preview", "owner", "a file of a kind it refuses", 415, "document_type_unsupported"],
  ["POST", "/api/households/[householdId]/item-document-preview", "member", "a file of a kind it refuses", 415, "document_type_unsupported"],
  ["POST", "/api/households/[householdId]/item-document-preview", "outsider", "a file of a kind it refuses", 404, "household_not_found"],
  ["POST", "/api/households/[householdId]/item-document-preview", "admin", "a file of a kind it refuses", 415, "document_type_unsupported"],
  ["POST", "/api/households/[householdId]/item-document-preview", "out", "no file", 401, "session_required"],
  ["POST", "/api/households/[householdId]/item-document-preview", "owner", "no file", 422, "document_empty"],
  ["POST", "/api/households/[householdId]/item-document-preview", "member", "no file", 422, "document_empty"],
  ["POST", "/api/households/[householdId]/item-document-preview", "outsider", "no file", 404, "household_not_found"],
  ["POST", "/api/households/[householdId]/item-document-preview", "admin", "no file", 422, "document_empty"],
  ["POST", "/api/households/[householdId]/item-document-preview", "out", "a file of a kind it refuses, the other household", 401, "session_required"],
  ["POST", "/api/households/[householdId]/item-document-preview", "owner", "a file of a kind it refuses, the other household", 404, "household_not_found"],
  ["POST", "/api/households/[householdId]/item-document-preview", "member", "a file of a kind it refuses, the other household", 404, "household_not_found"],
  ["POST", "/api/households/[householdId]/item-document-preview", "outsider", "a file of a kind it refuses, the other household", 404, "household_not_found"],
  ["POST", "/api/households/[householdId]/item-document-preview", "admin", "a file of a kind it refuses, the other household", 415, "document_type_unsupported"],
  ["POST", "/api/households/[householdId]/item-document-preview", "owner", "no file name", 422, "document_filename_required"],
  ["POST", "/api/households/[householdId]/item-document-preview", "outsider", "no file name", 422, "document_filename_required"],
  /* The route's source says 422 document_filename_invalid for these two. The build leaves that check out: it throws away the decoded name, so the bundler drops the call and the refusal with it. */
  ["POST", "/api/households/[householdId]/item-document-preview", "owner", "a file name that cannot be decoded", 415, "document_type_unsupported"],
  ["POST", "/api/households/[householdId]/item-document-preview", "outsider", "a file name that cannot be decoded", 404, "household_not_found"],
  ["POST", "/api/households/[householdId]/item-document-preview", "owner", "declared bytes below zero", 422, "document_size_invalid"],
  ["POST", "/api/households/[householdId]/item-document-preview", "outsider", "declared bytes below zero", 422, "document_size_invalid"],
  ["POST", "/api/households/[householdId]/item-document-preview", "owner", "declared bytes that are not whole", 422, "document_size_invalid"],
  ["POST", "/api/households/[householdId]/item-document-preview", "outsider", "declared bytes that are not whole", 422, "document_size_invalid"],
  ["POST", "/api/households/[householdId]/item-document-preview", "owner", "declared bytes that are not a number", 422, "document_size_invalid"],
  ["POST", "/api/households/[householdId]/item-document-preview", "outsider", "declared bytes that are not a number", 422, "document_size_invalid"],
  ["POST", "/api/households/[householdId]/item-document-preview", "owner", "page 0", 400, "document_preview_page_invalid"],
  ["POST", "/api/households/[householdId]/item-document-preview", "outsider", "page 0", 400, "document_preview_page_invalid"],
  ["POST", "/api/households/[householdId]/item-document-preview", "owner", "a household id that is not one", 422, "invalid_identifier"],
  ["POST", "/api/households/[householdId]/item-document-preview", "owner", "no CSRF token", 403, "csrf_failed"],
  ["POST", "/api/households/[householdId]/item-document-preview", "owner", "a body over its limit, never sent", 413, "document_too_large"],
  ["POST", "/api/households/[householdId]/item-document-preview", "out", "a body over its limit, never sent", 413, "document_too_large"],
  ["POST", "/api/households/[householdId]/item-document-preview", "owner", "declared bytes that are not what it sends", 422, "document_size_mismatch"],
  ["POST", "/api/households/[householdId]/item-document-preview", "outsider", "declared bytes that are not what it sends", 404, "household_not_found"],
  ["POST", "/api/households/[householdId]/item-document-preview", "owner", "declared bytes over the upload limit", 413, "document_too_large"],
  ["POST", "/api/households/[householdId]/item-document-preview", "outsider", "declared bytes over the upload limit", 404, "household_not_found"],
  ["GET", "/api/households/[householdId]/items/[itemId]/documents", "out", "", 401, "session_required"],
  ["GET", "/api/households/[householdId]/items/[itemId]/documents", "outsider", "", 404, "item_not_found"],
  ["GET", "/api/households/[householdId]/items/[itemId]/documents", "out", "the other household's item in this one", 401, "session_required"],
  ["GET", "/api/households/[householdId]/items/[itemId]/documents", "owner", "the other household's item in this one", 404, "item_not_found"],
  ["GET", "/api/households/[householdId]/items/[itemId]/documents", "member", "the other household's item in this one", 404, "item_not_found"],
  ["GET", "/api/households/[householdId]/items/[itemId]/documents", "outsider", "the other household's item in this one", 404, "item_not_found"],
  ["GET", "/api/households/[householdId]/items/[itemId]/documents", "admin", "the other household's item in this one", 404, "item_not_found"],
  ["GET", "/api/households/[householdId]/items/[itemId]/documents", "out", "the other household", 401, "session_required"],
  ["GET", "/api/households/[householdId]/items/[itemId]/documents", "owner", "the other household", 404, "item_not_found"],
  ["GET", "/api/households/[householdId]/items/[itemId]/documents", "member", "the other household", 404, "item_not_found"],
  ["GET", "/api/households/[householdId]/items/[itemId]/documents", "outsider", "the other household", 404, "item_not_found"],
  ["GET", "/api/households/[householdId]/items/[itemId]/documents", "out", "an item that is not there", 401, "session_required"],
  ["GET", "/api/households/[householdId]/items/[itemId]/documents", "owner", "an item that is not there", 404, "item_not_found"],
  ["GET", "/api/households/[householdId]/items/[itemId]/documents", "member", "an item that is not there", 404, "item_not_found"],
  ["GET", "/api/households/[householdId]/items/[itemId]/documents", "outsider", "an item that is not there", 404, "item_not_found"],
  ["GET", "/api/households/[householdId]/items/[itemId]/documents", "admin", "an item that is not there", 404, "item_not_found"],
  ["GET", "/api/households/[householdId]/items/[itemId]/documents", "owner", "an item id that is not one", 404, "item_not_found"],
  ["GET", "/api/households/[householdId]/items/[itemId]/documents", "owner", "a household id that is not one", 404, "item_not_found"],
  ["POST", "/api/households/[householdId]/items/[itemId]/documents", "out", "a file of a kind it refuses", 401, "session_required"],
  ["POST", "/api/households/[householdId]/items/[itemId]/documents", "owner", "a file of a kind it refuses", 415, "document_type_unsupported"],
  ["POST", "/api/households/[householdId]/items/[itemId]/documents", "member", "a file of a kind it refuses", 415, "document_type_unsupported"],
  ["POST", "/api/households/[householdId]/items/[itemId]/documents", "outsider", "a file of a kind it refuses", 404, "item_not_found"],
  ["POST", "/api/households/[householdId]/items/[itemId]/documents", "admin", "a file of a kind it refuses", 415, "document_type_unsupported"],
  ["POST", "/api/households/[householdId]/items/[itemId]/documents", "out", "no file", 401, "session_required"],
  ["POST", "/api/households/[householdId]/items/[itemId]/documents", "owner", "no file", 422, "document_empty"],
  ["POST", "/api/households/[householdId]/items/[itemId]/documents", "member", "no file", 422, "document_empty"],
  ["POST", "/api/households/[householdId]/items/[itemId]/documents", "outsider", "no file", 404, "item_not_found"],
  ["POST", "/api/households/[householdId]/items/[itemId]/documents", "admin", "no file", 422, "document_empty"],
  ["POST", "/api/households/[householdId]/items/[itemId]/documents", "out", "a file of a kind it refuses, the other household", 401, "session_required"],
  ["POST", "/api/households/[householdId]/items/[itemId]/documents", "owner", "a file of a kind it refuses, the other household", 404, "item_not_found"],
  ["POST", "/api/households/[householdId]/items/[itemId]/documents", "member", "a file of a kind it refuses, the other household", 404, "item_not_found"],
  ["POST", "/api/households/[householdId]/items/[itemId]/documents", "outsider", "a file of a kind it refuses, the other household", 404, "item_not_found"],
  ["POST", "/api/households/[householdId]/items/[itemId]/documents", "admin", "a file of a kind it refuses, the other household", 415, "document_type_unsupported"],
  ["POST", "/api/households/[householdId]/items/[itemId]/documents", "owner", "a document id that is not one", 422, "document_id_invalid"],
  ["POST", "/api/households/[householdId]/items/[itemId]/documents", "outsider", "a document id that is not one", 422, "document_id_invalid"],
  ["POST", "/api/households/[householdId]/items/[itemId]/documents", "owner", "a review operation that is not one", 422, "reviewed_intake_operation_invalid"],
  ["POST", "/api/households/[householdId]/items/[itemId]/documents", "outsider", "a review operation that is not one", 422, "reviewed_intake_operation_invalid"],
  ["POST", "/api/households/[householdId]/items/[itemId]/documents", "owner", "a review operation that is not there", 404, "reviewed_intake_not_found"],
  ["POST", "/api/households/[householdId]/items/[itemId]/documents", "outsider", "a review operation that is not there", 404, "reviewed_intake_not_found"],
  ["POST", "/api/households/[householdId]/items/[itemId]/documents", "owner", "no file name", 422, "document_filename_required"],
  ["POST", "/api/households/[householdId]/items/[itemId]/documents", "outsider", "no file name", 422, "document_filename_required"],
  ["POST", "/api/households/[householdId]/items/[itemId]/documents", "owner", "a file name that cannot be decoded", 422, "document_filename_invalid"],
  ["POST", "/api/households/[householdId]/items/[itemId]/documents", "outsider", "a file name that cannot be decoded", 422, "document_filename_invalid"],
  ["POST", "/api/households/[householdId]/items/[itemId]/documents", "owner", "a household id that is not one", 404, "item_not_found"],
  ["POST", "/api/households/[householdId]/items/[itemId]/documents", "owner", "no CSRF token", 403, "csrf_failed"],
  ["POST", "/api/households/[householdId]/items/[itemId]/documents", "owner", "a body over its limit, never sent", 413, "document_too_large"],
  ["POST", "/api/households/[householdId]/items/[itemId]/documents", "out", "a body over its limit, never sent", 413, "document_too_large"],
  ["POST", "/api/households/[householdId]/items/[itemId]/documents", "out", "a file of a kind it refuses, the other household's item in this one", 401, "session_required"],
  ["POST", "/api/households/[householdId]/items/[itemId]/documents", "owner", "a file of a kind it refuses, the other household's item in this one", 404, "item_not_found"],
  ["POST", "/api/households/[householdId]/items/[itemId]/documents", "member", "a file of a kind it refuses, the other household's item in this one", 404, "item_not_found"],
  ["POST", "/api/households/[householdId]/items/[itemId]/documents", "outsider", "a file of a kind it refuses, the other household's item in this one", 404, "item_not_found"],
  ["POST", "/api/households/[householdId]/items/[itemId]/documents", "admin", "a file of a kind it refuses, the other household's item in this one", 404, "item_not_found"],
  ["POST", "/api/households/[householdId]/items/[itemId]/documents", "owner", "an item id that is not one", 404, "item_not_found"],
  ["POST", "/api/households/[householdId]/items/[itemId]/documents", "owner", "the id of a document already held", 409, "document_conflict"],
  ["POST", "/api/households/[householdId]/items/[itemId]/documents", "owner", "the id of the other household's document", 409, "document_conflict"],
  ["GET", "/api/households/[householdId]/portable-archives", "out", "", 401, "session_required"],
  ["GET", "/api/households/[householdId]/portable-archives", "member", "", 403, "owner_required"],
  ["GET", "/api/households/[householdId]/portable-archives", "outsider", "", 404, "household_not_found"],
  ["GET", "/api/households/[householdId]/portable-archives", "out", "the other household", 401, "session_required"],
  ["GET", "/api/households/[householdId]/portable-archives", "owner", "the other household", 404, "household_not_found"],
  ["GET", "/api/households/[householdId]/portable-archives", "member", "the other household", 404, "household_not_found"],
  ["GET", "/api/households/[householdId]/portable-archives", "outsider", "the other household", 404, "household_not_found"],
  ["GET", "/api/households/[householdId]/portable-archives", "owner", "a household id that is not one", 422, "invalid_identifier"],
  ["POST", "/api/households/[householdId]/portable-archives", "out", "a good body", 401, "session_required"],
  ["POST", "/api/households/[householdId]/portable-archives", "owner", "a good body", 403, "recent_authentication_required"],
  ["POST", "/api/households/[householdId]/portable-archives", "member", "a good body", 403, "owner_required"],
  ["POST", "/api/households/[householdId]/portable-archives", "outsider", "a good body", 404, "household_not_found"],
  ["POST", "/api/households/[householdId]/portable-archives", "admin", "a good body", 403, "recent_authentication_required"],
  ["POST", "/api/households/[householdId]/portable-archives", "out", "a good body, the other household", 401, "session_required"],
  ["POST", "/api/households/[householdId]/portable-archives", "owner", "a good body, the other household", 404, "household_not_found"],
  ["POST", "/api/households/[householdId]/portable-archives", "member", "a good body, the other household", 404, "household_not_found"],
  ["POST", "/api/households/[householdId]/portable-archives", "outsider", "a good body, the other household", 404, "household_not_found"],
  ["POST", "/api/households/[householdId]/portable-archives", "admin", "a good body, the other household", 403, "recent_authentication_required"],
  ["POST", "/api/households/[householdId]/portable-archives", "owner", "a short passphrase", 422, "validation_failed"],
  ["POST", "/api/households/[householdId]/portable-archives", "outsider", "a short passphrase", 422, "validation_failed"],
  ["POST", "/api/households/[householdId]/portable-archives", "owner", "malformed JSON", 400, "invalid_json"],
  ["POST", "/api/households/[householdId]/portable-archives", "owner", "a household id that is not one", 422, "invalid_identifier"],
  ["POST", "/api/households/[householdId]/portable-archives", "owner", "no CSRF token", 403, "csrf_failed"],
  ["POST", "/api/households/[householdId]/portable-archives", "owner", "a body over its limit, never sent", 413, "request_too_large"],
  ["POST", "/api/households/[householdId]/portable-archives", "out", "a body over its limit, never sent", 413, "request_too_large"],
  ["POST", "/api/households/[householdId]/portable-archives/[jobId]/retry", "out", "a good body", 401, "session_required"],
  ["POST", "/api/households/[householdId]/portable-archives/[jobId]/retry", "owner", "a good body", 403, "recent_authentication_required"],
  ["POST", "/api/households/[householdId]/portable-archives/[jobId]/retry", "member", "a good body", 403, "owner_required"],
  ["POST", "/api/households/[householdId]/portable-archives/[jobId]/retry", "outsider", "a good body", 404, "household_not_found"],
  ["POST", "/api/households/[householdId]/portable-archives/[jobId]/retry", "admin", "a good body", 403, "recent_authentication_required"],
  ["POST", "/api/households/[householdId]/portable-archives/[jobId]/retry", "out", "a good body, the other household", 401, "session_required"],
  ["POST", "/api/households/[householdId]/portable-archives/[jobId]/retry", "owner", "a good body, the other household", 404, "household_not_found"],
  ["POST", "/api/households/[householdId]/portable-archives/[jobId]/retry", "member", "a good body, the other household", 404, "household_not_found"],
  ["POST", "/api/households/[householdId]/portable-archives/[jobId]/retry", "outsider", "a good body, the other household", 404, "household_not_found"],
  ["POST", "/api/households/[householdId]/portable-archives/[jobId]/retry", "admin", "a good body, the other household", 403, "recent_authentication_required"],
  ["POST", "/api/households/[householdId]/portable-archives/[jobId]/retry", "owner", "a status that is not one", 422, "validation_failed"],
  ["POST", "/api/households/[householdId]/portable-archives/[jobId]/retry", "outsider", "a status that is not one", 422, "validation_failed"],
  ["POST", "/api/households/[householdId]/portable-archives/[jobId]/retry", "owner", "malformed JSON", 400, "invalid_json"],
  ["POST", "/api/households/[householdId]/portable-archives/[jobId]/retry", "owner", "a household id that is not one", 422, "invalid_identifier"],
  ["POST", "/api/households/[householdId]/portable-archives/[jobId]/retry", "owner", "no CSRF token", 403, "csrf_failed"],
  ["POST", "/api/households/[householdId]/portable-archives/[jobId]/retry", "owner", "a body over its limit, never sent", 413, "request_too_large"],
  ["POST", "/api/households/[householdId]/portable-archives/[jobId]/retry", "out", "a body over its limit, never sent", 413, "request_too_large"],
];

/** Every other question of that table is answered 200, and these are all of them. */
const UPLOAD_LET_IN: [method: string, route: string, caller: string, what: string][] = [
  ["GET", "/api/households/[householdId]/items/[itemId]/documents", "owner", ""],
  ["GET", "/api/households/[householdId]/items/[itemId]/documents", "member", ""],
  ["GET", "/api/households/[householdId]/items/[itemId]/documents", "admin", ""],
  ["GET", "/api/households/[householdId]/items/[itemId]/documents", "admin", "the other household"],
  ["GET", "/api/households/[householdId]/portable-archives", "owner", ""],
  ["GET", "/api/households/[householdId]/portable-archives", "admin", ""],
  ["GET", "/api/households/[householdId]/portable-archives", "admin", "the other household"],
];

/** What slice 4's stateful probes answered, in the order they run (UPLOAD_SEQUENCE). */
const UPLOAD_SEQUENCE_ANSWERS: [name: string, status: number, code: string][] = [
  ["DELETE /api/documents/[documentId], as a member, a document the owner uploaded", 403, "document_deletion_forbidden"],
  ["DELETE /api/documents/[documentId], as a member, as a staged upload, a document the owner uploaded", 403, "document_deletion_forbidden"],
  ["POST /api/documents/[documentId]/restore, as a member, a document the owner uploaded", 403, "document_deletion_forbidden"],
  ["DELETE /api/documents/[documentId], signed out, the document", 401, "session_required"],
  ["DELETE /api/documents/[documentId], as an outsider, the document", 404, "document_not_found"],
  ["DELETE /api/documents/[documentId], as the owner, no CSRF token, the document", 403, "csrf_failed"],
  ["DELETE /api/documents/[documentId], as a member, the document they uploaded", 200, ""],
  ["GET /api/households/[householdId]/items/[itemId]/documents, as the owner, the document deleted", 200, ""],
  ["GET /api/documents/[documentId]/download, as the owner, the document deleted", 404, "document_not_found"],
  ["GET /api/documents/[documentId]/preview, as the owner, the document deleted", 404, "document_not_found"],
  ["DELETE /api/documents/[documentId], as the owner, the document deleted", 404, "document_not_found"],
  ["DELETE /api/documents/[documentId], as an administrator, the document deleted", 404, "document_not_found"],
  ["POST /api/documents/[documentId]/restore, signed out, the document deleted", 401, "session_required"],
  ["POST /api/documents/[documentId]/restore, as an outsider, the document deleted", 404, "document_not_found"],
  ["POST /api/documents/[documentId]/restore, as a member, the document deleted, which the owner uploaded", 403, "document_deletion_forbidden"],
  ["POST /api/documents/[documentId]/restore, as the owner, the document deleted", 503, "document_unavailable"],
  ["POST /api/documents/[documentId]/restore, as an administrator, the document deleted", 503, "document_unavailable"],
  ["POST /api/documents/[documentId]/restore, as a member, the document deleted, which they uploaded", 503, "document_unavailable"],
];

/** The Set-Cookie lines the sign-in routes send over plain HTTP, whole; only the value goes by a name. */
const setSession = (name: string): string => `orbit-session=${name}; Max-Age=3600; Path=/; HttpOnly; Priority=High; SameSite=Lax`;
const setSealed = (cookie: string, seconds: number, name: string): string => `${cookie}=${name}; Max-Age=${seconds}; Path=/; HttpOnly; SameSite=Lax`;
const leaves = (what: string): string => setSealed("orbit-oidc", 600, `<transaction of the ${what}>`);
const clears = (cookie: string): string => `${cookie}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax`;
const NO_SESSION = clears("orbit-session");
const NO_TRANSACTION = clears("orbit-oidc");
const NO_PROOF = clears("orbit-step-up");
const NO_PENDING = clears("orbit-pending");

type SignInRow = [who: string, what: string, status: number, code: string, ...cookies: string[]];
/** Anyone may send these three, so a foreign one is refused by where it came from. */
const ELSEWHERE_REFUSED: SignInRow[] = ["another site's origin", "no origin", "from another site by its fetch metadata"].map((what) => ["out", what, 403, "csrf_failed"]);
/** What a write that needs a session refuses before its own work. */
const GUARD_REFUSED: SignInRow[] = [
  ["out", "", 401, "session_required"],
  ...["no CSRF token", "a wrong CSRF token", "another site's origin", "no origin"].map((what): SignInRow => ["owner", what, 403, "csrf_failed"]),
];
const eachPerson = (what: string, status: number, code: string, ...cookies: string[]): SignInRow[] => ["owner", "member", "admin"].map((who) => [who, what, status, code, ...cookies]);

/** Slice 5: who is answered what on the 23 sign-in files, with every cookie line. The server has no provider and nobody has claimed it. */
const SIGN_IN_ANSWERS: Record<string, SignInRow[]> = {
  "POST /api/auth/approve": [
    ...ELSEWHERE_REFUSED,
    ["out", "malformed JSON", 200, ""],
    ["out", "an empty body", 200, ""],
    ["out", "no token", 200, ""],
    ["out", "a token nobody was sent", 200, ""],
    ["out", "a token nobody was sent, denied", 200, ""],
    ["out", "a decision that is not one", 200, ""],
    ["out", "a token that is not text", 200, ""],
  ],
  "GET /api/auth/availability": [["out", "unclaimed", 200, ""], ...eachPerson("unclaimed", 200, "")],
  "POST /api/auth/bootstrap/claim": [
    ...ELSEWHERE_REFUSED,
    ["out", "malformed JSON", 403, "bootstrap_invalid"],
    ["out", "an empty body", 403, "bootstrap_invalid"],
    ["out", "no code", 403, "bootstrap_invalid"],
    ["out", "a code that is not text", 403, "bootstrap_invalid"],
    ["out", "a wrong code", 403, "bootstrap_invalid"],
  ],
  "POST /api/auth/bootstrap/local": [
    ...ELSEWHERE_REFUSED,
    ["out", "malformed JSON", 403, "bootstrap_required"],
    ["out", "an empty body", 403, "bootstrap_required"],
    ["out", "good fields and no proof of the code", 403, "bootstrap_required"],
    ["out", "good fields and a proof that is not one", 403, "bootstrap_required"],
  ],
  "GET /api/auth/callback": [
    ["out", "no provider here", 303, "", NO_TRANSACTION],
    ...eachPerson("no provider here", 303, "", NO_TRANSACTION),
    ["out", "no provider here, a code and a state", 303, "", NO_TRANSACTION],
    ["out", "no provider here, a provider's error", 303, "", NO_TRANSACTION],
  ],
  "POST /api/auth/link/oidc/start": [
    ...GUARD_REFUSED,
    ...eachPerson("", 503, "auth_not_configured"),
    ["owner", "malformed JSON", 503, "auth_not_configured"],
    ["owner", "an empty body", 503, "auth_not_configured"],
  ],
  "POST /api/auth/local/login": [
    ...ELSEWHERE_REFUSED,
    ["out", "malformed JSON", 401, "credentials_invalid"],
    ["out", "an empty body", 401, "credentials_invalid"],
    ["out", "no address and no password", 401, "credentials_invalid"],
    ["out", "no password", 401, "credentials_invalid"],
    ["out", "no address", 401, "credentials_invalid"],
    ["out", "fields that are not text", 401, "credentials_invalid"],
    ["out", "an address longer than any", 401, "credentials_invalid"],
    ["out", "an address nobody has", 401, "credentials_invalid"],
  ],
  "POST /api/auth/local/login/new-password": [
    ...ELSEWHERE_REFUSED,
    ["out", "malformed JSON", 400, "password_change_lapsed"],
    ["out", "an empty body", 400, "password_change_lapsed"],
    ["out", "good fields and no hold", 400, "password_change_lapsed"],
    ["out", "good fields and a hold that is not one", 400, "password_change_lapsed"],
  ],
  "POST /api/auth/local/login/pending": [
    ...ELSEWHERE_REFUSED,
    ["out", "malformed JSON", 200, "", NO_PENDING],
    ["out", "an empty body", 200, "", NO_PENDING],
    ["out", "no pending sign-in", 200, "", NO_PENDING],
    ["out", "a pending sign-in nobody started", 200, "", NO_PENDING],
  ],
  "POST /api/auth/local/login/resend": [
    ...ELSEWHERE_REFUSED,
    ["out", "malformed JSON", 200, ""],
    ["out", "an empty body", 200, ""],
    ["out", "no pending sign-in", 200, ""],
    ["out", "a pending sign-in nobody started", 200, ""],
  ],
  "POST /api/auth/local/password": [
    ...GUARD_REFUSED,
    ...eachPerson("", 403, "recent_authentication_required", NO_PROOF),
    ["owner", "malformed JSON", 400, "invalid_json"],
    ["owner", "an empty body", 400, "invalid_json"],
    ["owner", "no password", 503, "auth_not_configured"],
    ["owner", "a password that is not text", 503, "auth_not_configured"],
    ["owner", "a short password and no proof of who asks", 403, "recent_authentication_required", NO_PROOF],
    ["owner", "a proof that is not one", 403, "recent_authentication_required", NO_PROOF],
  ],
  "POST /api/auth/local/setup": [
    ...ELSEWHERE_REFUSED,
    ["out", "malformed JSON", 400, "setup_token_invalid"],
    ["out", "an empty body", 400, "setup_token_invalid"],
    ["out", "no token", 400, "setup_token_invalid"],
    ["out", "no password", 400, "password_rejected"],
    ["out", "a short password", 400, "password_rejected"],
    ["out", "a long password", 400, "password_rejected"],
    ["out", "a token nobody was sent", 400, "setup_token_invalid"],
  ],
  "GET /api/auth/login": [
    ["out", "no provider here", 503, "auth_not_configured"],
    ...eachPerson("no provider here", 503, "auth_not_configured"),
    ["out", "no provider here, somewhere to return to", 503, "auth_not_configured"],
  ],
  "POST /api/auth/logout": [
    ["out", "as JSON", 200, "", NO_SESSION],
    ["out", "as JSON, somewhere to return to", 200, "", NO_SESSION],
    ["out", "as a form", 303, "", NO_SESSION],
    ["out", "as a form, somewhere to return to", 303, "", NO_SESSION],
    ["out", "as a form, another site to return to", 303, "", NO_SESSION],
    ["out", "as a form, another site to return to, by two slashes", 303, "", NO_SESSION],
    ["out", "as a form, another site to return to, by a backslash", 303, "", NO_SESSION],
    ["out", "a session that is not one", 200, "", NO_SESSION],
    ["out", "another site's origin", 403, "csrf_failed"],
    ["out", "no origin", 403, "csrf_failed"],
    ...eachPerson("no CSRF token", 403, "csrf_failed"),
    ["owner", "a wrong CSRF token", 403, "csrf_failed"],
    ["owner", "another site's origin", 403, ""],
  ],
  "GET /api/auth/methods": [["out", "", 401, "session_required"], ...eachPerson("", 200, "")],
  "DELETE /api/auth/methods/local": [
    ...GUARD_REFUSED,
    ...eachPerson("", 403, "recent_authentication_required", NO_PROOF),
    ["owner", "malformed JSON", 403, "recent_authentication_required", NO_PROOF],
    ["owner", "an empty body", 403, "recent_authentication_required", NO_PROOF],
  ],
  "DELETE /api/auth/methods/oidc/[identityId]": [
    ...GUARD_REFUSED,
    ...eachPerson("", 403, "recent_authentication_required", NO_PROOF),
    ["owner", "malformed JSON", 403, "recent_authentication_required", NO_PROOF],
    ["owner", "an empty body", 403, "recent_authentication_required", NO_PROOF],
  ],
  "GET /api/auth/session": [["out", "", 401, ""], ...eachPerson("", 200, ""), ["out", "a session that is not one", 401, ""]],
  "GET /api/auth/sessions": [["out", "", 401, "session_required"], ...eachPerson("", 200, "")],
  "POST /api/auth/sessions/revoke": [
    ["out", "", 401, "session_required"],
    ...eachPerson("no CSRF token", 403, "csrf_failed"),
    ["owner", "a wrong CSRF token", 403, "csrf_failed"],
    ["owner", "another site's origin", 403, ""],
  ],
  "POST /api/auth/sessions/[sessionId]/revoke": [
    ["out", "a session that is not there", 401, "session_required"],
    ...eachPerson("a session that is not there", 404, "session_not_found"),
    ...eachPerson("no CSRF token", 403, "csrf_failed"),
    ["owner", "a wrong CSRF token", 403, "csrf_failed"],
    ["owner", "another site's origin", 403, ""],
  ],
  "GET /api/auth/sign-in-notice": [["out", "", 401, "session_required"], ...eachPerson("", 200, "")],
  "POST /api/auth/step-up/start": [
    ...GUARD_REFUSED,
    ...eachPerson("", 503, "auth_not_configured"),
    ["owner", "malformed JSON", 503, "auth_not_configured"],
    ["owner", "an empty body", 503, "auth_not_configured"],
    ["owner", "an action that is not one", 503, "auth_not_configured"],
  ],
};

/** What slice 5's stateful probes answered, in the order they run (SIGN_IN_SEQUENCE), with every cookie line. */
const SIGN_IN_SEQUENCE_ANSWERS: [name: string, status: number, code: string, ...cookies: string[]][] = [
  ["sign-in with a password, an account that has none", 401, "credentials_invalid"],
  ["claim, the right code", 200, "", setSealed("orbit-claim", 300, "<claim proof>")],
  ["first administrator, a proof and no fields", 400, "invalid_request"],
  ["first administrator, a proof and malformed JSON", 400, "invalid_request"],
  ["first administrator, no name", 400, "invalid_request"],
  ["first administrator, no address", 400, "invalid_request"],
  ["first administrator, a short password", 400, "password_rejected"],
  ["first administrator, a long password", 400, "password_rejected"],
  ["first administrator, an address that is not one", 400, "invalid_request"],
  ["first administrator, a name that is too long", 400, "invalid_request"],
  ["first administrator, an address another account has", 403, "link_required"],
  ["first administrator, all of it right", 201, "", clears("orbit-claim"), setSession("<session of the first administrator>")],
  ["first administrator, a second time", 409, "bootstrap_claimed"],
  ["claim, the right code, once claimed", 409, "bootstrap_claimed"],
  ["GET /api/auth/availability, once claimed", 200, ""],
  ["GET /api/auth/session, the first administrator", 200, ""],

  ["setup link, a short password", 400, "password_rejected"],
  ["setup link, a good password", 200, "", setSession("<account session 1>")],
  ["setup link, a second time", 400, "setup_token_invalid"],
  ["GET /api/auth/session, the account, session 1", 200, ""],
  ["sign-in with a password, a wrong one", 401, "credentials_invalid"],
  ["sign-in with a password, another site's origin", 403, "csrf_failed"],
  ["sign-in with a password, the account disabled", 401, "credentials_invalid"],
  ["sign-in with a password, the right one", 200, "", NO_PENDING, setSession("<account session 2>")],
  ["GET /api/auth/session, the account, session 2", 200, ""],
  ["the invited landing, read once and cleared", 200, "", clears("orbit-invited")],
  ["the list of sessions, two", 200, ""],
  ["GET /api/auth/sign-in-notice, the account", 200, ""],
  ["revoke a session, the owner's", 404, "session_not_found"],
  ["revoke a session, an id that is not one", 502, "provider_error"],
  ["revoke a session, no CSRF token", 403, "csrf_failed"],
  ["revoke a session, the account's other one", 200, ""],
  ["revoke a session, a second time", 404, "session_not_found"],
  ["a session that was revoked", 401, ""],
  ["change the password, not saying the one in use", 403, "recent_authentication_required"],
  ["change the password, a wrong one in use", 403, "recent_authentication_required"],
  ["change the password, a short one", 400, "password_rejected"],
  ["change the password, a long one", 400, "password_rejected"],
  ["change the password, a good one", 200, "", setSession("<account session 3>")],
  ["a session from before the password changed", 401, "session_required"],
  ["sign-in with a password, the one from before", 401, "credentials_invalid"],
  ["GET /api/auth/session, the account, session 3", 200, ""],
  ["the ways to sign in, a password only", 200, ""],
  ["remove the password, a wrong one", 403, "recent_authentication_required"],
  ["remove the password, the only way in", 409, "link_last_method"],
  ["remove a provider, one that is not there", 404, "identity_not_found"],
  ["remove a provider, an id that is not one", 404, "identity_not_found"],
  ["sign-in with a password, a browser already signed in", 200, "", NO_PENDING, setSession("<account session 4>")],
  ["the session that browser held before", 401, ""],
  ["GET /api/auth/session, the account, session 4", 200, ""],
  ["the list of sessions, one", 200, ""],
  ["revoke a session, its own", 200, "", NO_SESSION],
  ["sign-in with a password, to sign out as JSON", 200, "", NO_PENDING, setSession("<account session 5>")],
  ["GET /api/auth/session, the account, session 5", 200, ""],
  ["sign-out as JSON, another site's origin", 403, "csrf_failed"],
  ["sign-out as JSON", 200, "", NO_SESSION],
  ["sign-out as JSON, a second time", 200, "", NO_SESSION],
  ["a session that signed out", 401, ""],
  ["sign-in with a password, to sign out as a form", 200, "", NO_PENDING, setSession("<account session 6>")],
  ["GET /api/auth/session, the account, session 6", 200, ""],
  ["sign-out as a form", 303, "", NO_SESSION],
  ["sign-in with a password, one of two", 200, "", NO_PENDING, setSession("<account session 7>")],
  ["sign-in with a password, two of two", 200, "", NO_PENDING, setSession("<account session 8>")],
  ["GET /api/auth/session, the account, session 8", 200, ""],
  ["revoke every session, two", 200, "", NO_SESSION],
  ["the other session, after every one was revoked", 401, ""],

  ["provider: GET /api/auth/availability", 200, ""],
  ["provider: start a sign-in", 302, "", leaves("sign-in")],
  ["provider: return with the provider's error", 303, "", NO_TRANSACTION],
  ["provider: return with nothing", 303, "", NO_TRANSACTION],
  ["provider: return with no code", 303, "", NO_TRANSACTION],
  ["provider: return with no state", 303, "", NO_TRANSACTION],
  ["provider: return with a wrong state", 303, "", NO_TRANSACTION],
  ["provider: return with no transaction cookie", 303, "", NO_TRANSACTION],
  ["provider: return with a transaction cookie that is not one", 303, "", NO_TRANSACTION],
  ["provider: return with a code that is not one", 303, "", NO_TRANSACTION],
  ["provider: return, a person who is new here", 303, "", NO_TRANSACTION, setSession("<newcomer session 1>")],
  ["provider: return, the same one a second time", 303, "", NO_TRANSACTION],
  ["GET /api/auth/session, the newcomer, session 1", 200, ""],
  ["provider: the list of sessions", 200, ""],
  ["provider: the ways to sign in, a provider only", 200, ""],
  ["provider: start a sign-in, another site to return to", 302, "", leaves("second sign-in")],
  ["provider: return, a browser already signed in", 303, "", NO_TRANSACTION, setSession("<newcomer session 2>")],
  ["provider: the session that browser held before", 401, ""],
  ["GET /api/auth/session, the newcomer, session 2", 200, ""],
  ["provider: start a sign-in, an address another account has", 302, "", leaves("taken address")],
  ["provider: return, an address another account has", 303, "", NO_TRANSACTION],
  ["provider: step-up, no CSRF token", 403, "csrf_failed"],
  ["provider: step-up, no action", 400, "invalid_request"],
  ["provider: step-up, an action that is not one", 400, "invalid_request"],
  ["provider: step-up, malformed JSON", 400, "invalid_request"],
  ["provider: start a step-up, as JSON", 200, "", leaves("step-up")],
  ["provider: return from a step-up", 303, "", NO_TRANSACTION, setSealed("orbit-step-up", 120, "<step-up proof>")],
  ["provider: start a step-up, as a form", 302, "", leaves("stale step-up")],
  ["provider: return from a step-up, the person was not asked again", 303, "", NO_TRANSACTION],
  ["provider: start a step-up, for another person to answer", 200, "", leaves("step-up of another person")],
  ["provider: return from a step-up, another person answered", 303, "", NO_TRANSACTION],
  ["provider: a proof used for another action", 403, "recent_authentication_required", NO_PROOF],
  ["provider: the same proof, for its own action", 403, "recent_authentication_required", NO_PROOF],
  ["provider: start a second step-up", 200, "", leaves("second step-up")],
  ["provider: return from a second step-up", 303, "", NO_TRANSACTION, setSealed("orbit-step-up", 120, "<second step-up proof>")],
  ["provider: a first password, with a proof", 200, "", NO_PROOF],
  ["provider: the ways to sign in, both", 200, ""],
  ["provider: remove the password", 200, ""],
  ["provider: start a third step-up", 200, "", leaves("third step-up")],
  ["provider: return from a third step-up", 303, "", NO_TRANSACTION, setSealed("orbit-step-up", 120, "<third step-up proof>")],
  ["provider: remove the provider, the only way in", 409, "link_last_method", NO_PROOF],
  ["provider: sign-out as JSON", 200, "", NO_SESSION],
  ["provider: start a sign-in, to sign out as a form", 302, "", leaves("third sign-in")],
  ["provider: return, to sign out as a form", 303, "", NO_TRANSACTION, setSession("<newcomer session 3>")],
  ["GET /api/auth/session, the newcomer, session 3", 200, ""],
  ["provider: sign-out as a form", 303, "", NO_SESSION],
  ["provider: start a sign-in, to revoke it", 302, "", leaves("fourth sign-in")],
  ["provider: return, to revoke it", 303, "", NO_TRANSACTION, setSession("<newcomer session 4>")],
  ["GET /api/auth/session, the newcomer, session 4", 200, ""],
  ["provider: revoke every session", 200, "", NO_SESSION],
  ["provider: sign-in with a password", 200, "", NO_PENDING, setSession("<account session 9>")],
  ["GET /api/auth/session, the account, session 9", 200, ""],
  ["provider: link, not saying the password", 403, "recent_authentication_required"],
  ["provider: start a link, as JSON", 200, "", leaves("link")],
  ["provider: return from a link", 303, "", NO_TRANSACTION],
  ["provider: the ways to sign in, the account linked", 200, ""],
  ["provider: start a link, as a form", 302, "", leaves("second link")],
  ["provider: return from a link, already linked", 303, "", NO_TRANSACTION],
  ["provider: start a link, for another person's to come back", 200, "", leaves("link of another person")],
  ["provider: return from a link, another account's", 303, "", NO_TRANSACTION],
  ["provider: remove a provider, another account's", 404, "identity_not_found"],
  ["provider: remove a provider, the account's own", 200, ""],

  ...[1, 2, 3, 4, 5, 6, 7].map((n): [string, number, string] => [`lock: a wrong password, ${n} of 7, an address nobody has`, 401, "credentials_invalid"]),
  ...[1, 2, 3, 4, 5, 6].map((n): [string, number, string] => [`lock: a wrong password, ${n} of 7, the account`, 401, "credentials_invalid"]),
  ["lock: a wrong password, 7 of 7, the account", 429, "too_many_attempts"],
  ["lock: the right password, the account locked", 429, "too_many_attempts"],
  ["lock: a session from before, the account locked", 200, ""],
  ["lock: the right password in use, the account locked", 429, "too_many_attempts"],
];

/**
 * Changed on purpose since the recording: a sign-in to a locked account is answered like any other failed one (ADR-0023's
 * amendment of 2026-12-24). The recording keeps the 429 it saw, so the table above does too.
 */
const LOCKED_SIGN_INS = new Set(["lock: a wrong password, 7 of 7, the account", "lock: the right password, the account locked"]);

/** Where slice 5's answers lead: the Location of a redirect, or the JSON's `location` or `redirectTo`. The provider's address is held whole. */
const AUTHORIZE = (of: string, more = ""): string =>
  `<provider>/authorize?client_id=orbit-browser-tests&redirect_uri=<origin, encoded>%2Fapi%2Fauth%2Fcallback&response_type=code&scope=openid+profile+email&state=<state of the ${of}>&nonce=<nonce>&code_challenge=<code challenge>&code_challenge_method=S256${more}`;
const END_SESSION = "<provider>/end-session?client_id=orbit-browser-tests&id_token_hint=<ID token>&post_logout_redirect_uri=<origin, encoded>%2Flogout";
const failed = (code: string): string => `<origin>/auth/error?code=${code}`;
const SIGN_IN_LEADS_TO: [name: string, where: string | null][] = [
  ...["signed out", "as the owner", "as a member", "as an administrator"].map((who): [string, string] => [`GET /api/auth/callback, ${who}, no provider here`, failed("auth_not_configured")]),
  ["GET /api/auth/callback, signed out, no provider here, a code and a state", failed("auth_not_configured")],
  ["GET /api/auth/callback, signed out, no provider here, a provider's error", failed("auth_not_configured")],
  ["POST /api/auth/logout, signed out, as JSON", null],
  ["POST /api/auth/logout, signed out, as JSON, somewhere to return to", null],
  ["POST /api/auth/logout, signed out, as a form", "<origin>/"],
  ["POST /api/auth/logout, signed out, as a form, somewhere to return to", "<origin>/login?a=1"],
  ["POST /api/auth/logout, signed out, as a form, another site to return to", "<origin>/"],
  ["POST /api/auth/logout, signed out, as a form, another site to return to, by two slashes", "<origin>/"],
  ["POST /api/auth/logout, signed out, as a form, another site to return to, by a backslash", "<origin>/"],
  ["POST /api/auth/logout, signed out, a session that is not one", null],
  ["revoke a session, the account's other one", null],
  ["revoke a session, its own", null],
  ["sign-out as JSON", null],
  ["sign-out as JSON, a second time", null],
  ["sign-out as a form", "<origin>/login"],
  ["revoke every session, two", null],
  ["provider: start a sign-in", AUTHORIZE("sign-in")],
  ["provider: return with the provider's error", failed("provider_error")],
  ["provider: return with nothing", failed("invalid_request")],
  ["provider: return with no code", failed("invalid_request")],
  ["provider: return with no state", failed("invalid_request")],
  ["provider: return with a wrong state", failed("invalid_state")],
  ["provider: return with no transaction cookie", failed("invalid_request")],
  ["provider: return with a transaction cookie that is not one", failed("invalid_state")],
  ["provider: return with a code that is not one", failed("token_exchange_failed")],
  ["provider: return, a person who is new here", "<origin>/home"],
  ["provider: return, the same one a second time", failed("token_exchange_failed")],
  ["provider: start a sign-in, another site to return to", AUTHORIZE("second sign-in")],
  ["provider: return, a browser already signed in", "<origin>/"],
  ["provider: start a sign-in, an address another account has", AUTHORIZE("taken address")],
  ["provider: return, an address another account has", failed("link_required")],
  ["provider: start a step-up, as JSON", AUTHORIZE("step-up", "&max_age=0")],
  ["provider: return from a step-up", "<origin>/settings"],
  ["provider: start a step-up, as a form", AUTHORIZE("stale step-up", "&max_age=0")],
  ["provider: return from a step-up, the person was not asked again", failed("step_up_failed")],
  ["provider: start a step-up, for another person to answer", AUTHORIZE("step-up of another person", "&max_age=0")],
  ["provider: return from a step-up, another person answered", failed("step_up_failed")],
  ["provider: start a second step-up", AUTHORIZE("second step-up", "&max_age=0")],
  ["provider: return from a second step-up", "<origin>/"],
  ["provider: start a third step-up", AUTHORIZE("third step-up", "&max_age=0")],
  ["provider: return from a third step-up", "<origin>/"],
  ["provider: sign-out as JSON", END_SESSION],
  ["provider: start a sign-in, to sign out as a form", AUTHORIZE("third sign-in")],
  ["provider: return, to sign out as a form", "<origin>/"],
  ["provider: sign-out as a form", END_SESSION],
  ["provider: start a sign-in, to revoke it", AUTHORIZE("fourth sign-in")],
  ["provider: return, to revoke it", "<origin>/"],
  ["provider: revoke every session", END_SESSION],
  ["provider: start a link, as JSON", AUTHORIZE("link")],
  ["provider: return from a link", "<origin>/settings"],
  ["provider: start a link, as a form", AUTHORIZE("second link")],
  ["provider: return from a link, already linked", failed("link_exists")],
  ["provider: start a link, for another person's to come back", AUTHORIZE("link of another person")],
  ["provider: return from a link, another account's", failed("link_exists")],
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

/** The first probe that needs the second server; it is started just before. */
const PROVIDER_FROM = PROBES.findIndex(({ server }) => server === "provider");

describe.runIf(recordTo)("recording", () => {
  /* In chunks, each inside the test timeout; the order of the list is kept, and the stateful probes are last. */
  const answers: { probe: (typeof PROBES)[number]; answer: Answer }[] = [];
  const CHUNK = 20;
  const inChunks = (first: number, end: number): void => {
    for (let from = first; from < end; from += CHUNK) {
      const to = Math.min(from + CHUNK, end);
      it(`asks probes ${from + 1} to ${to}`, async () => {
        for (const probe of PROBES.slice(from, to)) answers.push({ probe, answer: await ask(origin, probe, sessions) });
      });
    }
  };
  inChunks(0, PROVIDER_FROM);
  it("starts the second server, with the stand-in provider", startProvider, STARTUP_DEADLINE_MS + 5_000);
  inChunks(PROVIDER_FROM, PROBES.length);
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

  /* From the recording alone, as for slice 3: who is refused, with what, and who is not. */
  it("records the refusals of the upload and archive routes as the literal table", () => {
    const named = ([method, route, caller, what]: readonly [string, string, string, string, ...unknown[]]): string => `${method} ${route}, ${CALLER_LABELS[caller]}${what ? `, ${what}` : ""}`;
    const actual = UPLOAD_ROUTES.flatMap(uploadProbes).map(({ name }) => {
      const answer = answerOf(recording, name);
      return [name, answer?.status, answer ? codeOf(answer.body) : undefined];
    });
    const expected = [...UPLOAD_REFUSALS.map((row) => [named(row), row[4], row[5]]), ...UPLOAD_LET_IN.map((row) => [named(row), 200, ""])];
    expect(actual.sort()).toEqual(expected.sort());
  });

  it("records what the stateful document probes answered, in order", () => {
    expect(UPLOAD_SEQUENCE.map(({ name }) => { const answer = answerOf(recording, name); return [name, answer?.status, answer ? codeOf(answer.body) : undefined]; })).toEqual(UPLOAD_SEQUENCE_ANSWERS);
  });

  /* From the recording alone, slice 5: status, code and every Set-Cookie line, whole and in order. */
  const cookiesOf = (answer: Answer | undefined): string[] => [answer?.headers["set-cookie"] ?? []].flat();

  it("records the answers of the 23 sign-in files as the literal table, with every cookie", () => {
    expect(Object.keys(SIGN_IN_ANSWERS).sort()).toEqual(SIGN_IN_ROUTES.map(({ method, route }) => `${method} ${route}`).sort());
    const actual = SIGN_IN_ROUTES.flatMap(signInProbes).map(({ name }) => {
      const answer = answerOf(recording, name);
      return [name, answer?.status, answer ? codeOf(answer.body) : undefined, ...cookiesOf(answer)];
    });
    const expected = Object.entries(SIGN_IN_ANSWERS).flatMap(([route, rows]) => rows.map(([who, what, ...answer]) => [`${route}, ${CALLER_LABELS[who]}${what ? `, ${what}` : ""}`, ...answer]));
    expect(actual.sort()).toEqual(expected.sort());
  });

  it("records what the stateful sign-in probes answered, in order, with every cookie", () => {
    expect(SIGN_IN_SEQUENCE.map(({ name }) => { const answer = answerOf(recording, name); return [name, answer?.status, answer ? codeOf(answer.body) : undefined, ...cookiesOf(answer)]; })).toEqual(SIGN_IN_SEQUENCE_ANSWERS);
  });

  it("records where each sign-in answer leads", () => {
    const leadsTo = (answer: Answer | undefined): unknown => {
      if (!answer) return undefined;
      if (answer.headers.location !== undefined) return answer.headers.location;
      const { location, redirectTo } = JSON.parse(answer.body) as { location?: string; redirectTo?: string | null };
      return location ?? redirectTo;
    };
    expect(SIGN_IN_LEADS_TO.map(([name]) => [name, leadsTo(answerOf(recording, name))])).toEqual(SIGN_IN_LEADS_TO);
    /* And no other of them redirects. */
    const named = new Set(SIGN_IN_LEADS_TO.map(([name]) => name));
    expect([...SIGN_IN_ROUTES.flatMap(signInProbes), ...SIGN_IN_SEQUENCE].filter(({ name }) => !named.has(name) && answerOf(recording, name)?.headers.location !== undefined).map(({ name }) => name)).toEqual([]);
  });

  it("holds no id that was not named: every real id in an answer is in its placeholder's place", () => {
    const stray = (recording?.answers ?? []).flatMap(({ probe, answer }) => strayIds(answer).map((id) => `${probe.name}: ${id}`));
    expect(stray).toEqual([]);
  });

  /* From the recording alone, slice 6a: the list of answers changed on purpose. */
  it("lists as changed every signed-in session answer, and no other", () => {
    const signedIn = (recording?.answers ?? []).filter(({ probe, answer }) => probe.path === "/api/auth/session" && answer.status === 200).map(({ probe }) => probe.name);
    const listed = [...CHANGED_ON_PURPOSE].filter(([, change]) => "hasHousehold" in change).map(([name]) => name);
    expect(listed.sort()).toEqual(signedIn.sort());
  });

  it("lists as changed every 200 availability answer, and no other (#2172)", () => {
    const available = (recording?.answers ?? []).filter(({ probe, answer }) => probe.path.split("?")[0] === "/api/auth/availability" && answer.status === 200).map(({ probe }) => probe.name);
    const listed = [...CHANGED_ON_PURPOSE].filter(([, change]) => "passwordReset" in change).map(([name]) => name);
    expect(available).toHaveLength(6);
    expect(listed.sort()).toEqual(available.sort());
  });

  it("holds a listed availability answer to its exact change: missing, wrong, or anything beside it, fails (#2172)", () => {
    for (const [name, change] of CHANGED_ON_PURPOSE) {
      if (!("passwordReset" in change)) continue;
      const recorded = answerOf(recording, name);
      expect(recorded, name).toBeDefined();
      if (!recorded) continue;
      const changed = (edit: (body: { methods: Record<string, unknown> } & Record<string, unknown>) => void = () => undefined): Answer => {
        const parsed = JSON.parse(recorded.body) as { methods: Record<string, unknown> } & Record<string, unknown>;
        parsed.methods.passwordReset = change.passwordReset;
        edit(parsed);
        const body = JSON.stringify(parsed);
        const grown = Buffer.byteLength(body) - Buffer.byteLength(recorded.body);
        return { ...recorded, headers: { ...recorded.headers, "content-length": String(Number(recorded.headers["content-length"]) + grown) }, body };
      };
      expect(withoutTheChange(change, changed()), name).toEqual(recorded);
      expect(() => withoutTheChange(change, recorded), name).toThrow("passwordReset");
      expect(() => withoutTheChange(change, changed((b) => { b.methods.passwordReset = !change.passwordReset; })), name).toThrow("passwordReset");
      expect(withoutTheChange(change, changed((b) => { b.methods.another = 1; })), name).not.toEqual(recorded);
      expect(withoutTheChange(change, changed((b) => { b.another = 1; })), name).not.toEqual(recorded);
      const withCookie = changed();
      withCookie.headers["set-cookie"] = ["x=1"];
      expect(withoutTheChange(change, withCookie), name).not.toEqual(recorded);
      const longer = changed();
      longer.headers["content-length"] = String(Number(longer.headers["content-length"]) + 1);
      expect(withoutTheChange(change, longer), name).not.toEqual(recorded);
    }
  });

  it("lists as changed every 200 administrator health answer, and no other (#2173)", () => {
    const health = (recording?.answers ?? []).filter(({ probe, answer }) => probe.path.split("?")[0] === "/api/admin/health" && answer.status === 200).map(({ probe }) => probe.name);
    const listed = [...CHANGED_ON_PURPOSE].filter(([, change]) => "addressLimits" in change).map(([name]) => name);
    expect(health.length).toBeGreaterThan(0);
    expect(listed.sort()).toEqual(health.sort());
  });

  it("holds a listed health answer to its exact change: missing, wrong, or anything beside it, fails (#2173)", () => {
    for (const [name, change] of CHANGED_ON_PURPOSE) {
      if (!("addressLimits" in change)) continue;
      const recorded = answerOf(recording, name);
      expect(recorded, name).toBeDefined();
      if (!recorded) continue;
      type Health = { health: Record<string, unknown> } & Record<string, unknown>;
      const changed = (edit: (body: Health) => void = () => undefined): Answer => {
        const parsed = JSON.parse(recorded.body) as Health;
        parsed.health.addressLimits = change.addressLimits;
        edit(parsed);
        const body = JSON.stringify(parsed);
        const grown = Buffer.byteLength(body) - Buffer.byteLength(recorded.body);
        return { ...recorded, headers: { ...recorded.headers, "content-length": String(Number(recorded.headers["content-length"]) + grown) }, body };
      };
      expect(withoutTheChange(change, changed()), name).toEqual(recorded);
      expect(() => withoutTheChange(change, recorded), name).toThrow("addressLimits");
      expect(() => withoutTheChange(change, changed((b) => { b.health.addressLimits = { ...change.addressLimits, banned: 1 }; })), name).toThrow("addressLimits");
      expect(() => withoutTheChange(change, changed((b) => { b.health.addressLimits = { ...change.addressLimits, state: "ok" }; })), name).toThrow("addressLimits");
      expect(withoutTheChange(change, changed((b) => { b.health.another = 1; })), name).not.toEqual(recorded);
      expect(withoutTheChange(change, changed((b) => { b.another = 1; })), name).not.toEqual(recorded);
      const withCookie = changed();
      withCookie.headers["set-cookie"] = ["x=1"];
      expect(withoutTheChange(change, withCookie), name).not.toEqual(recorded);
      const longer = changed();
      longer.headers["content-length"] = String(Number(longer.headers["content-length"]) + 1);
      expect(withoutTheChange(change, longer), name).not.toEqual(recorded);
    }
  });

  it("holds a listed answer to its exact change: the change missing, or anything beside it, fails", () => {
    for (const [name, change] of CHANGED_ON_PURPOSE) {
      if (!("hasHousehold" in change)) continue;
      const recorded = answerOf(recording, name);
      expect(recorded, name).toBeDefined();
      if (!recorded) continue;
      const { "set-cookie": cleared, ...kept } = recorded.headers;
      const changed = (extra: object = {}): Answer => {
        const body = JSON.stringify({ ...(JSON.parse(recorded.body) as object), hasHousehold: change.hasHousehold, ...extra });
        const grown = Buffer.byteLength(body) - Buffer.byteLength(recorded.body);
        return { ...recorded, headers: { ...kept, "content-length": String(Number(recorded.headers["content-length"]) + grown) }, body };
      };
      expect(cleared !== undefined, name).toBe(change.keepsLandingCookie === true);
      expect(withoutTheChange(change, changed()), name).toEqual(recorded);
      expect(() => withoutTheChange(change, recorded), name).toThrow("hasHousehold");
      expect(() => withoutTheChange(change, changed({ hasHousehold: !change.hasHousehold })), name).toThrow("hasHousehold");
      expect(withoutTheChange(change, changed({ another: 1 })), name).not.toEqual(recorded);
      const withCookie = changed();
      withCookie.headers["set-cookie"] = ["orbit-invited=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax"];
      if (change.keepsLandingCookie) expect(() => withoutTheChange(change, withCookie), name).toThrow("still sets a cookie");
      else expect(withoutTheChange(change, withCookie), name).not.toEqual(recorded);
    }
  });

  it("asked the senders path by POST alone, so its new GET changes no recorded answer", () => {
    const asked = (recording?.answers ?? []).filter(({ probe }) => probe.path.split("?")[0] === "/api/settings/mail-relay/senders");
    expect(asked.map(({ probe }) => probe.method)).toEqual(["POST", "POST", "POST", "POST"]);
    expect(asked.filter(({ answer }) => answer.headers.allow !== undefined)).toEqual([]);
  });

  const replay = async (name: string, probe: Probe): Promise<void> => {
    const expected = recording?.answers.find((one) => one.probe.name === name)?.answer;
    expect(expected, "no recorded answer").toBeDefined();
    const answer = await ask(origin, probe, sessions);
    const change = CHANGED_ON_PURPOSE.get(name);
    if (change) return expect(withoutTheChange(change, answer)).toEqual(expected);
    if (LOCKED_SIGN_INS.has(name)) {
      expect(expected?.status, "the recording keeps the old answer").toBe(429);
      return expect(answer).toEqual(answerOf(recording, "lock: a wrong password, 6 of 7, the account"));
    }
    if (!LOST_VERSION_HEADER.probes.has(name) || expected === undefined) return expect(answer).toEqual(expected);
    /* The one allowed difference: the header may be missing, nothing else may. The recording must still hold it. Its value is the build's own, so one that is there is only held to be a number. */
    const { [LOST_VERSION_HEADER.header]: recorded, ...rest } = expected.headers;
    expect(recorded, "the recording keeps the header").toMatch(/^\d+$/u);
    const { [LOST_VERSION_HEADER.header]: got, ...restGot } = answer.headers;
    if (got !== undefined) expect(got).toMatch(/^\d+$/u);
    expect({ ...answer, headers: restGot }).toEqual({ ...expected, headers: rest });
  };
  const rows = PROBES.map((probe) => [probe.name, probe] as const);
  it.each(rows.slice(0, PROVIDER_FROM))("%s", replay);
  it("starts the second server, with the stand-in provider", startProvider, STARTUP_DEADLINE_MS + 5_000);
  it.each(rows.slice(PROVIDER_FROM))("%s", replay);
});
