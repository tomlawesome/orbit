import { chmodSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import {
  composeUpCalls,
  makeFixture,
  runRepair,
  runRepairBetweenPlanAndExecute,
  scratchDir,
} from "./repair-test-harness.mjs";

// Issue #2015, the parts repair-local-oidc-2015.test.mjs does not reach:
//  A. with OIDC off and no oidc-client-secret file, repair's start steps
//     (start-services, and recreate-services, whose execution-time secrets
//     check is secrets_all_ok_now) are not refused on account of that secret;
//     with ORBIT_AUTH_OIDC=true and no file they still are.
//  B. the fail-closed branches: a .env-orbit repair cannot trust or read, or a
//     setting it does not read as plain `ORBIT_AUTH_OIDC=<value>`, keeps the
//     missing oidc-client-secret a finding.
// Same harness as repair-start-services.test.mjs and
// repair-preconditions-1804.test.mjs (repair-test-harness.mjs).

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const STOPPED = { db: "stopped", app: "stopped" };
const RUNNING = { db: "running", app: "running" };
const SECRET_FINDING = "finding class=secret-missing target=oidc-client-secret";

// A deployment whose provider settings are kept but whose oidc-client-secret
// file is absent, with `authLines` added to .env-orbit.
function makeNoOidcSecretFixture(authLines = [], { emptyFile = false } = {}) {
  const targetDir = makeFixture();
  const envPath = join(targetDir, ".env-orbit");
  writeFileSync(envPath, readFileSync(envPath, "utf8") + authLines.map((line) => `${line}\n`).join(""));
  chmodSync(envPath, 0o600);
  rmSync(join(targetDir, ".orbit-secrets", "oidc-client-secret"));
  if (emptyFile) {
    // The placeholder itself: an empty file, mode 600 (#2015 ruling).
    writeFileSync(join(targetDir, ".orbit-secrets", "oidc-client-secret"), "");
    chmodSync(join(targetDir, ".orbit-secrets", "oidc-client-secret"), 0o600);
  }
  return targetDir;
}

function movedFolderWorld() {
  const scratch = scratchDir();
  const oldDir = join(scratch, "old-orbit-folder");
  const labelsPath = join(scratch, "labels");
  writeFileSync(labelsPath, `${oldDir}\n`);
  return { docker: { workingDirLabelsPath: labelsPath } };
}

describe("A. repair starts a stopped deployment with an empty oidc-client-secret, and refuses with none (#2015)", () => {
  // Ruling (note 79990): with no file the finding is secret-placeholder-missing,
  // a start precondition, so the start is planned manual and never run.
  it.each([
    ["absent", []],
    ["empty", ["ORBIT_AUTH_OIDC="]],
    ["false", ["ORBIT_AUTH_OIDC=false"]],
  ])("ORBIT_AUTH_OIDC %s, no file: start-services is planned manual and does not run", (_label, authLines) => {
    const targetDir = makeNoOidcSecretFixture(authLines);
    const plan = runRepair(targetDir, ["--plan"], STOPPED);
    expect(plan.stdout).not.toContain("plan action=start-services");
    expect(plan.stdout).toContain("plan action=manual resolves=services-not-running");
    expect(plan.stderr).toContain("resolve secret-placeholder-missing first, then re-run repair");

    const result = runRepair(targetDir, ["--execute", "--safe-only"], STOPPED);
    expect(result.stdout).not.toContain("execute action=start-services");
    expect(composeUpCalls(result)).toEqual([]);
    expect(result.stateOf("orbit-db")).toBe("stopped");
  });

  it.each([
    ["absent", []],
    ["empty", ["ORBIT_AUTH_OIDC="]],
    ["false", ["ORBIT_AUTH_OIDC=false"]],
  ])("ORBIT_AUTH_OIDC %s, empty file: start-services is planned and runs", (_label, authLines) => {
    const targetDir = makeNoOidcSecretFixture(authLines, { emptyFile: true });
    const plan = runRepair(targetDir, ["--plan"], STOPPED);
    expect(plan.stdout).toContain("plan action=start-services resolves=services-not-running");
    expect(plan.stdout).not.toContain("plan action=manual");
    expect(plan.stdout + plan.stderr).not.toContain("oidc-client-secret");

    const result = runRepair(targetDir, ["--execute", "--safe-only"], STOPPED);
    expect(result.stdout).toContain("execute action=start-services resolves=services-not-running result=done");
    expect(result.stdout).toContain("execution result=complete done=1 failed=0");
    expect(result.stdout + result.stderr).not.toContain("oidc-client-secret");
    expect(composeUpCalls(result)).toHaveLength(1);
    expect(result.stateOf("orbit-db")).toBe("running");
    expect(result.status).toBe(0);
  });

  it("ORBIT_AUTH_OIDC=true: the missing secret still blocks the start (planned manual, no compose up)", () => {
    const targetDir = makeNoOidcSecretFixture(["ORBIT_AUTH_OIDC=true"]);
    const plan = runRepair(targetDir, ["--plan"], STOPPED);
    expect(plan.stdout).not.toContain("plan action=start-services");
    expect(plan.stdout).toContain("plan action=manual resolves=services-not-running");
    expect(plan.stderr).toContain("secret-missing");

    const result = runRepair(targetDir, ["--execute", "--safe-only"], STOPPED);
    expect(result.stdout).not.toContain("execute action=start-services");
    expect(composeUpCalls(result)).toEqual([]);
    expect(result.stateOf("orbit-db")).toBe("stopped");
  });

  // recreate-services re-checks every secret at execution (secrets_all_ok_now):
  // the file is removed after the plan, so only that check can refuse.
  it.each([
    ["absent", []],
    ["false", ["ORBIT_AUTH_OIDC=false"]],
  ])("ORBIT_AUTH_OIDC %s, no file: recreate-services is not planned (secret-placeholder-missing blocks it)", async (_label, authLines) => {
    const targetDir = makeNoOidcSecretFixture(authLines);
    const world = movedFolderWorld();
    const result = await runRepairBetweenPlanAndExecute(
      targetDir,
      ["--execute", "--safe-only"],
      { ...RUNNING, docker: world.docker },
      () => {},
    );
    expect(result.stdout).not.toContain("plan action=recreate-services");
    expect(result.stdout).not.toContain("execute action=recreate-services");
    expect(composeUpCalls(result)).toEqual([]);
  });

  it.each([
    ["absent", []],
    ["false", ["ORBIT_AUTH_OIDC=false"]],
  ])("ORBIT_AUTH_OIDC %s, empty file: recreate-services is not refused at execution", async (_label, authLines) => {
    const targetDir = makeNoOidcSecretFixture(authLines, { emptyFile: true });
    const world = movedFolderWorld();
    const result = await runRepairBetweenPlanAndExecute(
      targetDir,
      ["--execute", "--safe-only"],
      { ...RUNNING, docker: world.docker },
      () => {},
    );
    expect(result.stdout).toContain("plan action=recreate-services resolves=folder-moved");
    expect(result.stdout).toContain("execute action=recreate-services resolves=folder-moved result=done");
    expect(result.stderr).not.toContain("a secret is missing or has the wrong permissions");
    expect(composeUpCalls(result)).toHaveLength(1);
    expect(result.status).toBe(0);
  });

  it("ORBIT_AUTH_OIDC=true: recreate-services is still refused at execution when the secret vanishes after the plan", async () => {
    const targetDir = makeFixture();
    const envPath = join(targetDir, ".env-orbit");
    writeFileSync(envPath, readFileSync(envPath, "utf8") + "ORBIT_AUTH_OIDC=true\n");
    chmodSync(envPath, 0o600);
    const world = movedFolderWorld();
    const result = await runRepairBetweenPlanAndExecute(
      targetDir,
      ["--execute", "--safe-only"],
      { ...RUNNING, docker: world.docker },
      () => rmSync(join(targetDir, ".orbit-secrets", "oidc-client-secret")),
    );
    expect(result.stdout).toContain("plan action=recreate-services resolves=folder-moved");
    expect(result.stdout).toContain("execute action=recreate-services resolves=folder-moved result=failed");
    expect(result.stderr).toContain("a secret is missing or has the wrong permissions");
    expect(composeUpCalls(result)).toEqual([]);
    expect(result.status).toBe(4);
  });
});

describe("B. fail closed: a .env-orbit repair cannot trust or read keeps the secret required (#2015)", () => {
  function expectSecretMissing(result) {
    const out = result.stderr + result.stdout;
    expect(result.stdout, out).toContain(SECRET_FINDING);
  }

  it("1. .env-orbit not owner-only (mode 644), ORBIT_AUTH_OIDC=false: secret-missing", () => {
    const targetDir = makeNoOidcSecretFixture(["ORBIT_AUTH_OIDC=false"]);
    chmodSync(join(targetDir, ".env-orbit"), 0o644);
    expectSecretMissing(runRepair(targetDir, ["--check"], {}));
  });

  it.skipIf(process.getuid?.() === 0)("2. .env-orbit unreadable (mode 000), ORBIT_AUTH_OIDC=false: secret-missing (skipped as root, which reads any file)", () => {
    const targetDir = makeNoOidcSecretFixture(["ORBIT_AUTH_OIDC=false"]);
    chmodSync(join(targetDir, ".env-orbit"), 0o000);
    try {
      expectSecretMissing(runRepair(targetDir, ["--check"], {}));
    } finally {
      chmodSync(join(targetDir, ".env-orbit"), 0o600);
    }
  });

  it("3. .env-orbit is a symlink, ORBIT_AUTH_OIDC=false: secret-missing", () => {
    const targetDir = makeNoOidcSecretFixture(["ORBIT_AUTH_OIDC=false"]);
    const envPath = join(targetDir, ".env-orbit");
    const realPath = join(targetDir, "real-env-orbit");
    writeFileSync(realPath, readFileSync(envPath, "utf8"), { mode: 0o600 });
    rmSync(envPath);
    symlinkSync(realPath, envPath);
    expectSecretMissing(runRepair(targetDir, ["--check"], {}));
  });

  // DECISION (test writer): the specification does not say how an `export`
  // line is read. repair.sh reads only `ORBIT_AUTH_OIDC=` at the start of a
  // line, so an `export ORBIT_AUTH_OIDC=false` line is not taken as "off" and
  // the secret stays required. This pins what the script does today.
  it("4. `export ORBIT_AUTH_OIDC=false`: not read as off, secret-missing (current behaviour)", () => {
    const targetDir = makeNoOidcSecretFixture(["export ORBIT_AUTH_OIDC=false"]);
    expectSecretMissing(runRepair(targetDir, ["--check"], {}));
  });
});
