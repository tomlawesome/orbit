import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { composeUpCalls, makeFixture, runRepair, scratchDir, stderrLines } from "./repair-test-harness.mjs";

// Issue #2053, written from the design ruling alone: the push-notification key
// file (.orbit-secrets/vapid-private-key) is a required secret. Absent or empty
// is secret-missing (warn), planned manual and never regenerated; wrong type or
// mode is secret-permissions (fail), fixed like any other secret.

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const RUNNING = { db: "running", app: "running" };
const STOPPED = { db: "stopped", app: "stopped" };
const TARGET = "vapid-private-key";
const KEY_BODY = "A".repeat(43); // 43 base64url characters, as the fixture writes it

const MISSING_FINDING = "finding class=secret-missing target=vapid-private-key severity=warn";
const PLAN_ACTION =
  "plan action=manual resolves=secret-missing mutation=none backup=not-required target=vapid-private-key rollback=not-required expect=operator-action";
const GUIDANCE =
  "manual step: vapid-private-key is the push-notification key, and repair never makes one: a new key is half of a pair, and its other half is VAPID_PUBLIC_KEY in .env-orbit. If you kept a copy of the secrets folder, put the file back and every push subscription keeps working: install -m 0600 /path/to/your/copy/vapid-private-key .orbit-secrets/vapid-private-key. If you have no copy, run bash scripts/configure.sh, which makes a new pair and records both halves, then update; browsers that had notifications on must subscribe again. (resolves=secret-missing)";

const keyPath = (targetDir) => join(targetDir, ".orbit-secrets", TARGET);
const lines = (text) => text.split("\n").filter(Boolean);
const mode = (path) => lstatSync(path).mode & 0o777;

// A healthy deployment (the shared fixture already holds a mode-600 key file)
// with the key removed.
function fixtureWithoutKey() {
  const targetDir = makeFixture();
  rmSync(keyPath(targetDir));
  return targetDir;
}

