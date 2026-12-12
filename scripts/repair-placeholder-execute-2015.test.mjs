import { chmodSync, existsSync, lstatSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";

import { RUNNING, STOPPED, runOwner } from "./repair-owner-fixtures.mjs";
import { UID, privShims, realTool } from "./repair-priv-shims.mjs";
import { composeUpCalls, makeFixture, runRepair, runRepairBetweenPlanAndExecute, scratchDir } from "./repair-test-harness.mjs";

// Issue #2015, design ruling section 4 and tests E1-E7, with the owner's answer O1a (note 84196):
// restore-secret-placeholder joins the stage-one safe batch. Written from the ruling, not from repair.sh.

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 2 });

const OFF = ["ORBIT_AUTH_OIDC=false"];
const DONE_LINE = "execute action=restore-secret-placeholder resolves=secret-placeholder-missing result=done";
const FAILED_LINE = "execute action=restore-secret-placeholder resolves=secret-placeholder-missing result=failed";

/** A full harness folder, single sign-on off by the given lines, with no oidc-client-secret file. */
function folderWithoutFile(authLines = OFF) {
  const targetDir = makeFixture();
  const envPath = join(targetDir, ".env-orbit");
  writeFileSync(envPath, readFileSync(envPath, "utf8") + authLines.map((line) => `${line}\n`).join(""));
  chmodSync(envPath, 0o600);
  rmSync(join(targetDir, ".orbit-secrets", "oidc-client-secret"));
  return targetDir;
}

const secretsDir = (targetDir) => join(targetDir, ".orbit-secrets");
const secretPath = (targetDir) => join(secretsDir(targetDir), "oidc-client-secret");
const lines = (text) => text.split("\n");
const stagingLeft = (targetDir) => readdirSync(secretsDir(targetDir)).filter((name) => name.startsWith(".installing."));

function expectEmptyPlaceholder(targetDir) {
  const st = lstatSync(secretPath(targetDir));
  expect(st.isFile() && !st.isSymbolicLink(), "not a regular file").toBe(true);
  expect(st.size).toBe(0);
  expect((st.mode & 0o777).toString(8)).toBe("600");
  expect(stagingLeft(targetDir)).toEqual([]);
}

function expectNoServiceChange(result, restartLogPath) {
  expect(existsSync(restartLogPath) ? readFileSync(restartLogPath, "utf8").trim() : "", "a container was restarted").toBe("");
  const changing = result.argv.filter((line) => /\b(restart|stop|kill)\b/u.test(line) || /\bcompose\b.*\b(up|start|restart)\b/u.test(line));
  expect(changing, "the docker shim saw a restart, start or stop").toEqual([]);
  expect(composeUpCalls(result)).toEqual([]);
}

const running = (restartLogPath) => ({ ...RUNNING, docker: { restartLogPath } });
const quietShims = (targetDir) => privShims(targetDir, { root: false });

