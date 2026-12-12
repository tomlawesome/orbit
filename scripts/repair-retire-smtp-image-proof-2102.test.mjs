import { appendFileSync, chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { composeUpCalls, makeFixture, runRepair, stderrLines, treeSnapshot } from "./repair-test-harness.mjs";

// #2102: retire-smtp-lines rewrites .env-orbit, runs `up -d --no-build` on every
// service, then deletes the SMTP password file (no undo). Like start-services
// and recreate-services, it must first prove (start_image_proof_ok) that the app
// image that up would start is the one the install recorded, so repair never
// switches Orbit's version (guarantee 58). Written from the ruling alone:
//  - the proof runs under the backup/restore lock, AFTER the "already retired,
//    confirm only" return and BEFORE anything is rewritten;
//  - a refusal releases the lock, changes nothing, records nothing, and uses
//    start-services' words, result and exit code;
//  - a resumed run meets the same check before its compose up;
//  - the confirm-only path (nothing is started) still completes.

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const FAKE_PASSWORD = "TEST-NOT-A-REAL-PASSWORD";
const EXECUTE = ["--execute", "--safe-only"];
const RUNNING = { db: "running", app: "running" };
const IMPORTED = { ...RUNNING, mailStatus: "mail-sending source=imported imported-from-environment=true" };
const GATE_FAILS_AFTER = { mailStatusAfterSecretGone: "mail-sending source=none imported-from-environment=false" };
const MACHINE = { env: { ORBIT_REPAIR_PROMPTS: "machine" }, input: "y\n" };
// The app container was made from another image than ORBIT_IMAGE names.
const DIFFERENT = { stateFiles: { "app-image-id": `sha256:${"2".repeat(64)}\n` } };
const FRAME = "Orbit repair: retire-smtp-lines refused, nothing was changed: ";
const IMAGE_WORDS =
  "the app container was not made from the image ORBIT_IMAGE in .env-orbit names, or repair could not compare the two; a start would switch Orbit to another version, so update instead";
const REFUSAL = `${FRAME}${IMAGE_WORDS}.`;
const REFUSED = "execute action=retire-smtp-lines resolves=smtp-lines-retirable result=failed";
const DONE = "execute action=retire-smtp-lines resolves=smtp-lines-retirable result=done";
const RECORD = ".orbit-smtp-retirement";

function withMail() {
  const targetDir = makeFixture();
  appendFileSync(
    join(targetDir, ".env-orbit"),
    [
      "COMPOSE_FILE=docker-compose.yml:docker-compose.mail.yml",
      "SMTP_HOST=smtp.example.test",
      "SMTP_PORT=587",
      "SMTP_SECURITY=starttls",
      "SMTP_USER=orbit@example.test",
      "SMTP_PASSWORD_FILE=/run/orbit-secrets/orbit-smtp-password",
      "SMTP_FROM=Orbit <orbit@example.test>",
      "",
    ].join("\n"),
  );
  chmodSync(join(targetDir, ".env-orbit"), 0o600);
  writeFileSync(join(targetDir, "docker-compose.mail.yml"), "services:\n  orbit-app:\n    secrets:\n      - orbit-smtp-password\n");
  writeFileSync(join(targetDir, ".orbit-secrets", "smtp-password"), FAKE_PASSWORD);
  chmodSync(join(targetDir, ".orbit-secrets", "smtp-password"), 0o600);
  return targetDir;
}
const envPath = (targetDir) => join(targetDir, ".env-orbit");
const secretPath = (targetDir) => join(targetDir, ".orbit-secrets", "smtp-password");
const refusalLines = (result) => stderrLines(result).filter((line) => line.startsWith(FRAME));
const expectRefused = (result) => {
  expect(refusalLines(result)).toEqual([REFUSAL]);
  expect(result.stdout).toContain(REFUSED);
  expect(result.stdout).toContain("execution result=failed done=0 failed=1");
  expect(result.stdout).not.toContain(DONE);
  expect(composeUpCalls(result)).toEqual([]);
  expect(result.status).toBe(4);
};

describe("#2102: retire-smtp-lines proves the app image before it rewrites or starts anything", () => {
  it("1: the image differs, fresh run: refused with start-services' words, nothing changed or recorded, no up, lock released", () => {
    const targetDir = withMail();
    const envBefore = readFileSync(envPath(targetDir));
    const treeBefore = treeSnapshot(targetDir);
    const result = runRepair(targetDir, EXECUTE, { ...IMPORTED, ...DIFFERENT, ...MACHINE });

    expectRefused(result);
    expect(readFileSync(envPath(targetDir)).equals(envBefore)).toBe(true);
    expect(existsSync(join(targetDir, RECORD))).toBe(false);
    expect(readFileSync(secretPath(targetDir), "utf8")).toBe(FAKE_PASSWORD);
    // The proof runs under the lock, and taking the lock makes the lock file and, where it
    // is missing, the backups folder it lives in (as for every refusal under the lock), so
    // compare the rest of the tree.
    const strip = (tree) => tree.split("\n")
      .filter((line) => !line.includes("orbit-backup-restore.lock") && !/^\.\/backups \d+ \d+ d$/.test(line)).join("\n");
    expect(strip(treeSnapshot(targetDir))).toBe(strip(treeBefore));
    // Released: a run with the matching image takes the lock and finishes.
    const again = runRepair(targetDir, EXECUTE, { ...IMPORTED, ...MACHINE });
    expect(again.stdout).toContain(DONE);
    expect(existsSync(secretPath(targetDir))).toBe(false);
  });

  it("2: resumed run (an earlier run's up failed), the image differs: refused the same way, no up, secret kept", () => {
    const targetDir = withMail();
    const first = runRepair(targetDir, EXECUTE, { ...IMPORTED, upFails: true, ...MACHINE });
    expect(first.stdout).not.toContain(DONE);
    expect(existsSync(join(targetDir, RECORD))).toBe(true);
    expect(existsSync(secretPath(targetDir))).toBe(true);
    const envBefore = readFileSync(envPath(targetDir));
    const recordBefore = readFileSync(join(targetDir, RECORD));

    const result = runRepair(targetDir, EXECUTE, { ...IMPORTED, ...DIFFERENT, ...MACHINE });

    expectRefused(result);
    expect(readFileSync(secretPath(targetDir), "utf8")).toBe(FAKE_PASSWORD);
    expect(readFileSync(envPath(targetDir)).equals(envBefore)).toBe(true);
    expect(readFileSync(join(targetDir, RECORD)).equals(recordBefore)).toBe(true);
  });

  it("3: confirm-only (lines retired, overlay unlisted, secret gone, nothing started) completes although the image differs", () => {
    const targetDir = withMail();
    const first = runRepair(targetDir, EXECUTE, { ...IMPORTED, ...GATE_FAILS_AFTER, ...MACHINE });
    expect(first.stdout).toContain(DONE);
    expect(existsSync(join(targetDir, RECORD))).toBe(true);
    expect(existsSync(secretPath(targetDir))).toBe(false);

    const result = runRepair(targetDir, EXECUTE, { ...IMPORTED, ...DIFFERENT, ...MACHINE });

    expect(refusalLines(result)).toEqual([]);
    expect(result.stdout).toContain(DONE);
    expect(composeUpCalls(result)).toEqual([]);
    expect(existsSync(join(targetDir, RECORD))).toBe(false);
    expect(result.status).toBe(0);
  });

  it("4: control, the image matches, fresh run: completes with one up and the secret gone", () => {
    const targetDir = withMail();
    const result = runRepair(targetDir, EXECUTE, { ...IMPORTED, ...MACHINE });

    expect(refusalLines(result)).toEqual([]);
    expect(result.stdout).toContain(DONE);
    expect(composeUpCalls(result).some((line) => / up -d --no-build(\s|$)/u.test(line))).toBe(true);
    expect(existsSync(secretPath(targetDir))).toBe(false);
    expect(result.status).toBe(0);
  });
});
