import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { recreateFolder, runOwner } from "./repair-owner-fixtures.mjs";
import { privShims } from "./repair-priv-shims.mjs";
import { FIXTURE_IMAGE, makeFixture, runRepair, stderrLines } from "./repair-test-harness.mjs";

// #1990, item 1: while `update-unfinished` stands, Repair turns every other finding's action to `manual`. A finding
// held only for that reason prints one line, the same for every class, in place of "resolve  first" with no name,
// the document key's text for another secret, or nothing. A finding that is manual by itself keeps its own guidance.
// Written from the specification alone, before the change.
//
// Choice made here: what a run of --execute prints is checked as one shared line for each `plan action=manual` and
// each `execute action=manual` line of the class, since the plan is printed first and the report after it.

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 2 });

const RUNNING = { db: "running", app: "running" };
const STOPPED = { db: "stopped", app: "stopped" };
const NEW_IMAGE = `ghcr.io/tomlawesome/orbit@sha256:${"c".repeat(64)}`;
const STAGING = ".orbit-install-staging.abc123";
const EXECUTE = ["--execute", "--safe-only"];
const HELD = (cls) =>
  `manual step: an update in this folder has not finished; finish it first (see the update-unfinished line), then re-run repair, which plans this after it (resolves=${cls})`;
const DOCUMENT_KEY =
  "manual step: the missing document-kek cannot be safely regenerated while a document volume is retained; restore the original key from backup, or knowingly accept the retained documents are unreadable, before creating a new key (resolves=secret-missing)";
const DOCUMENT_VOLUME = { volumeLsFailFilter: "orbit-documents-data" };

/** An unfinished update: a dead record in `state` beside its backup. */
function unfinished(targetDir, state = "started") {
  const folder = join(targetDir, "orbit-install-backups", "20261127T101500Z");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const backup = join(targetDir, "backups", "orbit-20261127-101500.tar");
  mkdirSync(join(targetDir, "backups"), { recursive: true });
  writeFileSync(backup, "fake Orbit backup bundle\n", { mode: 0o600 });
  writeFileSync(join(folder, "update-record"), `from-image=${FIXTURE_IMAGE}\nto-image=${NEW_IMAGE}\nbackup=${backup}\nstate=${state}\n`, { mode: 0o600 });
  return targetDir;
}
/** The one held folder with an action still planned: a signed whole copy of the new files beside a `committed` record. */
function restorable(targetDir) {
  unfinished(targetDir, "committed");
  const original = join(targetDir, STAGING, "rollback", "original");
  for (const dir of [join(targetDir, STAGING), dirname(original), original]) mkdirSync(dir, { mode: 0o700 });
  for (const name of [".env-orbit", "docker-compose.yml", ".env-orbit.example", ".orbit-secrets"]) {
    cpSync(join(targetDir, name), join(original, name), { recursive: true, preserveTimestamps: true });
  }
  chmodSync(join(original, ".orbit-secrets"), 0o700);
  const env = join(original, ".env-orbit");
  writeFileSync(env, readFileSync(env, "utf8").replace(/^ORBIT_IMAGE=.*$/mu, `ORBIT_IMAGE=${NEW_IMAGE}`));
  // Every managed path the folder holds is in the copy, so putting it back takes nothing away.
  mkdirSync(join(original, "scripts"), { mode: 0o755 });
  for (const name of ["repair.sh", "configure.sh", "installer-ui.sh"]) cpSync(join(targetDir, "scripts", name), join(original, "scripts", name), { preserveTimestamps: true });
  writeFileSync(join(targetDir, STAGING, "rollback", "original.whole"), "", { mode: 0o600 });
  return targetDir;
}

const secret = (targetDir, name) => join(targetDir, ".orbit-secrets", name);
const manualLines = (result, cls) => result.stdout.split("\n").filter((line) => new RegExp(`^(plan|execute) action=manual resolves=${cls} `, "u").test(line));
const guidance = (result, cls) => stderrLines(result).filter((line) => line.endsWith(`(resolves=${cls})`));
/** Held: each manual line of the class has the shared line and nothing else. */
function expectShared(result, cls) {
  const lines = manualLines(result, cls);
  expect(lines.length, `${cls} is reported manual\n${result.stdout}`).toBeGreaterThan(0);
  expect(guidance(result, cls), result.stderr).toEqual(lines.map(() => HELD(cls)));
  expect(result.stderr).not.toContain("resolve  first");
}
const plan = (targetDir, state) => {
  const result = runRepair(targetDir, ["--plan"], state);
  expect(result.stdout, "the update stands").toContain("plan action=manual resolves=update-unfinished");
  return result;
};

