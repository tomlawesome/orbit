import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard, processWatchdog } from "./process-budget.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

/*
 * #2167: the backup/restore drill runs its scenarios from one ordered table, in
 * two groups (`--group 1/2`, `--group 2/2`), and names every scenario.
 *
 * Nothing here needs Docker. The real script runs with a `docker` first on PATH
 * that records each call and fails it, so a run that "does not need Docker" and
 * a refusal "before touching Docker" are shown by an empty call log, not assumed.
 *
 * Requirement 3 (nothing the script checks today is lost in the move to a
 * table) is pinned in two ways, none of which depends on what the builder
 * calls a scenario:
 *   1. INVENTORY: the 23 checks the script ran between creating the recovery
 *      bundle and removing the fixtures, in order, each named by the script
 *      function it calls (and, for the nine bundle cases, the label it passes to
 *      expect_preflight_rejection or expect_restore_acceptance). The script's
 *      own text, comments and function definitions left out, must call each one
 *      exactly once and in this order. Dropping, duplicating, swapping an
 *      entry, or turning a rejection into an acceptance, fails it.
 *   2. COUNT AND GROUPS: `--list-scenarios` prints 23 distinct names, and the
 *      two groups are the first 17 and the last 6 of them.
 */

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const drillPath = join(scriptsDir, "test-backup-restore.sh");
const drillSource = readFileSync(drillPath, "utf8");

const scratchDirs = [];
const blockedPidFiles = [];

afterEach(() => {
  while (blockedPidFiles.length > 0) {
    const pidFile = blockedPidFiles.pop();
    const pid = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : 0;
    let command = "";
    try { command = readFileSync(`/proc/${pid}/cmdline`, "utf8"); } catch { /* gone */ }
    if (pid > 0 && command === "sleep\0infinity\0") try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  }
  while (scratchDirs.length > 0) rmSync(scratchDirs.pop(), { recursive: true, force: true });
});

function makeDir() {
  const dir = mkdtempSync(join(tmpdir(), "orbit-drill-2167-"));
  scratchDirs.push(dir);
  return dir;
}

const readLines = (path) => (existsSync(path) ? readFileSync(path, "utf8").split("\n").filter((line) => line.length > 0) : []);

// ---------------------------------------------------------------------------
// The inventory (requirement 3). Taken by hand from the script at fdb016192:
// the lines between `create_recovery_bundle` and `remove_document_fixture`.
// ---------------------------------------------------------------------------

const REJECT = "expect_preflight_rejection";
const ACCEPT = "expect_restore_acceptance";

// [ number, what it is, [tokens the entry calls, in order] ]. A token is a
// regular expression over the script's code (comments and definitions removed).
const bundleCase = (make, kind, label) => [new RegExp(`\\b${make}\\b`, "u"), new RegExp(`\\b${kind}\\b[^\\n]*['"]${label}['"]`, "u")];
const INVENTORY = [
  ["recovery-bundle diagnostics", [/\btest_recovery_bundle_diagnostics\b/u]],
  ["missing ciphertext object", bundleCase("make_missing_object_bundle", REJECT, "missing ciphertext object")],
  ["missing held IMAP attachment object", bundleCase("make_missing_attachment_object_bundle", REJECT, "missing held IMAP attachment object")],
  ["cross-table duplicate object reference", bundleCase("make_cross_table_duplicate_bundle", REJECT, "cross-table duplicate object reference")],
  ["unreferenced ciphertext object (accepted)", bundleCase("make_extra_object_bundle", ACCEPT, "unreferenced ciphertext object")],
  ["truncated ciphertext object", bundleCase("make_truncated_object_bundle", REJECT, "truncated ciphertext object")],
  ["size-mismatched ciphertext object", bundleCase("make_size_mismatch_bundle", REJECT, "size-mismatched ciphertext object")],
  ["corrupt manifest", bundleCase("make_corrupt_manifest_bundle", REJECT, "corrupt manifest")],
  ["corrupt manifest authentication tag", bundleCase("make_corrupt_hmac_bundle", REJECT, "corrupt manifest authentication tag")],
  ["corrupt checksum", bundleCase("make_corrupt_checksum_bundle", REJECT, "corrupt checksum")],
  ["invalid database archive", bundleCase("make_invalid_database_bundle", REJECT, "invalid database archive")],
  ["local key rejections", [/\btest_local_key_rejections\b/u]],
  ["missing crypto metadata, available", [/\btest_missing_crypto_metadata[^\w\n]{1,8}available\b/u]],
  ["missing crypto metadata, pending_deletion", [/\btest_missing_crypto_metadata[^\w\n]{1,8}pending_deletion\b/u]],
  ["incomplete correspondence query", [/\btest_incomplete_correspondence_query\b/u]],
  ["journal publication failures", [/\btest_journal_publication_failures\b/u]],
  ["ordinary rollback", [/\btest_ordinary_rollback\b/u]],
  // Group 2 starts here (requirement 5).
  ["checkpoint failure recovery", [/\btest_checkpoint_failure_recovery\b/u]],
  ["hard interruption recovery", [/\btest_hard_interruption_recovery\b/u]],
  ["wrong recovery material", [/\btest_wrong_recovery_material\b/u]],
  ["import with missing key", [/\btest_import_with_missing_key\b/u]],
  ["restore removes post-backup table", [/\btest_restore_removes_post_backup_table\b/u]],
  ["restore during maintenance", [/\btest_restore_during_maintenance\b/u]],
];
const GROUP_1_SIZE = 17; // "from the recovery-bundle diagnostics through the ordinary rollback"
const GROUP_2_SIZE = INVENTORY.length - GROUP_1_SIZE; // "from the checkpoint-failure recovery to the end"

