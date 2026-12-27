/**
 * #1326, slice 6b: what a browser gets from the pages that sign people in and
 * let them into a household, on a real server. Written down from the code that
 * called the engine directly, so it holds the same lines before and after the
 * pages ask the API instead: every `Set-Cookie`, the status and the address.
 *
 * The harness of tests/integration/api-answers-1326.test.ts: the real shim
 * beside the real adapter output, on a database of its own. Needs the built
 * app (`pnpm --filter orbit-web build`); run through
 * `node scripts/test-integration.mjs tests/integration/shell-cookies-1326.test.ts`.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDatabase, getDb } from "@/db";
import { mailInSecrets, mailSending, sessions, signInApprovals } from "@/db/schema";
import { hashPassword } from "@/lib/auth/password";
import { sendHouseholdInvitation } from "@/server/invitations";
import { createLocalUser } from "@/server/local-credentials";
import { until } from "../../scripts/test-wait.mjs";
import { cleanupIntegrationEnvironment, createIntegrationFixture, type IntegrationFixture } from "./support/fixtures";
import { createMigrationTestDatabase, runMigrations, type MigrationTestDatabase } from "./support/migration-fixture";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const buildDirectory = join(repo, "web", "build");
const shimCopy = join(buildDirectory, `orbit-shell-cookies-${randomUUID().slice(0, 8)}.mjs`);
const documentsRoot = mkdtempSync(join(tmpdir(), "orbit-shell-cookies-"));
const callersDatabaseUrl = process.env.DATABASE_URL;
/** The proxy header this server reads the reader's address from, so a test can say who asks. */
const ADDRESS_HEADER = "x-test-address";

let ownDatabase: MigrationTestDatabase | undefined;
let child: ChildProcess | undefined;
let output = "";
let origin = "";
let fixture: IntegrationFixture;

const freePort = (): Promise<number> => new Promise((resolve, reject) => {
  const probe = net.createServer().once("error", reject);
  probe.listen(0, "127.0.0.1", () => {
    const { port } = probe.address() as net.AddressInfo;
    probe.close(() => resolve(port));
  });
});

beforeAll(async () => {
  if (!existsSync(join(buildDirectory, "index.js"))) throw new Error("web/build/index.js is missing: build the app first (pnpm --filter orbit-web build)");
  await closeDatabase();
  ownDatabase = await createMigrationTestDatabase("shell_cookies");
  await runMigrations(ownDatabase.url, join(repo, "drizzle"));
  process.env.DATABASE_URL = ownDatabase.url;
  fixture = await createIntegrationFixture("shell-cookies");

  copyFileSync(join(repo, "scripts", "web-server.mjs"), shimCopy);
  const port = await freePort();
  origin = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("ORBIT_"))),
    APP_URL: origin,
    ORIGIN: origin,
    HOST: "127.0.0.1",
    PORT: String(port),
    ADDRESS_HEADER,
    DOCUMENTS_ROOT: documentsRoot,
    DOCUMENTS_QUARANTINE_ROOT: join(documentsRoot, "quarantine"),
    WORKER_ENABLED: "false",
    ORBIT_CONFIG_SCHEMA_VERSION: "1",
  };
  for (const name of ["SOCKET_PATH", "LISTEN_PID", "LISTEN_FDS", "TIKA_URL"]) delete env[name];
  child = spawn(process.execPath, [shimCopy], { cwd: join(repo, "web"), env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout?.on("data", (chunk) => (output += chunk));
  child.stderr?.on("data", (chunk) => (output += chunk));
  const exited = new Promise<string>((resolve) => child?.once("exit", (code) => resolve(`the app exited with ${code}; output:\n${output}`)));
  await until("the app is ready", () => fetch(`${origin}/api/health`).then((answer) => answer.ok, () => false), { unless: exited });
}, 65_000);

