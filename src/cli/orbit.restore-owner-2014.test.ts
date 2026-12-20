import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard } from "../../scripts/process-budget.mjs";

// #2014 (decision note, sections 3 to 5): the real `orbit restore` CLI, with
// no deployment behind it, answering whose unfinished restore is in the backup
// folder. Each case here is decided before the engine's first database call.
// Written from the specification alone, before the change; the harness is
// orbit.backup-restore.test.ts's.
//
// Names chosen here, where the note gives none:
// - restore.sh asks the engine with `orbit restore --owner-check` (a fresh
//   restore), `--owner-check --recover` or `--owner-check --finish`, with the
//   usual --dir and --backup-dir. Exit 0 with nothing on stderr is "go on";
//   exit 1 with `orbit: <line>` is a refusal. For a fresh restore the check
//   also makes the id file when it is absent (the note: before Orbit is
//   stopped), and L4 is its refusal when it cannot.
// - ORBIT_RESTORE_CLAIM is read from the environment.

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const cli = fileURLToPath(new URL("./orbit.ts", import.meta.url));
const tsx = join(repoRoot, "node_modules", "tsx", "dist", "cli.mjs");
const KEK = "a".repeat(64);
const ID_A = "0123456789abcdef0123456789abcdef";
const ID_B = "fedcba9876543210fedcba9876543210";
const ID_PATTERN = /^[0-9a-f]{32}\n$/u;

const L1 = (theirs: string, ours: string): string =>
  `preflight/owner failed; the unfinished restore in this backup folder belongs to another Orbit install (${theirs}; this one is ${ours}), so nothing was changed. Finish it from that install's folder. Each install needs its own backup folder: set ORBIT_BACKUP_DIR to one that only this install uses.`;
const L2 =
  "preflight/owner failed; the unfinished restore in this backup folder was started by an older version of Orbit and does not say which install it belongs to, so nothing was changed. If this is the only install that uses this backup folder, run ORBIT_RESTORE_CLAIM=yes bash scripts/restore.sh --recover to roll that restore back, or ORBIT_RESTORE_CLAIM=yes bash scripts/restore.sh --finish if Orbit is running the restored data. If another install uses the folder too, run the command from the install that started the restore.";
const L3 =
  "preflight/owner failed; .orbit-install-id in this folder is not a readable install id, so Orbit cannot tell whether the unfinished restore is this install's. Nothing was changed. Check that file; do not delete it while a restore is unfinished.";
const L4 = "preflight/owner failed; could not write .orbit-install-id in this folder, so the restore was not started and nothing was changed.";

const sandboxes: string[] = [];
afterEach(() => {
  for (const sandbox of sandboxes.splice(0)) {
    try {
      chmodSync(join(sandbox, "deploy"), 0o700);
    } catch {}
    rmSync(sandbox, { recursive: true, force: true });
  }
});

interface Deployment {
  deployDir: string;
  backups: string;
  journal: string;
  idFile: string;
  marker: string;
  args: string[];
}

/**
 * A deployment (with `id` in .orbit-install-id, or none) whose backup folder
 * holds an unfinished restore: a journal naming `journalId` (or no install_id
 * line when null), and its checkpoint area. `journal: false` leaves no journal.
 */