describe("repair.sh --execute: restore-secret-placeholder in the safe batch (#2015 ruling section 4)", () => {
  it.each([
    ["ORBIT_AUTH_OIDC absent", []],
    ["ORBIT_AUTH_OIDC empty", ["ORBIT_AUTH_OIDC="]],
    ["ORBIT_AUTH_OIDC=false", OFF],
  ])("E1. %s, no file, --execute --safe-only, y: the two lines, an empty 0600 regular file, no restart", (_label, authLines) => {
    const targetDir = folderWithoutFile(authLines);
    const restartLogPath = join(scratchDir(), "restart.log");
    const result = runOwner(targetDir, { shims: quietShims(targetDir), state: running(restartLogPath) });
    const out = result.stderr + result.stdout;
    expect(lines(result.stdout).filter((line) => /^execut(e|ion) /u.test(line)), out).toEqual([
      DONE_LINE,
      "execution result=complete done=1 failed=0",
    ]);
    expect(result.status, out).toBe(0);
    expectEmptyPlaceholder(targetDir);
    expectNoServiceChange(result, restartLogPath);
  });

  it("E2. the same, answer n: execution declined, file still absent, the action reported skipped", () => {
    const targetDir = folderWithoutFile();
    const restartLogPath = join(scratchDir(), "restart.log");
    const result = runOwner(targetDir, { shims: quietShims(targetDir), state: running(restartLogPath), input: "n\n" });
    const out = result.stderr + result.stdout;
    expect(result.stdout, out).toContain("execution result=declined done=0 failed=0");
    expect(result.stdout, out).toContain("execute action=restore-secret-placeholder resolves=secret-placeholder-missing result=skipped");
    expect(existsSync(secretPath(targetDir)), out).toBe(false);
    expect(stagingLeft(targetDir)).toEqual([]);
    expectNoServiceChange(result, restartLogPath);
  });

  it("E3. a second run after E1 with the services stopped: start-services runs", () => {
    const targetDir = folderWithoutFile();
    const restartLogPath = join(scratchDir(), "restart.log");
    const first = runOwner(targetDir, { shims: quietShims(targetDir), state: running(restartLogPath) });
    expect(first.stdout, first.stderr + first.stdout).toContain(DONE_LINE);

    const second = runOwner(targetDir, { shims: quietShims(targetDir), state: STOPPED });
    const out = second.stderr + second.stdout;
    expect(second.stdout, out).toContain("execute action=start-services resolves=services-not-running result=done");
    expect(second.stdout, out).not.toContain("restore-secret-placeholder");
    expect(composeUpCalls(second).length, out).toBeGreaterThan(0);
    expectEmptyPlaceholder(targetDir);
  });

  it("E4. the file appears between plan and write (non-empty, mode 600): failed, bytes unchanged, the appeared line", async () => {
    const targetDir = folderWithoutFile();
    const restartLogPath = join(scratchDir(), "restart.log");
    const bytes = "provider-secret-do-not-touch\n";
    const result = await runRepairBetweenPlanAndExecute(targetDir, ["--execute", "--safe-only"], running(restartLogPath), () => {
      writeFileSync(secretPath(targetDir), bytes, { mode: 0o600 });
      chmodSync(secretPath(targetDir), 0o600);
    });
    const out = result.stderr + result.stdout;
    expect(result.stdout, out).toContain("plan action=restore-secret-placeholder"); // it was absent at plan time
    expect(lines(result.stdout).filter((line) => /^execut(e|ion) /u.test(line)), out).toEqual([
      FAILED_LINE,
      "execution result=failed done=0 failed=1",
    ]);
    expect(result.status, out).toBe(4);
    expect(readFileSync(secretPath(targetDir), "utf8")).toBe(bytes);
    expect((lstatSync(secretPath(targetDir)).mode & 0o777).toString(8)).toBe("600");
    expect(stagingLeft(targetDir)).toEqual([]);
    expect(lines(result.stderr)).toContain(
      `Orbit repair: restore-secret-placeholder: ${secretsDir(targetDir)}/oidc-client-secret appeared while it was being put back (a file, a link or a folder), so nothing was written over it.`,
    );
    expectNoServiceChange(result, restartLogPath);
  });

  it("E4b. a file appears after the absence check but before the owner's move: contents untouched, temporary file removed, appeared line, failed", async () => {
    const targetDir = folderWithoutFile();
    const restartLogPath = join(scratchDir(), "restart.log");
    // A mv ahead on PATH that plants the file just before the real no-clobber move runs: the seam between step 4 and step 6.
    const fakeBin = scratchDir("orbit-e4b-bin-");
    writeFileSync(
      join(fakeBin, "mv"),
      `#!/usr/bin/env bash\nfor a in "$@"; do last="$a"; done\nif [[ "$*" == *-nT* && "$last" == */oidc-client-secret ]]; then printf 'provider-secret-do-not-touch\\n' > "$last"; chmod 600 "$last"; fi\nexec '${realTool("mv")}' "$@"\n`,
      { mode: 0o755 },
    );
    const result = await runRepairBetweenPlanAndExecute(
      targetDir,
      ["--execute", "--safe-only"],
      { ...running(restartLogPath), env: { PATH: `${fakeBin}:${process.env.PATH}` } },
      () => {},
    );
    const out = result.stderr + result.stdout;
    expect(lines(result.stdout).filter((line) => /^execut(e|ion) /u.test(line)), out).toEqual([
      FAILED_LINE,
      "execution result=failed done=0 failed=1",
    ]);
    expect(result.status, out).toBe(4);
    expect(readFileSync(secretPath(targetDir), "utf8"), out).toBe("provider-secret-do-not-touch\n");
    expect(stagingLeft(targetDir)).toEqual([]);
    expect(lines(result.stderr)).toContain(
      `Orbit repair: restore-secret-placeholder: ${secretsDir(targetDir)}/oidc-client-secret appeared while it was being put back (a file, a link or a folder), so nothing was written over it.`,
    );
    expectNoServiceChange(result, restartLogPath);
  });

  it.each([
    ["mode 755", (dir) => chmodSync(dir, 0o755)],
    [
      "a symlink",
      (dir) => {
        const real = `${dir}-real`;
        renameSync(dir, real);
        symlinkSync(real, dir);
      },
    ],
  ])("step 2. the secrets folder becomes %s after the plan: refused, nothing changed, no file, failed", async (_label, change) => {
    const targetDir = folderWithoutFile();
    const restartLogPath = join(scratchDir(), "restart.log");
    const result = await runRepairBetweenPlanAndExecute(targetDir, ["--execute", "--safe-only"], running(restartLogPath), () => change(secretsDir(targetDir)));
    const out = result.stderr + result.stdout;
    expect(lines(result.stdout).filter((line) => /^execut(e|ion) /u.test(line)), out).toEqual([
      FAILED_LINE,
      "execution result=failed done=0 failed=1",
    ]);
    expect(result.status, out).toBe(4);
    expect(lines(result.stderr)).toContain(
      `Orbit repair: restore-secret-placeholder refused, nothing was changed: ${secretsDir(targetDir)} is not a real owner-only folder.`,
    );
    expect(readdirSync(`${secretsDir(targetDir)}/`).filter((n) => n === "oidc-client-secret" || n.startsWith(".installing."))).toEqual([]);
    expectNoServiceChange(result, restartLogPath);
  });

  it("E5. .env-orbit gains ORBIT_AUTH_OIDC=true before the write: failed, file absent, the step 3 refusal", async () => {
    const targetDir = folderWithoutFile();
    const restartLogPath = join(scratchDir(), "restart.log");
    const envPath = join(targetDir, ".env-orbit");
    const result = await runRepairBetweenPlanAndExecute(targetDir, ["--execute", "--safe-only"], running(restartLogPath), () => {
      writeFileSync(envPath, readFileSync(envPath, "utf8").replace("ORBIT_AUTH_OIDC=false", "ORBIT_AUTH_OIDC=true"), { mode: 0o600 });
      chmodSync(envPath, 0o600);
    });
    const out = result.stderr + result.stdout;
    expect(result.stdout, out).toContain("plan action=restore-secret-placeholder");
    expect(lines(result.stdout).filter((line) => /^execut(e|ion) /u.test(line)), out).toEqual([
      FAILED_LINE,
      "execution result=failed done=0 failed=1",
    ]);
    expect(result.status, out).toBe(4);
    expect(existsSync(secretPath(targetDir)), out).toBe(false);
    expect(stagingLeft(targetDir)).toEqual([]);
    expect(lines(result.stderr)).toContain(
      "Orbit repair: restore-secret-placeholder refused, nothing was changed: .env-orbit now turns single sign-on on or names a client secret file, so an empty file would be wrong.",
    );
    expectNoServiceChange(result, restartLogPath);
  });

  it("E6. --execute --dangerous alone: the action is skipped and the file stays absent", () => {
    const targetDir = folderWithoutFile();
    const result = runRepair(targetDir, ["--execute", "--dangerous"], running(join(scratchDir(), "restart.log")));
    const out = result.stderr + result.stdout;
    expect(result.stdout, out).toContain("execute action=restore-secret-placeholder resolves=secret-placeholder-missing result=skipped");
    expect(result.stdout, out).not.toContain(DONE_LINE);
    expect(existsSync(secretPath(targetDir)), out).toBe(false);
    expect(stagingLeft(targetDir)).toEqual([]);
  });

  it("E7. as root in a folder another user owns: the file is made through setpriv as the folder's owner, never by root", () => {
    const targetDir = folderWithoutFile();
    const restartLogPath = join(scratchDir(), "restart.log");
    const shims = privShims(targetDir, { extraTools: ["cp", "install", "touch", "ln", "tee"] });
    const result = runOwner(targetDir, { shims, state: running(restartLogPath) });
    const out = result.stderr + result.stdout;
    expect(result.stdout, out).toContain(DONE_LINE);
    expect(result.status, out).toBe(0);
    expectEmptyPlaceholder(targetDir);
    expect(lstatSync(secretPath(targetDir)).uid).toBe(UID);
    const calls = shims.toolCalls().filter((line) => / under=1 /u.test(line));
    for (const tool of ["dd", "chmod", "mv"]) {
      expect(calls.some((line) => line.startsWith(`${tool} `) && / marker=1 /u.test(line)), `no ${tool} ran under setpriv:\n${shims.toolCalls().join("\n")}`).toBe(true);
    }
    expect(calls.filter((line) => !/ marker=1 /u.test(line)), "root itself wrote in the folder").toEqual([]);
    expect(shims.setprivCalls().filter((line) => line.startsWith("BAD ")), "setpriv called without the required options").toEqual([]);
    expect(shims.setprivCalls().length, "no setpriv call").toBeGreaterThan(0);
    expect(shims.chownCalls(), "root ran chown").toEqual([]);
    expectNoServiceChange(result, restartLogPath);
  });
});