describe("#2053 diagnosis: vapid-private-key is a required secret", () => {
  it("V1. no file: secret-missing (warn), exit 3, nothing written", () => {
    const targetDir = fixtureWithoutKey();
    const result = runRepair(targetDir, ["--check"], RUNNING);
    const out = result.stderr + result.stdout;
    expect(lines(result.stdout), out).toEqual([MISSING_FINDING, expect.stringMatching(/^diagnosis result=attention checked=\d+ skipped=\d+$/u)]);
    expect(result.status, out).toBe(3);
    expect(existsSync(keyPath(targetDir)), out).toBe(false);
  });

  it("V2. empty file, mode 600: the same finding, exit 3", () => {
    const targetDir = makeFixture();
    writeFileSync(keyPath(targetDir), "", { mode: 0o600 });
    chmodSync(keyPath(targetDir), 0o600);
    const result = runRepair(targetDir, ["--check"], RUNNING);
    const out = result.stderr + result.stdout;
    expect(lines(result.stdout), out).toEqual([MISSING_FINDING, expect.stringMatching(/^diagnosis result=attention checked=\d+ skipped=\d+$/u)]);
    expect(result.status, out).toBe(3);
    expect(readFileSync(keyPath(targetDir), "utf8")).toBe("");
  });

  it("V3. no file, --plan: the exact plan lines and guidance, exit 4, file still absent", () => {
    const targetDir = fixtureWithoutKey();
    const result = runRepair(targetDir, ["--plan"], RUNNING);
    const out = result.stderr + result.stdout;
    expect(lines(result.stdout).filter((line) => line.startsWith("plan ")), out).toEqual([PLAN_ACTION, "plan result=manual-required actions=0 manual=1"]);
    expect(result.status, out).toBe(4);
    const stderr = stderrLines(result);
    const at = stderr.indexOf(GUIDANCE);
    expect(at, out).toBeGreaterThanOrEqual(0);
    expect(stderr.filter((line) => line.startsWith("manual step: vapid-private-key")), out).toEqual([GUIDANCE]);
    expect(existsSync(keyPath(targetDir)), out).toBe(false);
  });

  it("V4a. a symlink: secret-permissions (fail), exit 4, no secret-missing", () => {
    const targetDir = makeFixture();
    const real = join(targetDir, "real-vapid-private-key");
    writeFileSync(real, KEY_BODY, { mode: 0o600 });
    rmSync(keyPath(targetDir));
    symlinkSync(real, keyPath(targetDir));
    expectPermissionsFinding(targetDir);
    expect(readlinkSync(keyPath(targetDir))).toBe(real);
  });

  it("V4b. a folder: secret-permissions (fail), exit 4, no secret-missing", () => {
    const targetDir = makeFixture();
    rmSync(keyPath(targetDir));
    mkdirSync(keyPath(targetDir), { mode: 0o700 });
    expectPermissionsFinding(targetDir);
  });

  it("V4c. mode 644: secret-permissions (fail), exit 4, no secret-missing", () => {
    const targetDir = makeFixture();
    chmodSync(keyPath(targetDir), 0o644);
    expectPermissionsFinding(targetDir);
  });

  it("V5. mode 644, --execute --safe-only, answer y: fix-permissions runs; mode 600, bytes unchanged", () => {
    const targetDir = makeFixture();
    chmodSync(keyPath(targetDir), 0o644);
    const result = runRepair(targetDir, ["--execute", "--safe-only"], { ...RUNNING, input: "y\n", env: { ORBIT_REPAIR_PROMPTS: "machine" } });
    const out = result.stderr + result.stdout;
    expect(result.stdout, out).toContain("execute action=fix-permissions resolves=secret-permissions result=done");
    expect(mode(keyPath(targetDir)), out).toBe(0o600);
    expect(readFileSync(keyPath(targetDir), "utf8"), out).toBe(KEY_BODY);
  });

  it("V6. healthy file: no finding for the key, exit 0, checked=21 skipped=0", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, ["--check"], RUNNING);
    const out = result.stderr + result.stdout;
    expect(result.stdout, out).not.toContain("target=vapid-private-key");
    expect(lines(result.stdout), out).toEqual(["diagnosis result=healthy checked=21 skipped=0"]);
    expect(result.status, out).toBe(0);
  });
});