function deployment({ id, journalId, journal = true }: { id: string | null; journalId?: string | null; journal?: boolean }): Deployment {
  const root = mkdtempSync(join(tmpdir(), "orbit-cli-restore-owner-"));
  sandboxes.push(root);
  const deployDir = join(root, "deploy");
  mkdirSync(join(deployDir, ".orbit-secrets"), { recursive: true });
  writeFileSync(join(deployDir, ".orbit-secrets", "document-kek"), `${KEK}\n`, { mode: 0o600 });
  if (id !== null) writeFileSync(join(deployDir, ".orbit-install-id"), `${id}\n`);
  const backups = join(root, "shared-backups");
  mkdirSync(backups, { mode: 0o700 });
  const restoreRoot = join(backups, ".orbit-restore");
  const journalPath = join(restoreRoot, "restore.journal");
  if (journal) {
    const checkpoint = join(restoreRoot, "checkpoint-abc123");
    mkdirSync(checkpoint, { recursive: true, mode: 0o700 });
    for (const member of ["database.dump", "documents.tar", "document-kek"]) writeFileSync(join(checkpoint, member), "x\n", { mode: 0o600 });
    const ownerLine = journalId === null || journalId === undefined ? "" : `install_id=${journalId}\n`;
    writeFileSync(
      journalPath,
      `format_version=1\nrestore_id=abc123\nstate=database-restored\n${ownerLine}database_sha256=${"1".repeat(64)}\ndocuments_sha256=${"2".repeat(64)}\ndocument_kek_sha256=${"3".repeat(64)}\n`,
      { mode: 0o600 },
    );
  }
  return {
    deployDir,
    backups,
    journal: journalPath,
    idFile: join(deployDir, ".orbit-install-id"),
    marker: join(deployDir, ".orbit-restore-pending"),
    args: ["--dir", deployDir, "--backup-dir", backups],
  };
}

function runCli(args: string[], env: NodeJS.ProcessEnv = {}) {
  const { ORBIT_RESTORE_CLAIM: _ignored, ...base } = process.env;
  const result = failOnProcessDeadline(
    spawnSync("node", [tsx, cli, ...args], {
      encoding: "utf8",
      input: "",
      env: { ...base, ORBIT_ENGINE_CONTEXT: "container", ...env },
      ...processGuard(),
    }),
    { label: `orbit ${args.join(" ")}` },
  );
  return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
}

const journalText = (d: Deployment): string => readFileSync(d.journal, "utf8");

describe("#2014 `orbit restore --recover` and `--finish` refuse another install's or an unowned restore", () => {
  it.each([["--recover"], ["--finish"]])("%s from B with A's journal: exit 1, `orbit: ` and L1; the journal untouched; no id file made", (flag) => {
    const d = deployment({ id: null, journalId: ID_A });
    const before = journalText(d);
    const result = runCli(["restore", flag, ...d.args]);
    expect(result.status).toBe(1);
    expect(result.stderr).toBe(`orbit: ${L1(ID_A, "not named yet")}\n`);
    expect(journalText(d)).toBe(before);
    expect(existsSync(d.idFile)).toBe(false);
  });

  it.each([["--recover"], ["--finish"]])("%s with a journal that names no install and no marker: exit 1 and L2", (flag) => {
    const d = deployment({ id: ID_B, journalId: null });
    const result = runCli(["restore", flag, ...d.args]);
    expect(result.status).toBe(1);
    expect(result.stderr).toBe(`orbit: ${L2}\n`);
    expect(existsSync(d.journal)).toBe(true);
  });

  it.each([["--recover"], ["--finish"]])("%s with ORBIT_RESTORE_CLAIM=yes does not refuse with L2 (passes today)", (flag) => {
    const d = deployment({ id: ID_B, journalId: null });
    const result = runCli(["restore", flag, ...d.args], { ORBIT_RESTORE_CLAIM: "yes" });
    expect(result.stderr).not.toContain("preflight/owner failed");
  });
});