// The script's code: whole-line comments gone, and the line that defines a
// function (`name() {`) gone, so a function is not "called" by being defined.
function codeOf(source) {
  return source
    .split("\n")
    .filter((line) => !/^\s*#/u.test(line) && !/^\s*[A-Za-z_][A-Za-z0-9_]*\(\)\s*\{/u.test(line))
    .join("\n");
}

/** What is wrong with the way `source` calls the inventory: a list of sentences, empty when it is right. */
function inventoryProblems(source) {
  const code = codeOf(source);
  const problems = [];
  let previous = { at: -1, what: "the start" };
  for (const [entry, tokens] of INVENTORY) {
    for (const token of tokens) {
      const hits = [...code.matchAll(new RegExp(token.source, "gu"))];
      if (hits.length === 0) {
        problems.push(`"${entry}": ${token} is never called`);
        continue;
      }
      if (hits.length > 1) problems.push(`"${entry}": ${token} is called ${hits.length} times, not once`);
      if (hits[0].index < previous.at) problems.push(`"${entry}": ${token} comes before ${previous.what}`);
      else previous = { at: hits[0].index, what: `${token} ("${entry}")` };
    }
  }
  return problems;
}

// A script with just the table in it, to show the detector catches each fault.
const SYNTHETIC = ["main_line", ...INVENTORY.flatMap(([, tokens]) => tokens.map((token) => syntheticLine(token)))].join("\n");
function syntheticLine(token) {
  return token.source
    .replace(/\\b/gu, "")
    .replace(/\[\^\\w\\n\]\{1,8\}/gu, " ")
    .replace(/\[\^\\n\]\*/gu, ' "$d/x.tar" ')
    .replace(/\['"\]/gu, "'")
    .replace(/\\u/gu, "");
}

describe("the scenario inventory (#2167 point 3), shown to catch each fault", () => {
  it("is quiet for the table as it stands, so the checks below are about the script's own calls", () => {
    expect(inventoryProblems(SYNTHETIC)).toEqual([]);
  });

  it("catches a dropped check", () => {
    const lines = SYNTHETIC.split("\n");
    for (const needle of ["test_ordinary_rollback", "make_corrupt_hmac_bundle", "test_wrong_recovery_material"]) {
      const kept = lines.filter((line) => !line.includes(needle)).join("\n");
      expect(inventoryProblems(kept).join("\n"), needle).toContain("is never called");
    }
  });

  it("catches a check that is run twice", () => {
    expect(inventoryProblems(`${SYNTHETIC}\ntest_import_with_missing_key`).join("\n")).toContain("is called 2 times");
  });

  it("catches two checks run in the other order", () => {
    const lines = SYNTHETIC.split("\n");
    const a = lines.findIndex((line) => line.includes("test_checkpoint_failure_recovery"));
    const b = lines.findIndex((line) => line.includes("test_hard_interruption_recovery"));
    [lines[a], lines[b]] = [lines[b], lines[a]];
    expect(inventoryProblems(lines.join("\n")).join("\n")).toContain("comes before");
  });

  it("catches a rejection that has become an acceptance, and the other way round", () => {
    const flipped = SYNTHETIC.replace(`${ACCEPT} "$d/x.tar" 'unreferenced`, `${REJECT} "$d/x.tar" 'unreferenced`);
    expect(flipped).not.toBe(SYNTHETIC);
    expect(inventoryProblems(flipped).join("\n")).toContain("unreferenced ciphertext object");
    const other = SYNTHETIC.replace(`${REJECT} "$d/x.tar" 'truncated`, `${ACCEPT} "$d/x.tar" 'truncated`);
    expect(other).not.toBe(SYNTHETIC);
    expect(inventoryProblems(other).join("\n")).toContain("truncated ciphertext object");
  });

  it("ignores a name that only appears in a comment or a definition", () => {
    const commented = SYNTHETIC.split("\n").map((line) => (line.includes("test_ordinary_rollback") ? `# ${line}` : line)).join("\n");
    expect(inventoryProblems(commented).join("\n")).toContain("test_ordinary_rollback");
    const defined = SYNTHETIC.split("\n").map((line) => (line.includes("test_ordinary_rollback") ? "test_ordinary_rollback() {" : line)).join("\n");
    expect(inventoryProblems(defined).join("\n")).toContain("test_ordinary_rollback");
  });
});

describe("scripts/test-backup-restore.sh calls every check it ran before the table, once each, in order (#2167 point 3)", () => {
  it("holds the 23 checks", () => {
    expect(INVENTORY).toHaveLength(23);
  });

  it("calls each check of the inventory exactly once, in the inventory's order", () => {
    expect(inventoryProblems(drillSource)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The real script, with a docker that records every call and fails it.
// ---------------------------------------------------------------------------

function cleanEnv() {
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(ORBIT_|COMPOSE_|CI_NODE_)/u.test(key)),
  );
}

/** A scratch run: a `docker` that logs every call and exits 1 (or, with `succeed`, 0). */
function prepare({ mode = "record-and-fail" } = {}) {
  const dir = makeDir();
  const binDir = join(dir, "bin");
  mkdirSync(binDir);
  const calls = join(dir, "docker-calls.log");
  const pidFile = join(dir, "blocked.pid");
  blockedPidFiles.push(pidFile);
  writeFileSync(calls, "");
  writeFileSync(
    join(binDir, "docker"),
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${calls}"
if [[ "${mode}" == block && " $* " == *" --user orbit:orbit "* ]]; then
  printf '%s' "$$" > "${pidFile}"
  printf 'stub-docker-blocked\\n' >&2
  exec sleep infinity
fi
if [[ "${mode}" == own-fail ]]; then
  # --own-stack: the image build and the other set-up calls work; the push to the registry does not.
  [[ "$1" == push ]] && exit 1
  exit 0
fi
exit 1
`,
  );
  chmodSync(join(binDir, "docker"), 0o755);
  const secrets = join(dir, ".orbit-secrets");
  mkdirSync(secrets);
  writeFileSync(join(secrets, "document-kek"), "kek\n");
  return {
    dir,
    calls,
    pidFile,
    env(extra = {}) {
      return {
        ...cleanEnv(),
        PATH: `${binDir}:${process.env.PATH}`,
        TMPDIR: dir,
        ORBIT_ENV_FILE: join(dir, ".env-orbit"),
        ORBIT_BACKUP_DIR: join(dir, "backups"),
        ORBIT_EVIDENCE_ROOT: join(dir, "evidence"),
        ORBIT_BACKUP_TEST_TEARDOWN_HEALTH_SECONDS: "1",
        ...extra,
      };
    },
  };
}

async function freePort() {
  const server = createNetServer();
  const port = await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function prepareBorrowed(mode) {
  const run = prepare({ mode });
  writeFileSync(join(run.dir, ".env-orbit"), `ORBIT_BIND_ADDRESS=127.0.0.1\nORBIT_PORT=${await freePort()}\n`);
  return run;
}

function runDrill(run, args, extraEnv = {}) {
  return failOnProcessDeadline(spawnSync("bash", [drillPath, ...args], { encoding: "utf8", env: run.env(extraEnv), ...processGuard() }), {
    label: `drill ${args.join(" ")}`,
  });
}

const dockerCalls = (run) => readLines(run.calls);
const leftovers = (run) => readdirSync(run.dir).filter((name) => /^orbit-backup-(test|drill)\./u.test(name));
const evidenceDirs = (run) => (existsSync(join(run.dir, "evidence")) ? readdirSync(join(run.dir, "evidence")) : []);
const namesOf = (result) => result.stdout.split("\n").filter((line) => line.length > 0);

describe("scripts/test-backup-restore.sh --list-scenarios (#2167 points 3 and 4)", () => {
  it("prints the table, one name a line, exits 0, and never calls Docker", () => {
    const run = prepare();
    const result = runDrill(run, ["--list-scenarios"]);
    expect(result.status, result.stderr).toBe(0);
    expect(dockerCalls(run), "docker was called").toEqual([]);
    const names = namesOf(result);
    expect(names, "one name a line, nothing else").toHaveLength(INVENTORY.length);
    expect(result.stdout.endsWith("\n")).toBe(true);
    expect(result.stdout).not.toMatch(/\n\n/u);
    for (const name of names) expect(name, "a name has no padding").toBe(name.trim());
    expect(new Set(names).size, "every name is different").toBe(names.length);
    // It starts nothing, so there is nothing to tear down or keep.
    expect(result.stderr).not.toContain("teardown");
    expect(evidenceDirs(run)).toEqual([]);
    expect(leftovers(run)).toEqual([]);
  });

  it("prints the same table whichever side of --group the option is on, and does not need --own-stack", () => {
    const run = prepare();
    const whole = runDrill(run, ["--list-scenarios"]);
    const again = runDrill(run, ["--list-scenarios"]);
    expect(again.stdout, "the table is the same each time").toBe(whole.stdout);
    for (const group of ["1/2", "2/2"]) {
      const a = runDrill(run, ["--list-scenarios", "--group", group]);
      const b = runDrill(run, ["--group", group, "--list-scenarios"]);
      expect(a.status, a.stderr).toBe(0);
      expect(b.status, b.stderr).toBe(0);
      expect(a.stdout).toBe(b.stdout);
    }
    expect(dockerCalls(run)).toEqual([]);
  });

  it(`--group 1/2 prints the first ${GROUP_1_SIZE} names and --group 2/2 the last ${GROUP_2_SIZE}, together the whole table in order, sharing none (points 4 and 5)`, () => {
    const run = prepare();
    const whole = namesOf(runDrill(run, ["--list-scenarios"]));
    const first = runDrill(run, ["--list-scenarios", "--group", "1/2"]);
    const second = runDrill(run, ["--list-scenarios", "--group", "2/2"]);
    expect(first.status, first.stderr).toBe(0);
    expect(second.status, second.stderr).toBe(0);
    const one = namesOf(first);
    const two = namesOf(second);
    expect(whole, "the table is not empty").toHaveLength(INVENTORY.length);
    expect(one, "group 1: recovery-bundle diagnostics through the ordinary rollback").toEqual(whole.slice(0, GROUP_1_SIZE));
    expect(two, "group 2: checkpoint-failure recovery to the end").toEqual(whole.slice(GROUP_1_SIZE));
    expect(one.filter((name) => two.includes(name)), "a name in both groups").toEqual([]);
    expect([...one, ...two]).toEqual(whole);
    expect(dockerCalls(run)).toEqual([]);
  });
});

describe("scripts/test-backup-restore.sh --group, a value it does not know (#2167 point 7)", () => {
  // A refusal can pass with no code at all, so the cases that must work are here too.
  it("accepts 1/2 and 2/2 (the cases the refusals below are measured against)", () => {
    const run = prepare();
    for (const group of ["1/2", "2/2"]) {
      const result = runDrill(run, ["--list-scenarios", "--group", group]);
      expect(result.status, `--group ${group}: ${result.stderr}`).toBe(0);
      expect(namesOf(result).length).toBeGreaterThan(0);
    }
  });

  it.each(["3/2", "0/2", "1/3", "2/3", "1/1", "1/4", "01/2", "2/02", "1", "1/2/3", "/2", "1/", "a/b", "1 / 2", "-1/2", ""])(
    "refuses --group %j with exit 2 and a message, before touching Docker",
    (value) => {
      for (const extra of [[], ["--own-stack"], ["--list-scenarios"]]) {
        const run = prepare();
        const result = runDrill(run, ["--group", value, ...extra]);
        expect(result.status, `${extra.join(" ")}: ${result.stderr}`).toBe(2);
        expect(result.stderr, "a message that names the option").toMatch(/--group|group/iu);
        // --group is an option the script has; a bad value is not an "unknown option" (which is all an old script says).
        expect(result.stderr, "refused as an unknown option, not as a bad value").not.toMatch(/unknown option/iu);
        expect(result.stdout, "it lists nothing").toBe("");
        expect(dockerCalls(run), "docker was called").toEqual([]);
        expect(result.stderr).not.toContain("teardown");
        expect(evidenceDirs(run)).toEqual([]);
        expect(leftovers(run)).toEqual([]);
      }
    },
  );

  it("refuses --group with no value, with exit 2 and before touching Docker", () => {
    const run = prepare();
    const result = runDrill(run, ["--group"]);
    expect(result.status, result.stderr).toBe(2);
    expect(result.stderr).toMatch(/group/iu);
    expect(result.stderr).not.toMatch(/unknown option/iu);
    expect(dockerCalls(run)).toEqual([]);
  });
});

describe("scripts/test-backup-restore.sh --group runs the set-up and the same teardown (#2167 points 6 and 16)", () => {
  it.each(["1/2", "2/2"])("--group %s starts the run (seeds the deployment) and tears down exactly once on failure, keeping the evidence", async (group) => {
    const run = await prepareBorrowed("record-and-fail");
    const result = runDrill(run, ["--group", group]);
    expect(result.status, "a failure of the run, not a refusal of the option").not.toBe(0);
    expect(result.status, result.stderr).not.toBe(2);
    expect(result.stderr.match(/teardown: starting/g)).toHaveLength(1);
    const calls = dockerCalls(run);
    expect(calls.length, "the set-up reached Docker").toBeGreaterThan(0);
    expect(calls.some((call) => call.includes("delete from households")), "fixtures removed again").toBe(true);
    expect(calls.some((call) => / down( |$)| volume | network /u.test(call)), "a borrowed deployment is not taken down").toBe(false);
    expect(leftovers(run)).toEqual([]);
    const evidence = evidenceDirs(run);
    expect(evidence).toHaveLength(1);
    expect(readFileSync(join(run.dir, "evidence", evidence[0], "run-info.txt"), "utf8")).toMatch(/last_failed_command=line \d+:/u);
  });

  function signalWhenBlocked(args, env, signal) {
    return new Promise((resolve, reject) => {
      const child = spawn("bash", args, { env, detached: true });
      let stderr = "";
      let signalled = false;
      const watchdog = processWatchdog({ label: `drill ${signal}`, kill: () => child.kill("SIGKILL") });
      child.stdout.on("data", () => watchdog.touch());
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
        watchdog.touch();
        if (!signalled && stderr.includes("stub-docker-blocked")) {
          signalled = true;
          process.kill(-child.pid, signal);
        }
      });
      child.on("error", (error) => {
        watchdog.stop();
        reject(error);
      });
      child.on("close", (status) => {
        watchdog.stop();
        if (watchdog.reason) reject(watchdog.error({ stdout: "", stderr }));
        else resolve({ status, stderr });
      });
    });
  }

  it.each([
    ["1/2", "SIGTERM", 143],
    ["2/2", "SIGTERM", 143],
    ["1/2", "SIGINT", 130],
    ["2/2", "SIGINT", 130],
  ])("--group %s tears down exactly once on %s, even while docker is blocked", async (group, signal, expectedStatus) => {
    const run = await prepareBorrowed("block");
    const outcome = await signalWhenBlocked([drillPath, "--group", group], run.env(), signal);
    expect(outcome.status, outcome.stderr).toBe(expectedStatus);
    expect(outcome.stderr.match(/teardown: starting/g)).toHaveLength(1);
    expect(dockerCalls(run).some((call) => call.includes("delete from households"))).toBe(true);
    expect(leftovers(run)).toEqual([]);
    expect(evidenceDirs(run)).toHaveLength(1);
  });
});

describe("scripts/test-backup-restore.sh --own-stack takes the image from ORBIT_BACKUP_DRILL_IMAGE, and builds only when it is unset (#2167 point 2)", () => {
  const REFERENCE = "registry.invalid/orbit:pipeline-image";

  it.each([[[]], [["--group", "1/2"]], [["--group", "2/2"]]])("with it unset, %j builds the working-tree image", (extra) => {
    const run = prepare({ mode: "own-fail" });
    const result = runDrill(run, ["--own-stack", ...extra]);
    expect(result.status, "the stub fails the push, after the build").not.toBe(0);
    expect(result.status, result.stderr).not.toBe(2);
    const calls = dockerCalls(run);
    expect(calls.some((call) => call.startsWith("build ")), "docker build was not run").toBe(true);
    expect(calls.some((call) => call.startsWith("tag ") && call.includes(REFERENCE))).toBe(false);
  });

  it.each([[[]], [["--group", "1/2"]], [["--group", "2/2"]]])("with it set, %j builds nothing and tags the given image for the local registry", (extra) => {
    const run = prepare({ mode: "own-fail" });
    const result = runDrill(run, ["--own-stack", ...extra], { ORBIT_BACKUP_DRILL_IMAGE: REFERENCE });
    expect(result.status, "the stub fails the push, after the tag").not.toBe(0);
    expect(result.status, result.stderr).not.toBe(2);
    const calls = dockerCalls(run);
    expect(calls.filter((call) => call.startsWith("build ")), "docker build was run").toEqual([]);
    expect(calls.some((call) => call.startsWith(`tag ${REFERENCE} `)), "the given image was not the one tagged").toBe(true);
    expect(leftovers(run), "the work directory is removed").toEqual([]);
  });
});
