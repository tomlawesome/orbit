import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "../../scripts/process-budget.mjs";
import { DEPLOY_LOCK_FILE_NAME } from "./deploy-lock";
import { InstallTransaction, STAGING_DIRECTORY_PREFIX, type ManagedPath } from "./install-transaction";

// #2010 (engine): after ruling Q's rename of rollback/original.partial to
// rollback/original, and before the transaction becomes active, the engine
// creates rollback/original.whole, an empty regular file, mode 600, owned as
// the folder beside it. Written from the decision note on #2010 alone, before
// the change; expected to fail until it is built.
//
// NAMING CHOICE (the note asks for "a stop point between the rename and the
// sign" and does not name it; this is the test writer's decision): the
// environment variable ORBIT_INSTALL_TEST_STOP_BEFORE_SIGN, set to
// `<marker file>`. Right after the rename (and the flush of rollback/), before
// the sign is created, the engine writes its pid to the marker file and then
// waits until a signal kills it, as ORBIT_INSTALL_TEST_STOP_IN_COPY does. The
// installer suites pass the same variable through the fake docker.

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 2 });

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const cliEntry = fileURLToPath(new URL("../cli/orbit.ts", import.meta.url));
const tsxCli = join(repoRoot, "node_modules", "tsx", "dist", "cli.mjs");
const SIGN = "original.whole";

let targetDir: string;
let scratch: string;
beforeEach(() => {
  targetDir = mkdtempSync(join(tmpdir(), "orbit-install-tx-sign-"));
  scratch = mkdtempSync(join(tmpdir(), "orbit-install-tx-sign-scratch-"));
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

/** Every entry under `dir` with its type, mode and bytes, nothing followed; the staging folder and the lock left out. */
function managedTree(dir: string, relative = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(join(dir, relative)).sort()) {
    if (relative === "" && (name.startsWith(STAGING_DIRECTORY_PREFIX) || name === DEPLOY_LOCK_FILE_NAME)) continue;
    const path = join(relative, name);
    const stats = lstatSync(join(dir, path));
    const mode = (stats.mode & 0o777).toString(8);
    if (stats.isDirectory()) {
      out[`${path}/`] = mode;
      Object.assign(out, managedTree(dir, path));
    } else out[path] = `${stats.isSymbolicLink() ? "link" : "file"}:${mode}:${readFileSync(join(dir, path)).toString("base64")}`;
  }
  return out;
}

/** The real engine, started on `targetDir` with `env`, killed (SIGKILL) once `marker` appears. */
async function stopAt(env: Record<string, string>, marker: string): Promise<void> {
  const scenario = join(scratch, "scenario.json");
  writeFileSync(scenario, JSON.stringify({ targetDir, managedPaths: managed, steps: [] }));
  const child = spawn("node", [tsxCli, cliEntry, "__install-transaction-rehearse", scenario], {
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
    env: { ...process.env, ...env },
  });
  const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`the engine never reached the stop point (${Object.keys(env).join(" ")})`)), 20_000);
      const poll = () => {
        if (existsSync(marker)) {
          clearTimeout(timer);
          resolve();
        } else setTimeout(poll, 25);
      };
      poll();
    });
  } finally {
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch {
      /* already gone */
    }
    await exited;
  }
}

describe("the engine writes the completion sign rollback/original.whole after the copy is whole (#2010)", () => {
  it("after a normal start: rollback/original.whole is an empty regular file, mode 600, beside rollback/original", () => {
    populate();
    const transaction = InstallTransaction.begin(targetDir, managed);
    try {
      const sign = join(transaction.rollbackDir, SIGN);
      expect(existsSync(sign), "the sign").toBe(true);
      const stats = lstatSync(sign);
      expect(stats.isFile() && !stats.isSymbolicLink(), "a regular file, not a link").toBe(true);
      expect(stats.size).toBe(0);
      expect((stats.mode & 0o777).toString(8)).toBe("600");
      expect(lstatSync(transaction.originalDir).isDirectory()).toBe(true);
      expect(join(transaction.rollbackDir, "original")).toBe(transaction.originalDir);
      expect(existsSync(`${transaction.originalDir}.partial`)).toBe(false);
    } finally {
      transaction.rollback();
      transaction.dispose();
    }
  });

  it("the sign is owned as the folder beside it", () => {
    populate();
    const transaction = InstallTransaction.begin(targetDir, managed);
    try {
      const sign = lstatSync(join(transaction.rollbackDir, SIGN));
      const original = lstatSync(transaction.originalDir);
      expect({ uid: sign.uid, gid: sign.gid }).toEqual({ uid: original.uid, gid: original.gid });
    } finally {
      transaction.rollback();
      transaction.dispose();
    }
  });

  it("the sign exists before the first managed path is written: right after the start, the transaction active, no managed path changed", () => {
    populate();
    const before = managedTree(targetDir);
    const transaction = InstallTransaction.begin(targetDir, managed);
    try {
      expect(transaction.isActive()).toBe(true);
      expect(managedTree(targetDir)).toEqual(before);
      expect(existsSync(join(transaction.rollbackDir, SIGN))).toBe(true);
      expect(readdirSync(transaction.rollbackDir).sort()).toEqual(["original", SIGN]);
    } finally {
      transaction.rollback();
      transaction.dispose();
    }
  });

  it("stopped inside the copy: no sign (only original.partial)", async () => {
    populate();
    await stopAt({ ORBIT_INSTALL_TEST_STOP_IN_COPY: `2:${join(scratch, "hung-copy")}` }, join(scratch, "hung-copy"));
    const staging = stagingFolders();
    expect(staging).toHaveLength(1);
    const rollback = join(targetDir, staging[0], "rollback");
    expect(existsSync(join(rollback, "original.partial"))).toBe(true);
    expect(existsSync(join(rollback, SIGN))).toBe(false);
    expect(readdirSync(rollback)).toEqual(["original.partial"]);
  });

  it("stopped between the rename and the sign (ORBIT_INSTALL_TEST_STOP_BEFORE_SIGN): rollback/original whole, no sign, no managed path changed", async () => {
    populate();
    const before = managedTree(targetDir);
    const marker = join(scratch, "hung-sign");
    await stopAt({ ORBIT_INSTALL_TEST_STOP_BEFORE_SIGN: marker }, marker);
    const staging = stagingFolders();
    expect(staging).toHaveLength(1);
    const rollback = join(targetDir, staging[0], "rollback");
    expect(readdirSync(rollback), "rollback/original alone: no original.partial, no sign").toEqual(["original"]);
    expect(existsSync(join(targetDir, staging[0], "committed"))).toBe(false);
    expect(managedTree(join(rollback, "original")), "the copy is whole: every managed path, same bytes and modes").toEqual(before);
    expect(managedTree(targetDir), "no managed path changed").toEqual(before);
  });
});
