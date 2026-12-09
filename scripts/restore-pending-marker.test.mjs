import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard } from "./process-budget.mjs";
import { installTimeoutShim, shimFired } from "./test-support/timeout-shim.mjs";

// #1823 (note 57995) O-S1 and O-S2, restore.sh side. Written from the
// specification alone. restore.sh writes `<deployment folder>/.orbit-restore-pending`
// (the absolute journal path) before it stops Orbit and removes it only together
// with the journal. `restore.sh --finish`'s "Start Orbit" failure names the exact
// compose start command, the one repair's lock message names.

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const dirs = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop(), { recursive: true, force: true });
});
const scratch = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

// Fake docker. `stop` records whether the marker existed (and its content) at
// that moment. The engine (`compose run`): --preflight does nothing; a run with
// --owner-check and no --preflight (#2014) exits FAKE_OWNER_CHECK_STATUS
// (default 0) and does nothing else; --recover
// and --finish remove FAKE_JOURNAL; a full restore writes FAKE_JOURNAL with
// state=FAKE_JOURNAL_STATE when that is set. Exit FAKE_ENGINE_STATUS.
const FAKE_DOCKER = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const argv = process.argv.slice(2);
if (argv[0] === "info") { process.stdout.write("[name=seccomp,profile=builtin name=cgroupns]\\n"); process.exit(0); }
if (argv[0] === "wait") { process.stdout.write("0\\n"); process.exit(0); }
if (argv[0] !== "compose") process.exit(1);
if (argv[1] === "version") process.exit(0);
let i = 1;
while (argv[i] === "--project-name" || argv[i] === "--env-file") i += 2;
const verb = argv[i];
const marker = process.env.FAKE_MARKER;
if (verb === "stop") {
  let seen = "absent";
  try { seen = fs.readFileSync(marker, "utf8"); } catch {}
  fs.appendFileSync(process.env.FAKE_LOG, "stop-saw-marker=" + JSON.stringify(seen) + "\\n");
  process.exit(Number(process.env.FAKE_STOP_STATUS || 0));
}
if (verb === "start") { fs.appendFileSync(process.env.FAKE_LOG, "start\\n"); process.exit(0); }
if (verb === "exec") {
  // The mail-sending-status question (#1848 O-S1): FAKE_MAIL_STATUS_HANG blocks it, FAKE_MAIL_STATUS_EXIT
  // is its exit status, FAKE_MAIL_STATUS_ANSWER its output (default: a "set up" answer, so a test that
  // does not care about mail never sees the not-set-up line).
  fs.appendFileSync(process.env.FAKE_LOG, "mail-exec=" + JSON.stringify(argv) + "\\n");
  // On the timeout shim (#2039 ruling v2 4 B) the hang writes hung-mail-status for the shim's call, which ends it.
  if (process.env.FAKE_MAIL_STATUS_HANG) {
    if (process.env.ORBIT_TIMEOUT_SHIM_DIR) fs.writeFileSync(process.env.ORBIT_TIMEOUT_SHIM_DIR + "/hung-mail-status." + process.env.ORBIT_TIMEOUT_SHIM_CALL, "");
    setInterval(() => {}, 1000);
    return;
  }
  process.stdout.write(process.env.FAKE_MAIL_STATUS_ANSWER ?? "mail-sending source=ui imported-from-environment=false\\n");
  process.exit(Number(process.env.FAKE_MAIL_STATUS_EXIT || 0));
}
if (verb === "run") {
  if (argv.includes("--preflight")) process.exit(0);
  // #2014: restore.sh asks the owner question first; it changes nothing.
  if (argv.includes("--owner-check")) process.exit(Number(process.env.FAKE_OWNER_CHECK_STATUS || 0));
  const journal = process.env.FAKE_JOURNAL;
  if (argv.includes("--recover") || argv.includes("--finish")) {
    fs.rmSync(journal, { force: true });
    process.exit(Number(process.env.FAKE_ENGINE_STATUS || 0));
  }
  if (process.env.FAKE_JOURNAL_STATE) {
    fs.mkdirSync(path.dirname(journal), { recursive: true });
    fs.writeFileSync(journal, "format_version=1\\nstate=" + process.env.FAKE_JOURNAL_STATE + "\\n");
  }
  process.exit(Number(process.env.FAKE_ENGINE_STATUS || 0));
}
process.exit(1);
`;

function makeDeployment({ customBackups = false } = {}) {
  const deployDir = scratch("orbit-restore-marker-");
  mkdirSync(join(deployDir, "scripts"));
  writeFileSync(join(deployDir, "scripts", "restore.sh"), readFileSync(join(scriptsDir, "restore.sh")));
  writeFileSync(join(deployDir, ".env-orbit"), "ORBIT_IMAGE=orbit-local:abcdef123456\n", { mode: 0o600 });
  mkdirSync(join(deployDir, ".orbit-secrets"), { mode: 0o700 });
  writeFileSync(join(deployDir, ".orbit-secrets", "document-kek"), `${"a".repeat(64)}\n`, { mode: 0o600 });
  const binDir = join(deployDir, "fakebin");
  mkdirSync(binDir);
  writeFileSync(join(binDir, "docker"), FAKE_DOCKER);
  writeFileSync(join(binDir, "curl"), `#!/usr/bin/env bash\nexit "\${FAKE_CURL_STATUS:-0}"\n`);
  chmodSync(join(binDir, "docker"), 0o755);
  chmodSync(join(binDir, "curl"), 0o755);
  const backups = customBackups ? scratch("orbit-restore-backups-") : join(deployDir, "backups");
  return {
    deployDir,
    binDir,
    backups,
    customBackups,
    journal: join(backups, ".orbit-restore", "restore.journal"),
    marker: join(deployDir, ".orbit-restore-pending"),
    log: join(binDir, "log"),
  };
}

