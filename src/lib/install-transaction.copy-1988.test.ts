import { spawn } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "../../scripts/process-budget.mjs";
import { until } from "../../scripts/test-wait.mjs";
import { DEPLOY_LOCK_FILE_NAME } from "./deploy-lock";
import { InstallTransaction, STAGING_DIRECTORY_PREFIX, type ManagedPath } from "./install-transaction";

// #1988 ruling Q (engine): the copy of the originals is made in
// `rollback/original.partial` and renamed `rollback/original` once whole, so
// `rollback/original`, where it exists, is whole. Written from the note alone,
// before the change; expected to fail until it is built.
//
// NAMING CHOICE (the note says "a stop point inside the copy, after a given
// number of managed paths" and does not name it; this is the test writer's
// decision): the environment variable ORBIT_INSTALL_TEST_STOP_IN_COPY, set to
// `<n>:<marker file>`. After the engine has copied <n> managed paths it
// creates the marker file and then waits until a signal kills it. The
// installer suites pass the same variable through the fake docker.

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 2 });

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const cliEntry = fileURLToPath(new URL("../cli/orbit.ts", import.meta.url));
const tsxCli = join(repoRoot, "node_modules", "tsx", "dist", "cli.mjs");

let targetDir: string;
let scratch: string;
beforeEach(() => {
  targetDir = mkdtempSync(join(tmpdir(), "orbit-install-tx-copy-"));
  scratch = mkdtempSync(join(tmpdir(), "orbit-install-tx-copy-scratch-"));
});
afterEach(() => {
  rmSync(targetDir, { recursive: true, force: true });
  rmSync(scratch, { recursive: true, force: true });
});

const managed: ManagedPath[] = [
  { path: ".env-orbit", type: "file" },
  { path: "docker-compose.yml", type: "file" },
  { path: "update.sh", type: "file" },
  { path: ".orbit-secrets", type: "directory" },
];
function populate(): void {
  writeFileSync(join(targetDir, ".env-orbit"), "APP_URL=https://one.invalid\n", { mode: 0o600 });
  writeFileSync(join(targetDir, "docker-compose.yml"), "services: {}\n");
  writeFileSync(join(targetDir, "update.sh"), "#!/usr/bin/env bash\n", { mode: 0o755 });
  mkdirSync(join(targetDir, ".orbit-secrets"), { mode: 0o700 });
  writeFileSync(join(targetDir, ".orbit-secrets", "session-secret"), "x".repeat(64), { mode: 0o600 });
}
const stagingFolders = () => readdirSync(targetDir).filter((name) => name.startsWith(STAGING_DIRECTORY_PREFIX));

/** The real engine, started on `targetDir`, stopped (SIGKILL) inside the copy after `n` managed paths. */
async function stopInsideCopy(n: number): Promise<void> {
  const marker = join(scratch, "hung-copy");
  const scenario = join(scratch, "scenario.json");
  writeFileSync(scenario, JSON.stringify({ targetDir, managedPaths: managed, steps: [] }));
  const child = spawn("node", [tsxCli, cliEntry, "__install-transaction-rehearse", scenario], {
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
    env: { ...process.env, ORBIT_INSTALL_TEST_STOP_IN_COPY: `${n}:${marker}` },
  });
  const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
  /* The stop is in the finally: a wait that rejects (the engine exited first, or the test's limit) still kills the detached child's
     whole group and waits for it, so no node child is left behind (#1990 C/L-S1). */
  try {
    await until("the engine to reach the stop point inside the copy", () => existsSync(marker), { unless: exited.then(() => "the engine exited first") });
  } finally {
    try { process.kill(-child.pid!, "SIGKILL"); } catch { /* the group is already gone */ }
    await exited;
  }
}

describe("the copy of the originals is made under a temporary name (#1988, Q)", () => {
  it("stopped inside the copy: the staging folder holds rollback/original.partial and no rollback/original", async () => {
    populate();
    await stopInsideCopy(2);
    const staging = stagingFolders();
    expect(staging).toHaveLength(1);
    const rollback = join(targetDir, staging[0], "rollback");
    expect(existsSync(join(rollback, "original.partial"))).toBe(true);
    expect(lstatSync(join(rollback, "original.partial")).isDirectory()).toBe(true);
    expect(existsSync(join(rollback, "original"))).toBe(false);
    expect(existsSync(join(targetDir, staging[0], "committed"))).toBe(false);
  });

  it("stopped inside the copy, no managed path of the target was changed", async () => {
    populate();
    await stopInsideCopy(1);
    expect(readdirSync(targetDir).filter((name) => !name.startsWith(STAGING_DIRECTORY_PREFIX) && name !== DEPLOY_LOCK_FILE_NAME).sort()).toEqual([
      ".env-orbit",
      ".orbit-secrets",
      "docker-compose.yml",
      "update.sh",
    ]);
  });

  it("after a normal start rollback/original holds every managed path that was present and there is no .partial", () => {
    populate();
    const transaction = InstallTransaction.begin(targetDir, managed);
    try {
      expect(existsSync(join(transaction.originalDir, ".env-orbit"))).toBe(true);
      expect(existsSync(join(transaction.originalDir, "docker-compose.yml"))).toBe(true);
      expect(existsSync(join(transaction.originalDir, "update.sh"))).toBe(true);
      expect(existsSync(join(transaction.originalDir, ".orbit-secrets", "session-secret"))).toBe(true);
      expect(existsSync(`${transaction.originalDir}.partial`)).toBe(false);
      // #2010: the completion sign stands beside the whole copy.
      expect(readdirSync(transaction.rollbackDir).sort()).toEqual(["original", "original.whole"]);
      expect(transaction.isActive()).toBe(true);
    } finally {
      transaction.rollback();
      transaction.dispose();
    }
  });

  it("a managed path that was absent is absent from the finished copy", () => {
    writeFileSync(join(targetDir, ".env-orbit"), "APP_URL=https://one.invalid\n", { mode: 0o600 });
    const transaction = InstallTransaction.begin(targetDir, managed);
    try {
      expect(readdirSync(transaction.originalDir)).toEqual([".env-orbit"]);
    } finally {
      transaction.rollback();
      transaction.dispose();
    }
  });

  it("a refused copy source inside the start leaves no staging folder and no lock", () => {
    populate();
    chmodSync(join(targetDir, "docker-compose.yml"), 0o000);
    try {
      expect(() => InstallTransaction.begin(targetDir, managed)).toThrow();
    } finally {
      chmodSync(join(targetDir, "docker-compose.yml"), 0o644);
    }
    expect(stagingFolders()).toEqual([]);
    expect(existsSync(join(targetDir, DEPLOY_LOCK_FILE_NAME))).toBe(false);
  });
});