describe("#2014 `orbit restore --owner-check`: the question restore.sh asks before the marker and the stop", () => {
  const check = (d: Deployment, flags: string[] = [], env: NodeJS.ProcessEnv = {}) => runCli(["restore", "--owner-check", ...flags, ...d.args], env);

  it("a fresh restore with no journal and no id file: exit 0, quiet, and the id file is made", () => {
    const d = deployment({ id: null, journal: false });
    const result = check(d);
    expect(result).toMatchObject({ status: 0, stderr: "" });
    expect(readFileSync(d.idFile, "utf8")).toMatch(ID_PATTERN);
  });

  it("a fresh restore never rewrites an existing id file", () => {
    const d = deployment({ id: ID_B, journal: false });
    expect(check(d)).toMatchObject({ status: 0, stderr: "" });
    expect(readFileSync(d.idFile, "utf8")).toBe(`${ID_B}\n`);
  });

  it.skipIf(process.getuid?.() === 0)("a fresh restore that cannot write the id file: exit 1 and L4", () => {
    const d = deployment({ id: null, journal: false });
    chmodSync(d.deployDir, 0o555);
    const result = check(d);
    chmodSync(d.deployDir, 0o700);
    expect(result.status).toBe(1);
    expect(result.stderr).toBe(`orbit: ${L4}\n`);
    expect(existsSync(d.idFile)).toBe(false);
  });

  it("a fresh restore with another install's journal: exit 1 and L1", () => {
    const d = deployment({ id: ID_B, journalId: ID_A });
    const result = check(d);
    expect(result.status).toBe(1);
    expect(result.stderr).toBe(`orbit: ${L1(ID_A, ID_B)}\n`);
  });

  it("a fresh restore with a journal that names no install: exit 1 and L2, even with ORBIT_RESTORE_CLAIM=yes", () => {
    const d = deployment({ id: ID_B, journalId: null });
    for (const env of [{}, { ORBIT_RESTORE_CLAIM: "yes" }]) {
      const result = check(d, [], env);
      expect(result.status).toBe(1);
      expect(result.stderr).toBe(`orbit: ${L2}\n`);
    }
  });

  it("a fresh restore with this install's own journal: exit 0 (the engine's later refusal is unchanged)", () => {
    const d = deployment({ id: ID_B, journalId: ID_B });
    expect(check(d)).toMatchObject({ status: 0, stderr: "" });
  });

  it.each([["--recover"], ["--finish"]])("%s with this install's own journal: exit 0", (flag) => {
    const d = deployment({ id: ID_B, journalId: ID_B });
    expect(check(d, [flag])).toMatchObject({ status: 0, stderr: "" });
    expect(journalText(d)).toContain(`install_id=${ID_B}\n`);
  });

  it.each([["--recover"], ["--finish"]])("%s with another install's journal: exit 1 and L1, with the claim too; no id file made", (flag) => {
    const d = deployment({ id: null, journalId: ID_A });
    for (const env of [{}, { ORBIT_RESTORE_CLAIM: "yes" }]) {
      const result = check(d, [flag], env);
      expect(result.status).toBe(1);
      expect(result.stderr).toBe(`orbit: ${L1(ID_A, "not named yet")}\n`);
    }
    expect(existsSync(d.idFile)).toBe(false);
  });

  it.each([["--recover"], ["--finish"]])("%s with a journal that names no install: L2 unless ORBIT_RESTORE_CLAIM is exactly yes", (flag) => {
    const d = deployment({ id: ID_B, journalId: null });
    for (const claim of [undefined, "", "YES", "no", "yes "]) {
      const result = check(d, [flag], claim === undefined ? {} : { ORBIT_RESTORE_CLAIM: claim });
      expect(result.status, `ORBIT_RESTORE_CLAIM=${JSON.stringify(claim)}`).toBe(1);
      expect(result.stderr).toBe(`orbit: ${L2}\n`);
    }
    expect(check(d, [flag], { ORBIT_RESTORE_CLAIM: "yes" })).toMatchObject({ status: 0, stderr: "" });
  });

  it.each([["--recover"], ["--finish"]])("%s with a journal that names no install and this folder's marker naming it: exit 0", (flag) => {
    const d = deployment({ id: ID_B, journalId: null });
    writeFileSync(d.marker, `${d.journal}\n`);
    expect(check(d, [flag])).toMatchObject({ status: 0, stderr: "" });
  });

  it.each([["--recover"], ["--finish"]])("%s with an unreadable id file and a journal that names an install: exit 1 and L3; the file left alone", (flag) => {
    const d = deployment({ id: null, journalId: ID_A });
    writeFileSync(d.idFile, "not an id\n");
    const result = check(d, [flag]);
    expect(result.status).toBe(1);
    expect(result.stderr).toBe(`orbit: ${L3}\n`);
    expect(readFileSync(d.idFile, "utf8")).toBe("not an id\n");
  });

  it("the owner check changes nothing in the backup folder", () => {
    const d = deployment({ id: ID_B, journalId: ID_A });
    const before = journalText(d);
    check(d, ["--recover"]);
    check(d, ["--finish"]);
    check(d);
    expect(journalText(d)).toBe(before);
    expect(existsSync(d.marker)).toBe(false);
  });
});