function run(d, args, env = {}) {
  rmSync(d.log, { force: true });
  const result = failOnProcessDeadline(
    spawnSync("bash", [join(d.deployDir, "scripts", "restore.sh"), ...args], {
      cwd: d.deployDir,
      encoding: "utf8",
      input: "",
      env: {
        PATH: `${d.binDir}:${process.env.PATH}`,
        HOME: process.env.HOME ?? tmpdir(),
        FAKE_LOG: d.log,
        FAKE_MARKER: d.marker,
        FAKE_JOURNAL: d.journal,
        ORBIT_RESTORE_HEALTH_SECONDS: "1",
        ...(d.customBackups ? { ORBIT_BACKUP_DIR: d.backups } : {}),
        ...env,
      },
      ...processGuard(),
    }),
    { label: `restore.sh ${args.join(" ")}` },
  );
  return { ...result, log: existsSync(d.log) ? readFileSync(d.log, "utf8") : "" };
}

function bundleIn(d) {
  const bundle = join(d.deployDir, "b.tar");
  writeFileSync(bundle, "bundle");
  return bundle;
}
const UNATTENDED = { ORBIT_NONINTERACTIVE_RESTORE: "true" };

describe.each([
  ["the default backups folder", false],
  ["ORBIT_BACKUP_DIR", true],
])("#1823 O-S1 restore.sh marker (%s)", (_name, custom) => {
  it("writes the marker, holding the absolute journal path, before it stops Orbit", () => {
    const d = makeDeployment({ customBackups: custom });
    run(d, ["--yes", bundleIn(d)], { ...UNATTENDED, FAKE_JOURNAL_STATE: "checkpointed", FAKE_ENGINE_STATUS: "1" });
    // The marker was already there, with the journal path, when `compose stop` ran.
    const expected = JSON.stringify(`${d.journal}\n`);
    const loose = JSON.stringify(d.journal);
    const line = readFileSync(d.log, "utf8").split("\n").find((l) => l.startsWith("stop-saw-marker="));
    expect(line, "compose stop should have been called").toBeDefined();
    const seen = JSON.parse(line.slice("stop-saw-marker=".length));
    expect(seen).not.toBe("absent");
    expect(seen.trim()).toBe(JSON.parse(loose));
    expect(expected).toContain(JSON.parse(loose));
  });

  it("keeps the marker while the journal is left (a failed restore)", () => {
    const d = makeDeployment({ customBackups: custom });
    const result = run(d, ["--yes", bundleIn(d)], { ...UNATTENDED, FAKE_JOURNAL_STATE: "checkpointed", FAKE_ENGINE_STATUS: "1" });
    expect(result.status).not.toBe(0);
    expect(existsSync(d.journal)).toBe(true);
    expect(lstatSync(d.marker).isFile()).toBe(true);
    expect(readFileSync(d.marker, "utf8").trim()).toBe(d.journal);
  });

  it("removes the marker together with the journal when the restore finishes (healthy, --finish by the shell)", () => {
    const d = makeDeployment({ customBackups: custom });
    const result = run(d, ["--yes", bundleIn(d)], { ...UNATTENDED, FAKE_JOURNAL_STATE: "database-restored", FAKE_CURL_STATUS: "0" });
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(d.journal)).toBe(false);
    expect(existsSync(d.marker)).toBe(false);
  });

  it("restore.sh --finish keeps the marker when Orbit is not healthy (the journal stays)", () => {
    const d = makeDeployment({ customBackups: custom });
    mkdirSync(dirname(d.journal), { recursive: true });
    writeFileSync(d.journal, "format_version=1\nstate=database-restored\n");
    writeFileSync(d.marker, `${d.journal}\n`);
    const result = run(d, ["--finish"], { FAKE_CURL_STATUS: "7" });
    expect(result.status).not.toBe(0);
    expect(existsSync(d.journal)).toBe(true);
    expect(existsSync(d.marker)).toBe(true);
  });

  it("restore.sh --finish removes the marker together with the journal on success", () => {
    const d = makeDeployment({ customBackups: custom });
    mkdirSync(dirname(d.journal), { recursive: true });
    writeFileSync(d.journal, "format_version=1\nstate=database-restored\n");
    writeFileSync(d.marker, `${d.journal}\n`);
    const result = run(d, ["--finish"], { FAKE_CURL_STATUS: "0" });
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(d.journal)).toBe(false);
    expect(existsSync(d.marker)).toBe(false);
  });

  it("restore.sh --recover removes the marker together with the journal", () => {
    const d = makeDeployment({ customBackups: custom });
    mkdirSync(dirname(d.journal), { recursive: true });
    writeFileSync(d.journal, "format_version=1\nstate=checkpointed\n");
    writeFileSync(d.marker, `${d.journal}\n`);
    const result = run(d, ["--recover"], { FAKE_CURL_STATUS: "0" });
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(d.journal)).toBe(false);
    expect(existsSync(d.marker)).toBe(false);
  });

  it("restore.sh --recover also writes the marker before it stops Orbit", () => {
    const d = makeDeployment({ customBackups: custom });
    mkdirSync(dirname(d.journal), { recursive: true });
    writeFileSync(d.journal, "format_version=1\nstate=checkpointed\n");
    run(d, ["--recover"], { FAKE_CURL_STATUS: "0" });
    const line = readFileSync(d.log, "utf8").split("\n").find((l) => l.startsWith("stop-saw-marker="));
    expect(line).toBeDefined();
    expect(JSON.parse(line.slice("stop-saw-marker=".length)).trim()).toBe(d.journal);
  });
});