describe("repair.sh --plan: findings held only by an unfinished update print the one shared line (#1990)", () => {
  it("services not running: once, and never \"resolve  first\" with no name", () => {
    const result = plan(unfinished(makeFixture()), STOPPED);
    expectShared(result, "services-not-running");
    expect(guidance(result, "services-not-running")).toHaveLength(1);
  });

  it("folder moved: the same", () => {
    const { targetDir, state } = recreateFolder();
    const result = plan(unfinished(targetDir), state);
    expectShared(result, "folder-moved");
    expect(guidance(result, "folder-moved")).toHaveLength(1);
  });

  it("a missing secret that is not the document key: the shared line, never the document key's text", () => {
    const targetDir = unfinished(makeFixture());
    rmSync(secret(targetDir, "session-secret"));
    const result = plan(targetDir, RUNNING);
    expectShared(result, "secret-missing");
    expect(result.stderr).not.toContain("the missing document-kek");
  });

  it("the document key missing with no document volume kept (its own action is to make one): the shared line, not the document key's text", () => {
    const targetDir = unfinished(makeFixture());
    rmSync(secret(targetDir, "document-kek"));
    const result = plan(targetDir, RUNNING);
    expectShared(result, "secret-missing");
    expect(result.stderr).not.toContain("the missing document-kek");
  });

  it("a class that printed nothing at all when held (a secret's wrong mode): the shared line", () => {
    const targetDir = unfinished(makeFixture());
    chmodSync(secret(targetDir, "postgres-password"), 0o644);
    expectShared(plan(targetDir, RUNNING), "secret-permissions");
  });
});

describe("repair.sh --plan: a finding manual by itself keeps its own guidance while an update is unfinished (#1990)", () => {
  it.each([
    ["the document key missing with a document volume kept", (dir) => rmSync(secret(dir, "document-kek")), { docker: DOCUMENT_VOLUME }, "secret-missing", DOCUMENT_KEY],
    ["the identity provider's secret missing", (dir) => {
      const env = join(dir, ".env-orbit");
      writeFileSync(env, readFileSync(env, "utf8").replace(/^OIDC_CLIENT_SECRET=.*$/mu, "OIDC_CLIENT_SECRET_FILE=/run/orbit-secrets/oidc-client-secret"), { mode: 0o600 });
      rmSync(secret(dir, "oidc-client-secret"));
    }, {}, "secret-missing", "manual step: oidc-client-secret is issued by your identity provider, not generated by Orbit;"],
    ["the push key missing", (dir) => rmSync(secret(dir, "vapid-private-key")), {}, "secret-missing", "manual step: vapid-private-key is the push-notification key,"],
    ["a container that keeps restarting", () => {}, { app: "restarting" }, "service-restarting", "manual step: the orbit-app container keeps restarting;"],
  ])("%s: the same line as with no update", (_label, provoke, extra, cls, words) => {
    const make = () => {
      const targetDir = makeFixture();
      provoke(targetDir);
      return targetDir;
    };
    const state = { ...RUNNING, ...extra };
    const free = guidance(runRepair(make(), ["--plan"], state), cls);
    expect(free).toHaveLength(1);
    expect(free[0]).toContain(words);
    expect(guidance(plan(unfinished(make()), state), cls)).toEqual(free);
  });

  it("services not running behind another fault: still names that fault", () => {
    const targetDir = unfinished(makeFixture());
    rmSync(secret(targetDir, "session-secret"));
    const lines = guidance(plan(targetDir, STOPPED), "services-not-running");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("; resolve secret-missing first, then re-run repair (resolves=services-not-running)");
  });
});

describe("repair.sh --execute: the report after the run says the same (#1990)", () => {
  it("nothing it may do: the skipped entry has the shared line", () => {
    const result = runRepair(unfinished(makeFixture()), EXECUTE, STOPPED);
    expect(result.stdout).toContain("execute action=manual resolves=services-not-running result=skipped");
    expectShared(result, "services-not-running");
  });

  it.each([
    ["declined", "n\n", "execution result=declined"],
    ["confirmed", "y\n", "execute action=restore-transaction resolves=staging-evidence-present result=done"],
  ])("beside the one action still allowed, %s: the held entry has the shared line", (_label, input, word) => {
    const targetDir = restorable(makeFixture());
    const result = runOwner(targetDir, { shims: privShims(targetDir, { root: false }), state: STOPPED, args: EXECUTE, input, env: { ORBIT_REPAIR_PROMPTS: "machine" } });
    expect(result.stdout, result.stderr).toContain(word);
    expect(existsSync(join(targetDir, STAGING))).toBe(input === "n\n");
    expectShared(result, "services-not-running");
  });
});

describe("repair.sh --plan with no unfinished update (#1990, control)", () => {
  it("the shared line is never printed, and services not running are planned to start", () => {
    const targetDir = makeFixture();
    chmodSync(secret(targetDir, "postgres-password"), 0o644);
    const held = runRepair(targetDir, ["--plan"], STOPPED);
    expect(held.stderr).toContain("; resolve secret-permissions first, then re-run repair (resolves=services-not-running)");
    expect(held.stderr).not.toContain("an update in this folder has not finished");
    expect(runRepair(makeFixture(), ["--plan"], STOPPED).stdout).toContain("plan action=start-services resolves=services-not-running");
  });
});