describe("#2053 repair never makes the key", () => {
  it("V7. no file, --execute --dangerous with the word offered: skipped, no file, no restart, no regenerate-secret for it", () => {
    const targetDir = fixtureWithoutKey();
    const result = runRepair(targetDir, ["--execute", "--dangerous"], { ...RUNNING, input: "regenerate\n", env: { ORBIT_REPAIR_PROMPTS: "machine" } });
    const out = result.stderr + result.stdout;
    expect(result.stdout, out).toContain("execute action=manual resolves=secret-missing result=skipped");
    expect(existsSync(keyPath(targetDir)), out).toBe(false);
    expect(result.argv.filter((line) => /(^|\s)restart(\s|$)/u.test(line)), out).toEqual([]);
    expect(composeUpCalls(result), out).toEqual([]);
    expect(lines(result.stdout).filter((line) => line.includes("regenerate-secret") && line.includes(TARGET)), out).toEqual([]);
  });

  it("V8. no file and session-secret missing, --plan: session-secret regenerated, the key manual", () => {
    const targetDir = fixtureWithoutKey();
    rmSync(join(targetDir, ".orbit-secrets", "session-secret"));
    const result = runRepair(targetDir, ["--plan"], RUNNING);
    const out = result.stderr + result.stdout;
    const plan = lines(result.stdout).filter((line) => line.startsWith("plan "));
    expect(plan.filter((line) => /^plan action=regenerate-secret resolves=secret-missing .*target=session-secret( |$)/u.test(line)), out).toHaveLength(1);
    expect(plan, out).toContain(PLAN_ACTION);
    expect(plan.filter((line) => line.startsWith("plan action=regenerate-secret") && line.includes(TARGET)), out).toEqual([]);
    expect(plan.at(-1), out).toBe("plan result=ready actions=1 manual=1");
  });

  it("V9. no file, services stopped: services-not-running planned manual, stderr names secret-missing, no compose up", () => {
    const targetDir = fixtureWithoutKey();
    const plan = runRepair(targetDir, ["--plan"], STOPPED);
    const out = plan.stderr + plan.stdout;
    expect(plan.stdout, out).toContain(PLAN_ACTION);
    expect(plan.stdout, out).toContain("plan action=manual resolves=services-not-running");
    expect(plan.stdout, out).not.toContain("plan action=start-services");
    expect(plan.stderr, out).toContain("secret-missing");
    const executed = runRepair(targetDir, ["--execute", "--safe-only"], STOPPED);
    expect(composeUpCalls(executed), executed.stderr + executed.stdout).toEqual([]);
    expect(existsSync(keyPath(targetDir))).toBe(false);
  });

  it("V10. no file, folder moved: recreate-services is not planned", () => {
    const targetDir = fixtureWithoutKey();
    const scratch = scratchDir();
    const labelsPath = join(scratch, "labels");
    writeFileSync(labelsPath, `${join(scratch, "old-orbit-folder")}\n`);
    const state = { ...RUNNING, docker: { workingDirLabelsPath: labelsPath } };
    const check = runRepair(targetDir, ["--check"], state);
    expect(check.stdout, check.stderr + check.stdout).toContain("finding class=folder-moved target=deployment severity=fail");
    expect(check.stdout).toContain(MISSING_FINDING);
    const plan = runRepair(targetDir, ["--plan"], state);
    expect(plan.stdout, plan.stderr + plan.stdout).not.toContain("plan action=recreate-services");
    expect(plan.stdout).toContain("plan action=manual resolves=folder-moved");
    const executed = runRepair(targetDir, ["--execute", "--safe-only"], state);
    expect(composeUpCalls(executed)).toEqual([]);
  });

  it("V11. no file: the same finding whether VAPID_SUBJECT is set or not", () => {
    const withoutSubject = fixtureWithoutKey();
    const withSubject = fixtureWithoutKey();
    // Push fully configured, as the installer writes it, so no configuration
    // finding joins in: only the key file is absent.
    appendFileSync(
      join(withSubject, ".env-orbit"),
      "VAPID_SUBJECT=mailto:ops@example.invalid\nVAPID_PUBLIC_KEY=BPlaceholderPublicKeyForTestsOnly0000000000000000000000000000000000000000000000000000000\nVAPID_PRIVATE_KEY_FILE=/run/orbit-secrets/orbit-vapid-private-key\n",
    );
    for (const targetDir of [withoutSubject, withSubject]) {
      const result = runRepair(targetDir, ["--check"], RUNNING);
      const out = result.stderr + result.stdout;
      expect(result.stdout, out).toContain(MISSING_FINDING);
      expect(result.stdout, out).not.toContain("class=secret-permissions");
      expect(result.status, out).toBe(3);
    }
  });

  it("V12. secrets folder mode 755: secrets-directory-invalid only, no finding for the key", () => {
    const targetDir = makeFixture();
    rmSync(keyPath(targetDir));
    chmodSync(join(targetDir, ".orbit-secrets"), 0o755);
    const result = runRepair(targetDir, ["--check"], RUNNING);
    const out = result.stderr + result.stdout;
    expect(result.stdout, out).toContain("finding class=secrets-directory-invalid");
    expect(result.stdout, out).not.toContain("target=vapid-private-key");
  });
});

function expectPermissionsFinding(targetDir) {
  const result = runRepair(targetDir, ["--check"], RUNNING);
  const out = result.stderr + result.stdout;
  expect(result.stdout, out).toContain("finding class=secret-permissions target=vapid-private-key severity=fail");
  expect(result.stdout, out).not.toContain("class=secret-missing");
  expect(result.status, out).toBe(4);
}