describe("#1823 O-S2: restore.sh --finish's Start Orbit failure gives the exact start command", () => {
  it("names `docker compose up -d` when Orbit is not healthy", () => {
    const d = makeDeployment();
    mkdirSync(dirname(d.journal), { recursive: true });
    writeFileSync(d.journal, "format_version=1\nstate=database-restored\n");
    const result = run(d, ["--finish"], { FAKE_CURL_STATUS: "7" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Start Orbit");
    expect(result.stderr).toContain("docker compose up -d");
  });
});

// #1823 review: the marker is removed only once the journal it names is gone,
// and an existing marker that is not ours is never overwritten blindly.
const plantOther = (d, text = "x\n") => {
  const other = join(scratch("orbit-other-journal-"), "restore.journal");
  writeFileSync(other, text);
  return other;
};
const noStop = (result) => expect(result.log).not.toContain("stop-saw-marker");

describe("#1823 review: restore.sh marker lifecycle and refusals", () => {
  it("#1823 review: a restore failing before it stops Orbit keeps an existing marker whose journal still exists", () => {
    const d = makeDeployment();
    mkdirSync(join(d.backups, ".orbit-restore"), { recursive: true });
    writeFileSync(d.journal, "format_version=1\nstate=checkpointed\n");
    writeFileSync(d.marker, `${d.journal}\n`);
    const result = run(d, ["--yes", bundleIn(d)], { ...UNATTENDED, FAKE_STOP_STATUS: "1" });
    expect(result.status).not.toBe(0);
    expect(existsSync(d.journal)).toBe(true);
    expect(lstatSync(d.marker).isFile()).toBe(true);
    expect(readFileSync(d.marker, "utf8").trim()).toBe(d.journal);
  });

  it("#1823 review: a marker naming a different, existing journal refuses before stop, names it, leaves the marker", () => {
    const d = makeDeployment();
    const other = plantOther(d);
    writeFileSync(d.marker, `${other}\n`);
    const result = run(d, ["--yes", bundleIn(d)], UNATTENDED);
    expect(result.status).not.toBe(0);
    noStop(result);
    expect(result.stderr).toMatch(/earlier restore/i);
    expect(result.stderr).toMatch(/unfinished|not finished|has not been finished/i);
    expect(result.stderr).toContain(other);
    expect(readFileSync(d.marker, "utf8")).toBe(`${other}\n`);
  });

  it("#1823 review: a marker naming a different journal that is gone is replaced with the new journal path", () => {
    const d = makeDeployment();
    writeFileSync(d.marker, `${join(scratch("orbit-gone-"), "restore.journal")}\n`);
    run(d, ["--yes", bundleIn(d)], { ...UNATTENDED, FAKE_JOURNAL_STATE: "checkpointed", FAKE_ENGINE_STATUS: "1" });
    const line = readFileSync(d.log, "utf8").split("\n").find((l) => l.startsWith("stop-saw-marker="));
    expect(line, "compose stop should have been called").toBeDefined();
    expect(JSON.parse(line.slice("stop-saw-marker=".length)).trim()).toBe(d.journal);
    expect(readFileSync(d.marker, "utf8").trim()).toBe(d.journal);
  });

  it.each([
    ["a symlink", (d) => { const t = plantOther(d); symlinkSync(t, d.marker); }, (d) => lstatSync(d.marker).isSymbolicLink()],
    ["a directory", (d) => mkdirSync(d.marker), (d) => lstatSync(d.marker).isDirectory()],
    ["unreadable", (d) => { writeFileSync(d.marker, `${d.journal}\n`); chmodSync(d.marker, 0o000); }, (d) => (chmodSync(d.marker, 0o600), readFileSync(d.marker, "utf8") === `${d.journal}\n`)],
    ["empty", (d) => writeFileSync(d.marker, ""), (d) => lstatSync(d.marker).isFile() && lstatSync(d.marker).size === 0],
  ])("#1823 review: a marker that is %s refuses before stop and is left as it is", (_n, plant, intact) => {
    const d = makeDeployment();
    plant(d);
    const result = run(d, ["--yes", bundleIn(d)], UNATTENDED);
    expect(result.status).not.toBe(0);
    noStop(result);
    expect(intact(d)).toBe(true);
  });
});

// #1848 (note 59114) O-R1: the marker is written as a temporary file, synced,
// then published with an exclusive link, so it only ever appears whole. Written
// from the specification alone. A full disk is simulated with PATH shims that
// make `ln` or `sync` exit 1.
const temporaryFiles = (d) => readdirSync(d.deployDir).filter((n) => n.startsWith(".orbit-restore-pending."));
const shimDir = (d, name, body) => {
  const dir = join(d.deployDir, `shim-${name}`);
  mkdirSync(dir);
  writeFileSync(join(dir, name), `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(join(dir, name), 0o755);
  return dir;
};
const withShim = (d, name, body) => ({ ...UNATTENDED, PATH: `${shimDir(d, name, body)}:${d.binDir}:${process.env.PATH}` });
const FAILING_WRITE = { ln: "echo 'ln: No space left on device' >&2; exit 1", sync: "echo 'sync: No space left on device' >&2; exit 1" };
const RESTORED = { FAKE_JOURNAL_STATE: "checkpointed", FAKE_ENGINE_STATUS: "1" };

describe("#1848 O-R1 restore.sh writes the marker whole (temporary file, sync, exclusive link)", () => {
  it("#1848 success: the marker holds exactly the journal path and a newline, and no temporary file is left", () => {
    const d = makeDeployment();
    const result = run(d, ["--yes", bundleIn(d)], { ...UNATTENDED, ...RESTORED });
    expect(result.log).toContain("stop-saw-marker=");
    expect(readFileSync(d.marker, "utf8")).toBe(`${d.journal}\n`);
    expect(temporaryFiles(d)).toEqual([]);
  });

  it("#1848 success: no temporary file is left after a finished restore", () => {
    const d = makeDeployment();
    const result = run(d, ["--yes", bundleIn(d)], { ...UNATTENDED, FAKE_JOURNAL_STATE: "database-restored", FAKE_CURL_STATUS: "0" });
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(d.marker)).toBe(false);
    expect(temporaryFiles(d)).toEqual([]);
  });

  it.each([["ln", "a failing ln (the publish step)"], ["sync", "a failing sync (after the file is written)"]])(
    "#1848 %s fails: restore refuses before stopping Orbit and leaves no marker and no temporary file",
    (name) => {
      const d = makeDeployment();
      const result = run(d, ["--yes", bundleIn(d)], { ...withShim(d, name, FAILING_WRITE[name]), ...RESTORED });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("could not write the restore marker");
      noStop(result);
      expect(result.log).not.toContain("start");
      expect(existsSync(d.marker)).toBe(false);
      expect(temporaryFiles(d)).toEqual([]);
      // A second restore is not blocked by a leftover empty marker.
      const again = run(d, ["--yes", bundleIn(d)], { ...UNATTENDED, ...RESTORED });
      expect(again.stderr).not.toContain("not a readable restore marker");
      expect(again.log).toContain("stop-saw-marker=");
    },
  );

  it("#1848 a write that fails after the file is created (sync fails once the temporary file holds the path) leaves no marker and no temporary file", () => {
    const d = makeDeployment();
    // `sync` fails only once the temporary file holds the journal path: the file exists and is non-empty.
    const body = 'for f in "$@"; do [ -s "$f" ] && { echo "sync: write error" >&2; exit 1; }; done; exit 1';
    const result = run(d, ["--yes", bundleIn(d)], { ...withShim(d, "sync", body), ...RESTORED });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("could not write the restore marker");
    noStop(result);
    expect(existsSync(d.marker)).toBe(false);
    expect(temporaryFiles(d)).toEqual([]);
  });
});

describe("#1848 O-R1 an existing marker is read as today and never overwritten", () => {
  it("#1848 a marker naming this journal continues without writing a new marker (even when ln would fail)", () => {
    const d = makeDeployment();
    mkdirSync(dirname(d.journal), { recursive: true });
    writeFileSync(d.journal, "format_version=1\nstate=checkpointed\n");
    writeFileSync(d.marker, `${d.journal}\n`);
    const result = run(d, ["--yes", bundleIn(d)], { ...withShim(d, "ln", FAILING_WRITE.ln), FAKE_STOP_STATUS: "1" });
    expect(result.stderr).not.toContain("could not write the restore marker");
    expect(result.log).toContain(`stop-saw-marker=${JSON.stringify(`${d.journal}\n`)}`);
    expect(readFileSync(d.marker, "utf8")).toBe(`${d.journal}\n`);
    expect(temporaryFiles(d)).toEqual([]);
  });

  it("#1848 a marker naming a different, existing journal is refused as unfinished and left alone, with no temporary file", () => {
    const d = makeDeployment();
    const other = plantOther(d);
    writeFileSync(d.marker, `${other}\n`);
    const result = run(d, ["--yes", bundleIn(d)], UNATTENDED);
    expect(result.status).not.toBe(0);
    noStop(result);
    expect(result.stderr).toContain(other);
    expect(result.stderr).toMatch(/unfinished/i);
    expect(readFileSync(d.marker, "utf8")).toBe(`${other}\n`);
    expect(temporaryFiles(d)).toEqual([]);
  });

  it("#1848 an empty marker left by the old code is still refused as not readable, and the file is kept", () => {
    const d = makeDeployment();
    writeFileSync(d.marker, "");
    const result = run(d, ["--yes", bundleIn(d)], UNATTENDED);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("not a readable restore marker");
    noStop(result);
    expect(lstatSync(d.marker).isFile()).toBe(true);
    expect(lstatSync(d.marker).size).toBe(0);
    expect(temporaryFiles(d)).toEqual([]);
  });
});

// #1848 (note 59242) O-F8: the unfinished-restore refusal names the exact
// ORBIT_BACKUP_DIR value (the marked journal path minus
// `/.orbit-restore/restore.journal`), shell-quoted, or none when the marked
// path is not of that shape. Written from the specification alone.
const JOURNAL_TAIL = "/.orbit-restore/restore.journal";
const plantBackupsWithJournal = (name) => {
  const b = join(scratch("orbit-other-backups-"), name);
  mkdirSync(join(b, ".orbit-restore"), { recursive: true });
  writeFileSync(join(b, ".orbit-restore", "restore.journal"), "format_version=1\nstate=checkpointed\n");
  return b;
};
// The ORBIT_BACKUP_DIR=<word> assignment the message prints: one shell word (quotes and backslashes allowed).
const printedAssignment = (stderr) =>
  stderr.match(/ORBIT_BACKUP_DIR=(?:'[^']*'|"(?:[^"\\]|\\.)*"|\\.|[^\s'"\\])+/)?.[0];
const evaluated = (assignment) => {
  const r = spawnSync("bash", ["-c", `${assignment}; printf '%s' "$ORBIT_BACKUP_DIR"`], { encoding: "utf8", env: { PATH: process.env.PATH } });
  return r.stdout;
};

describe("#1848 O-F8 the refusal names the ORBIT_BACKUP_DIR value to recover with", () => {
  it.each([["plain", "backups-b"], ["with a space", "my backups b"]])(
    "#1848 O-F8 a marker naming another backups folder (%s): the refusal gives ORBIT_BACKUP_DIR=<that folder>, not its .orbit-restore",
    (_n, folder) => {
      const d = makeDeployment();
      const b = plantBackupsWithJournal(folder);
      writeFileSync(d.marker, `${b}${JOURNAL_TAIL}\n`);
      const result = run(d, ["--yes", bundleIn(d)], UNATTENDED);
      expect(result.status).not.toBe(0);
      noStop(result);
      expect(result.stderr).toMatch(/unfinished/i);
      const assignment = printedAssignment(result.stderr);
      expect(assignment, `no ORBIT_BACKUP_DIR= value in: ${result.stderr}`).toBeDefined();
      // Pasted into bash, the value is B exactly (spaces survive), never B/.orbit-restore.
      expect(evaluated(assignment)).toBe(b);
      expect(result.stderr).not.toContain(`ORBIT_BACKUP_DIR=${b}/.orbit-restore`);
      expect(result.stderr).not.toMatch(/journal's folder/);
      // Existing behaviour: Orbit was not stopped, the marker is kept.
      expect(readFileSync(d.marker, "utf8")).toBe(`${b}${JOURNAL_TAIL}\n`);
      expect(existsSync(join(b, ".orbit-restore", "restore.journal"))).toBe(true);
    },
  );

  it("#1848 O-F8 --recover with the printed value reaches the marked journal (it is the folder restore.sh derives the journal from)", () => {
    const d = makeDeployment();
    const b = plantBackupsWithJournal("backups-b");
    const journal = join(b, ".orbit-restore", "restore.journal");
    writeFileSync(d.marker, `${b}${JOURNAL_TAIL}\n`);
    const refused = run(d, ["--yes", bundleIn(d)], UNATTENDED);
    const value = evaluated(printedAssignment(refused.stderr) ?? "ORBIT_BACKUP_DIR=");
    expect(value).toBe(b);
    const recovered = run(d, ["--recover"], { ORBIT_BACKUP_DIR: value, FAKE_JOURNAL: journal, FAKE_CURL_STATUS: "0" });
    expect(recovered.stderr).not.toMatch(/unfinished/i);
    expect(recovered.status, recovered.stderr).toBe(0);
    expect(recovered.log).toContain("stop-saw-marker=");
    expect(existsSync(journal)).toBe(false);
    expect(existsSync(d.marker)).toBe(false);
  });

  it.each([
    ["a different file name", (b) => join(b, ".orbit-restore", "other.journal")],
    ["no .orbit-restore folder", (b) => join(b, "restore.journal")],
    ["the journal folder only as a prefix", (b) => join(b, ".orbit-restore-x", "restore.journal")],
  ])("#1848 O-F8 a marker naming an existing journal file not ending in %s names that path and gives no ORBIT_BACKUP_DIR value", (_n, pathOf) => {
    const d = makeDeployment();
    const b = scratch("orbit-odd-marker-");
    const odd = pathOf(b);
    mkdirSync(dirname(odd), { recursive: true });
    writeFileSync(odd, "x\n");
    writeFileSync(d.marker, `${odd}\n`);
    const result = run(d, ["--yes", bundleIn(d)], UNATTENDED);
    expect(result.status).not.toBe(0);
    noStop(result);
    expect(result.stderr).toMatch(/unfinished/i);
    expect(result.stderr).toContain(odd);
    expect(result.stderr).not.toContain("ORBIT_BACKUP_DIR=");
    expect(readFileSync(d.marker, "utf8")).toBe(`${odd}\n`);
  });
});

// #1848 O-S1: `restore.sh --finish` (and a restore that finishes) asks whether outgoing mail is
// set up and says so when it is not. Written from the specification alone.
const NONE = "mail-sending source=none imported-from-environment=false\n";
const mailExecs = (result) => result.log.split("\n").filter((l) => l.startsWith("mail-exec=")).map((l) => JSON.parse(l.slice("mail-exec=".length)));
const mailLines = (stderr) => stderr.split("\n").filter((l) => /Administration > Mail/.test(l));
const pendingFinish = (d) => {
  mkdirSync(dirname(d.journal), { recursive: true });
  writeFileSync(d.journal, "format_version=1\nstate=database-restored\n");
  writeFileSync(d.marker, `${d.journal}\n`);
};

describe("#1848 O-S1 restore.sh --finish asks about outgoing mail", () => {
  it("#1848 O-S1 --finish success runs the status exec with the project and env file the other compose calls use", () => {
    const d = makeDeployment();
    pendingFinish(d);
    const result = run(d, ["--finish"], { FAKE_CURL_STATUS: "0" });
    expect(result.status, result.stderr).toBe(0);
    const execs = mailExecs(result);
    expect(execs).toHaveLength(1);
    const argv = execs[0];
    expect(argv[0]).toBe("compose");
    expect(argv[argv.indexOf("--project-name") + 1]).toBeTruthy();
    expect(argv[argv.indexOf("--env-file") + 1]).toMatch(/\.env-orbit$/);
    expect(argv.slice(argv.indexOf("exec"))).toEqual(["exec", "-T", "orbit-app", "node", "/opt/orbit/cli/orbit.js", "mail-sending-status"]);
  });

  it("#1848 O-S1 --finish success with source=none prints one line and exits 0", () => {
    const d = makeDeployment();
    pendingFinish(d);
    const result = run(d, ["--finish"], { FAKE_CURL_STATUS: "0", FAKE_MAIL_STATUS_ANSWER: NONE });
    expect(result.status).toBe(0);
    const lines = mailLines(result.stderr);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/not set up|could not confirm/i);
    expect(lines[0]).toMatch(/password/i);
  });

  it.each([["imported", "mail-sending source=imported imported-from-environment=true\n"], ["ui", "mail-sending source=ui imported-from-environment=false\n"]])(
    "#1848 O-S1 --finish success with source=%s prints nothing",
    (_n, answer) => {
      const d = makeDeployment();
      pendingFinish(d);
      const result = run(d, ["--finish"], { FAKE_CURL_STATUS: "0", FAKE_MAIL_STATUS_ANSWER: answer });
      expect(result.status).toBe(0);
      expect(mailExecs(result)).toHaveLength(1);
      expect(result.stderr).toBe("");
    },
  );

  it("#1848 O-S1 --finish with a failing exec or a multi-line answer prints the line, exit 0", () => {
    for (const env of [{ FAKE_MAIL_STATUS_EXIT: "1" }, { FAKE_MAIL_STATUS_ANSWER: "mail-sending source=ui imported-from-environment=false\nmore\n" }]) {
      const d = makeDeployment();
      pendingFinish(d);
      const result = run(d, ["--finish"], { FAKE_CURL_STATUS: "0", ...env });
      expect(result.status).toBe(0);
      expect(mailLines(result.stderr)).toHaveLength(1);
    }
  });

  it("#1848 O-S1 --finish with a hanging exec is bounded by ORBIT_RESTORE_MAIL_STATUS_SECONDS", () => {
    // #2039: the timeout shim, not a clock, ends the hung exec; its record shows the bound restore.sh gave it.
    const d = makeDeployment();
    pendingFinish(d);
    const shimDir = join(d.deployDir, "timeout-shim");
    mkdirSync(shimDir);
    installTimeoutShim(d.binDir, shimDir);
    const result = run(d, ["--finish"], { FAKE_CURL_STATUS: "0", FAKE_MAIL_STATUS_HANG: "1", ORBIT_RESTORE_MAIL_STATUS_SECONDS: "1", ORBIT_TIMEOUT_SHIM_DIR: shimDir });
    const ended = shimFired(shimDir);
    expect(ended, JSON.stringify(ended)).toHaveLength(1);
    expect(ended[0]).toMatchObject({ marker: "hung-mail-status", status: 124, duration: "1" });
    expect(ended[0].command).toMatch(/^docker compose .* exec -T orbit-app node \/opt\/orbit\/cli\/orbit\.js mail-sending-status$/u);
    expect(result.status).toBe(0);
    expect(mailLines(result.stderr)).toHaveLength(1);
  });

  it("#1848 O-S1 --finish that fails (not healthy, or the journal is not a completed restore) asks nothing", () => {
    const unhealthy = makeDeployment();
    pendingFinish(unhealthy);
    const a = run(unhealthy, ["--finish"], { FAKE_CURL_STATUS: "7", FAKE_MAIL_STATUS_ANSWER: NONE });
    expect(a.status).not.toBe(0);
    expect(mailExecs(a)).toEqual([]);
    expect(mailLines(a.stderr)).toEqual([]);

    const notDone = makeDeployment();
    mkdirSync(dirname(notDone.journal), { recursive: true });
    writeFileSync(notDone.journal, "format_version=1\nstate=checkpointed\n");
    const b = run(notDone, ["--finish"], { FAKE_CURL_STATUS: "0", FAKE_MAIL_STATUS_ANSWER: NONE });
    expect(b.status).not.toBe(0);
    expect(mailExecs(b)).toEqual([]);

    const engineFails = makeDeployment();
    pendingFinish(engineFails);
    const c = run(engineFails, ["--finish"], { FAKE_CURL_STATUS: "0", FAKE_ENGINE_STATUS: "1", FAKE_MAIL_STATUS_ANSWER: NONE });
    expect(c.status).not.toBe(0);
    expect(mailExecs(c)).toEqual([]);
    expect(mailLines(c.stderr)).toEqual([]);
  });
});

describe("#1848 O-S1 a full restore that finishes asks; kept-stopped and --recover do not", () => {
  it("#1848 O-S1 a restore healthy on the restored data (finish step done) asks once and prints the line on source=none", () => {
    const d = makeDeployment();
    const result = run(d, ["--yes", bundleIn(d)], { ...UNATTENDED, FAKE_JOURNAL_STATE: "database-restored", FAKE_CURL_STATUS: "0", FAKE_MAIL_STATUS_ANSWER: NONE });
    expect(result.status, result.stderr).toBe(0);
    expect(mailExecs(result)).toHaveLength(1);
    expect(mailLines(result.stderr)).toHaveLength(1);
  });

  it("#1848 O-S1 a restore healthy with mail set up prints nothing", () => {
    const d = makeDeployment();
    const result = run(d, ["--yes", bundleIn(d)], { ...UNATTENDED, FAKE_JOURNAL_STATE: "database-restored", FAKE_CURL_STATUS: "0" });
    expect(result.status).toBe(0);
    expect(mailExecs(result)).toHaveLength(1);
    expect(result.stderr).toBe("");
  });

  it("#1848 O-S1 a restore kept stopped (not healthy) asks nothing and prints no mail line", () => {
    const d = makeDeployment();
    const result = run(d, ["--yes", bundleIn(d)], { ...UNATTENDED, FAKE_JOURNAL_STATE: "database-restored", FAKE_CURL_STATUS: "7", FAKE_MAIL_STATUS_ANSWER: NONE });
    expect(result.status).not.toBe(0);
    expect(mailExecs(result)).toEqual([]);
    expect(mailLines(result.stderr)).toEqual([]);
  });

  it("#1848 O-S1 a restore failing with a journal left asks nothing", () => {
    const d = makeDeployment();
    const result = run(d, ["--yes", bundleIn(d)], { ...UNATTENDED, ...RESTORED, FAKE_MAIL_STATUS_ANSWER: NONE });
    expect(result.status).not.toBe(0);
    expect(mailExecs(result)).toEqual([]);
    expect(mailLines(result.stderr)).toEqual([]);
  });

  it("#1848 O-S1 --recover asks nothing and prints no mail line", () => {
    const d = makeDeployment();
    mkdirSync(dirname(d.journal), { recursive: true });
    writeFileSync(d.journal, "format_version=1\nstate=checkpointed\n");
    writeFileSync(d.marker, `${d.journal}\n`);
    const result = run(d, ["--recover"], { FAKE_CURL_STATUS: "0", FAKE_MAIL_STATUS_ANSWER: NONE });
    expect(result.status, result.stderr).toBe(0);
    expect(mailExecs(result)).toEqual([]);
    expect(mailLines(result.stderr)).toEqual([]);
  });
});

describe("#1874 O-S3 the unfinished-restore refusal hint", () => {
  it("ends the line carrying the copy-paste command with the command, not a full stop", () => {
    const script = readFileSync(join(scriptsDir, "restore.sh"), "utf8");
    const refusal = script.split("\n").find((line) => line.includes("an earlier restore is unfinished"));
    expect(refusal).toBeDefined();
    expect(refusal).toMatch(/\$marked_hint(?!\.)/u);
    expect(refusal).not.toMatch(/\$\{?marked_hint\}?\./u);
  });
});