afterAll(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise((resolve) => child?.once("exit", resolve));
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

/** One page as a browser asks for it: what it is sent back, its cookies as whole lines. */
async function open(path: string, cookie = "", address = "192.0.2.1") {
  const answer = await fetch(`${origin}${path}`, {
    redirect: "manual",
    headers: { accept: "text/html", [ADDRESS_HEADER]: address, ...(cookie ? { cookie } : {}) },
  });
  return { status: answer.status, location: answer.headers.get("location"), cookies: answer.headers.getSetCookie(), body: await answer.text() };
}

/** What the browser is told, without the page. */
async function told(path: string, cookie = "") {
  const { status, location, cookies } = await open(path, cookie);
  return { status, location, cookies };
}

/** An invitation to this address, by the token its mail carries. */
async function invite(email: string): Promise<string> {
  let text = "";
  await sendHouseholdInvitation(fixture.users.owner.id, fixture.household.id, email, { mailer: { async sendEmail(mail) { text = mail.text; } } });
  const token = /\/invite\/(\S+)/u.exec(text)?.[1];
  if (!token) throw new Error("the invitation mail carried no link");
  return token;
}

const INVITATION_CLEARED = "orbit-invite=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax";
const LANDING = "orbit-invited=1; Max-Age=120; Path=/; HttpOnly; SameSite=Lax";

describe("the link in an invitation mail, as the browser sees it (#1326)", () => {
  it("open, signed out: the invitation is remembered for an hour and the reader goes to sign in", async () => {
    const token = await invite(`open-${randomUUID()}@example.invalid`);
    expect(await told(`/invite/${token}`)).toEqual({
      status: 303,
      location: "/api/auth/login",
      cookies: [`orbit-invite=${token}; Max-Age=3600; Path=/; HttpOnly; SameSite=Lax`],
    });
  });

  it.each([
    ["joined", "outsider"],
    ["already_member", "member"],
  ] as const)("%s: the remembered invitation is spent, the landing is marked, and the reader goes to the arrival", async (_state, who) => {
    const token = await invite(fixture.users[who].email);
    const { headers } = await fixture.session(who);
    const cookie = `${headers.cookie}; orbit-invite=${token}`;
    expect(await told(`/invite/${token}`, cookie)).toEqual({ status: 303, location: "/", cookies: [INVITATION_CLEARED, LANDING] });

    // And the arrival is served, once the browser has done as it was told: the landing is not a redirect home.
    expect(await told("/", `${headers.cookie}; orbit-invited=1`)).toEqual({ status: 200, location: null, cookies: [] });
    expect(await told("/", headers.cookie)).toEqual({ status: 303, location: "/home", cookies: [] });
  });

  it("mismatch: the remembered invitation is spent, nothing else is set, and the page is drawn", async () => {
    const token = await invite(`somebody-else-${randomUUID()}@example.invalid`);
    const { headers } = await fixture.session("secondOwner");
    expect(await told(`/invite/${token}`, headers.cookie)).toEqual({ status: 200, location: null, cookies: [INVITATION_CLEARED] });
  });

  it("an unknown token: signed out nothing is set; signed in the remembered invitation is spent all the same", async () => {
    expect(await told("/invite/nobody-was-sent-this")).toEqual({ status: 200, location: null, cookies: [] });
    const { headers } = await fixture.session("secondOwner");
    expect(await told("/invite/nobody-was-sent-this", headers.cookie)).toEqual({ status: 200, location: null, cookies: [INVITATION_CLEARED] });
  });
});

describe("a session that has run out (#1326)", () => {
  it("is sent to the door from a gated screen and served the arrival at /, with no cookie touched", async () => {
    for (const [path, status, location] of [["/settings?tab=mail", 303, "/login?returnTo=%2Fsettings%3Ftab%3Dmail"], ["/", 200, null]] as const) {
      const session = await fixture.session("member");
      await fixture.expireSession(session);
      expect(await told(path, session.headers.cookie), path).toEqual({ status, location, cookies: [] });
      expect(await getDb().select().from(sessions).where(eq(sessions.id, session.sessionId)), "the row is cleaned up").toEqual([]);
    }
  });
});

describe("the address a sign-in is judged on (#1326)", () => {
  it("is the reader's own, after a page was opened from another: the approval page names it", async () => {
    const email = `address-${randomUUID()}@example.invalid`;
    const password = "a-correct-local-password";
    const account = await createLocalUser({ email, displayName: "Address Probe", passwordHash: await hashPassword(password) });
    /* Outgoing mail is set up, which is what asks for an approval. Its stored
       password cannot be opened, so nothing is ever sent. */
    const [secret] = await getDb().insert(mailInSecrets).values({
      kind: "smtp_password", ciphertext: Buffer.from("fake"), envelopeVersion: 1, contentIv: "fake", contentAuthTag: "fake", wrappedDek: "fake", wrapIv: "fake", wrapAuthTag: "fake", keyId: "fake",
    }).returning({ id: mailInSecrets.id });
    await getDb().insert(mailSending).values({ via: "account", host: "smtp.example.test", accountUser: "orbit-test", senderName: "Orbit", senderAddress: "orbit@example.test", passwordSecretId: secret.id, source: "ui" });

    expect((await open("/", "", "203.0.113.7")).status).toBe(200);
    const typed = await fetch(`${origin}/api/auth/local/login`, {
      method: "POST",
      headers: { origin, "content-type": "application/json", [ADDRESS_HEADER]: "203.0.113.9" },
      body: JSON.stringify({ email, password }),
    });
    expect(await typed.json()).toMatchObject({ authenticated: false, pending: expect.any(Object) });

    /* The link's token is in the mail alone, so this one is put in its place. */
    const token = "the-token-of-this-test";
    await getDb().update(signInApprovals).set({ tokenHash: createHash("sha256").update(token).digest("hex") }).where(eq(signInApprovals.userId, account.id));
    const page = await open(`/approve/${token}`, "", "203.0.113.8");
    expect(page).toMatchObject({ status: 200, cookies: [] });
    expect(page.body).toContain("From 203.0.113.9");
    expect(page.body).not.toMatch(/203\.0\.113\.[78]/u);
  });
});
