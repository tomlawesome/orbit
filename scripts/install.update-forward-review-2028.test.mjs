// #2028 (update dead ends), the forward run: the faults found when the held
// branches were joined. Written from that review's specification (points 1, 2,
// 4 and 5) alone, before the fix; the tests of a fault are expected to fail
// until it is built.
// 1. An ORBIT_IMAGE exported in the shell changes nothing: every Compose call
//    from the first step to the last, and the engine the backup runs, get the
//    image the run resolved.
// 2. A refusal in the backup step (Orbit stopped, files replaced) never says
//    that nothing was changed and never tells the person to start Orbit; it
//    gives the reason and, where there is one, the thing to check, then F4.
// 4. A signal while that step's readiness check or measuring runs ends the
//    run as any failed step, with the signal's exit status.
// 5. With only the restore-pending marker and the backups in another folder,
//    the restore command names that folder. (The usual folder:
//    install.update-forward-2028-checks.test.mjs.)
// Point 3, the ordinary update's words, is pinned already: in full by
// install.update-room-1986, -measure-stall-2033 and -readiness-hardening.
//
// Fixtures: update-forward-2028-fixture.mjs, its representative folder.
//
// Choices made here, where the specification gives no exact form:
// - Compose prefers an exported ORBIT_IMAGE over the env file, so each call's
//   own environment is read (compose-trace.jsonl), and the image the fake
//   created the containers from (stack-image). A call given no ORBIT_IMAGE takes
//   the env file's: right from the backup step on, as the files step wrote it.
// - The fake backup.sh runs no engine, so here it first makes the real one's
//   Compose `run orbit-app` call, with the environment it was itself given.
// - The backup step makes its checks only when the database was down as the run
//   began: the first database probe fails and the later ones answer.
// - "Tells the person to start Orbit" includes asking them to check that Orbit
//   is running. A reason and a thing to check are looked for by a word or two.
// - A signal goes to the run's whole process group, as Ctrl-C does.

import { chmodSync, cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { eventLines, fakeBackupAssetsEnv, imageRepository, makeFakeBin, runInstallSignalled, scratchDir, treeSnapshot } from "./install-test-support.mjs";
import { RECOVER_LINE, composeTrace, updateEnv } from "./install-update-1987-fixture.mjs";
import {
  F2,
  F4,
  FOLDERS,
  NEW_IMAGE,
  REPRESENTATIVE,
  buildTemplates,
  callLines,
  envImage,
  expectAppNotRunningAtEnd,
  expectF4,
  expectForwardDone,
  expectForwardGuard,
  expectUnchanged,
  forward,
  forwardSteps,
  isStackStop,
  killedForward,
  recoveryCommands,
  said,
  unattended,
  unchangedView,
  writeRecord,
} from "./update-forward-2028-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 4, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 6 });

beforeAll(buildTemplates);

const TEST_WAIT_SH = fileURLToPath(new URL("./test-wait.sh", import.meta.url));
/** The database down for the run's first look at it, up after that (the count is kept in FAKE_STATE_DIR). */
const DOWN_AT_FIRST = { FAKE_PROBE_FAIL_TIMES: JSON.stringify({ "orbit-db": 1 }) };

/** PATH with `name` replaced, in a fake bin of its own, by a bash script that may exec "$REAL", the one it replaces. */
function withCommand(name, body) {
  const real = makeFakeBin();
  const dir = scratchDir("bin-2028r");
  writeFileSync(join(dir, name), `#!/usr/bin/env bash\nREAL='${name === "docker" ? join(real, name) : `/usr/bin/${name}`}'\n${body}`);
  chmodSync(join(dir, name), 0o755);
  return { PATH: `${dir}:${real}:${process.env.PATH}` };
}

// --- 1. the image ------------------------------------------------------------------------------

describe("install.sh --update, a forward run with another ORBIT_IMAGE exported (#2028 review, the image)", () => {
  const OTHER_IMAGE = `${imageRepository}@sha256:${"9".repeat(64)}`;

  /** The bundled files, whose backup.sh first runs its engine as the real one does. */
  function assetsWithBackupEngine() {
    const root = join(scratchDir("assets-2028r"), "assets");
    cpSync(fakeBackupAssetsEnv("new").FAKE_ASSETS_ROOT, root, { recursive: true, preserveTimestamps: true });
    const script = join(root, "scripts", "backup.sh");
    const engine = 'docker compose --project-name orbit --env-file .env-orbit run --rm --no-deps -T --entrypoint node orbit-app /opt/orbit/cli/orbit.js backup "$@" >/dev/null || exit 1';
    writeFileSync(script, readFileSync(script, "utf8").replace("\n", `\n${engine}\n`));
    return { FAKE_ASSETS_ROOT: root };
  }

  /** From the run's first change to the stack to its end, every Compose call would use the resolved image. */
  function expectResolvedImage(result, dir) {
    const trace = composeTrace(result);
    const calls = trace.slice(trace.findIndex(({ sub }) => sub === "stop" || sub === "up"));
    expect(calls.length, "the run reached its steps").toBeGreaterThan(1);
    const firstUp = calls.findIndex(({ sub }) => sub === "up");
    const used = ({ orbitImage }, index) => orbitImage ?? (index >= firstUp ? envImage(dir) : "the env file's, not yet rewritten");
    const wrong = calls.filter((call, index) => used(call, index) !== NEW_IMAGE).map(({ argv, orbitImage }) => `${orbitImage}: ${argv.slice(4).join(" ").slice(0, 80)}`);
    expect(wrong, "Compose calls that would use another image").toEqual([]);
    expect(readFileSync(join(result.logDir, "stack-image"), "utf8"), "the containers' image").toBe(NEW_IMAGE);
  }

  it("a run from the top: every Compose call and the backup's engine use the resolved image, and it ends healthy", () => {
    const built = REPRESENTATIVE.build();
    const before = treeSnapshot(built.dir);
    const result = forward(built.dir, { ORBIT_IMAGE: OTHER_IMAGE, ...assetsWithBackupEngine() });
    const engine = composeTrace(result).filter(({ argv }) => argv.includes("/opt/orbit/cli/orbit.js") && argv.includes("backup"));
    expect(engine.length, "the backup's engine ran").toBeGreaterThan(0);
    expect([...new Set(engine.map(({ orbitImage }) => orbitImage ?? envImage(built.dir)))], "the image of the backup's engine").toEqual([NEW_IMAGE]);
    expectResolvedImage(result, built.dir);
    expectForwardDone(result, built.dir, before);
  });

  it("a run carried on at its start step: the containers are created and started from the resolved image", async () => {
    const built = REPRESENTATIVE.build();
    const before = treeSnapshot(built.dir);
    const killed = await killedForward(built.dir, { FAKE_MV_HANG_RECORD_STEP: "start" });
    expect(killed.signalSent, killed.stderr).toBe(true);
    const again = unattended(built.dir, { ORBIT_IMAGE: OTHER_IMAGE });
    expect(forwardSteps(again)[0], "carried on at its start step").toBe("start");
    expectResolvedImage(again, built.dir);
    expectForwardDone(again, built.dir, before, { runs: [killed, again] });
  });
});

// --- 2. what a refusal in the backup step says -------------------------------------------------

/** The database down, then up for the backup step's own wait, then down again when the readiness check looks. */
const downAgain = () =>
  withCommand(
    "docker",
    `if [[ " $* " == *" exec -T orbit-db "* ]]; then
  echo probe >> "$FAKE_STATE_DIR/db-probes"
  if [[ "$(wc -l < "$FAKE_STATE_DIR/db-probes")" != 2 ]]; then echo "docker $*" >> "$FAKE_CALL_LOG"; exit 1; fi
fi
exec "$REAL" "$@"
`,
  );

/**
 * A measuring one-off that prints `printed`, then nothing more until the installer stops it. The installer's own poll
 * (its \`sleep\`) is held until its reader has counted those lines, so the stall it names never depends on how soon the
 * fake starts.
 */
const stalled = (...printed) => ({
  ...DOWN_AT_FIRST,
  ...withCommand(
    "sleep",
    `export PATH=/usr/bin:/bin
read_so_far() {
  local dir seen=0
  dir="$(compgen -G "$TMPDIR/orbit-update-measure.*")" || return 0
  { read -r seen < "$dir/seen"; } 2>/dev/null
  ((\${seen:-0} >= ${printed.length}))
}
. '${TEST_WAIT_SH}'
wait_until "" read_so_far
exec "$REAL" "$@"
`,
  ),
  TMPDIR: scratchDir("tmp-2028r"),
  ORBIT_INSTALLER_MEASURE_STALL_SECONDS: "1",
  FAKE_MEASURE_SCRIPT: JSON.stringify([...printed.map((line) => ({ out: `${line}\n` })), { hang: true }]),
});

const REFUSALS = [
  ["the database not running when the readiness check looks", downAgain, /database/iu],
  ["no sizes from the measuring", () => ({ ...DOWN_AT_FIRST, FAKE_MEASURE_STDOUT: "update-measure: database\n" }), /database|size|measure/iu],
  ["sizes that could not be measured", () => ({ ...DOWN_AT_FIRST, FAKE_MEASURE_EXIT: "1" }), /measure/iu],
  ["sizes that could not be read", () => ({ ...DOWN_AT_FIRST, FAKE_MEASURE_STDOUT: "update-measure: sizes database=many documents=1\n" }), /size/iu],
  ["measuring the database made no progress", () => stalled("update-measure: database"), /database.*no progress/iu, /check[^.]*database/iu],
  [
    "measuring the documents made no progress",
    () => stalled("update-measure: database", "update-measure: documents entries=5"),
    /documents.*no progress/iu,
    /check[^.]*(?:disk|documents)/iu,
  ],
  ["the measuring did not start", () => stalled(), /did not start/iu, /check[^.]*Docker/iu],
  ["the readiness check could not run", () => ({ ...DOWN_AT_FIRST, FAKE_READINESS_EXIT: "2" }), /\bready\b|readiness/iu],
  ["too little room", () => ({ ...DOWN_AT_FIRST, FAKE_FREE_BYTES: "1048576" }), /room|space/iu, /\bfree\b[^.]*space|ORBIT_BACKUP_DIR/iu],
];
const UNTRUE_NOW = /nothing (?:(?:was|has|had|is) )?(?:been )?changed|changed nothing|\b(?:re)?start Orbit\b|Orbit is running/iu;

describe("install.sh --update, a refusal in the forward run's backup step (#2028 review, the words)", () => {
  it.each(REFUSALS)("%s: the reason, no word that nothing was changed or to start Orbit, then F4", (_label, env, reason, check) => {
    const built = REPRESENTATIVE.build();
    const result = forward(built.dir, env());
    expectF4(result, "backup", built.dir);
    expectForwardGuard(built.dir);
    expectAppNotRunningAtEnd(result);
    const lines = said(result);
    expect(lines.find((line) => F4()[0].test(line)), "F4 gives the reason").toMatch(reason);
    const afterScreen = lines.slice(lines.findIndex((line) => F2([REPRESENTATIVE.code])[2].test(line)) + 1);
    if (check) expect(afterScreen.join("\n"), "what to check").toMatch(check);
    expect(afterScreen.filter((line) => UNTRUE_NOW.test(line)), "Orbit is stopped and files were replaced").toEqual([]);
  });
});

// --- 4. a signal in the backup step ------------------------------------------------------------

/**
 * The backup step's readiness one-off, held until it is stopped (hung-preflight holds its pid). An installer that ends
 * without stopping it leaves it holding the run's output open: the harness then reports "no output for 20000ms".
 */
const heldPreflight = () =>
  withCommand(
    "docker",
    `if [[ " $* " == *" --preflight "* ]]; then
  echo "docker $*" >> "$FAKE_CALL_LOG"
  echo "$$" > "$FAKE_STATE_DIR/hung-preflight"
  exec sleep infinity
fi
exec "$REAL" "$@"
`,
  );
const WHILE = [
  ["the readiness check", "preflight", heldPreflight],
  ["the measuring", "measure", () => ({ FAKE_MEASURE_SCRIPT: JSON.stringify([{ out: "update-measure: database\n" }, { hang: true }]) })],
];
const SIGNALS = [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]];

describe("install.sh --update, a signal in the forward run's backup step (#2028 review, signals)", () => {
  it.each(WHILE.flatMap(([label, name, env]) => SIGNALS.map(([signal, status]) => [signal, label, status, name, env])))(
    "%s during %s: exit %i, the one-off removed, the database stopped, F4, one failed event; the next run carries on",
    async (signal, _label, status, name, env) => {
      const built = REPRESENTATIVE.build();
      const before = treeSnapshot(built.dir);
      const mvLog = join(scratchDir("mvlog-2028r"), "mv.jsonl");
      const settings = updateEnv({ ORBIT_UPDATE_FORWARD: "yes", FAKE_MV_LOG: mvLog, FAKE_STATE_DIR: scratchDir("state-2028r"), ...DOWN_AT_FIRST, ...env() });
      const stopped = { ...(await runInstallSignalled(built.dir, settings, { signal, marker: `hung-${name}`, args: ["--plain", "--update"] })), mvLog };
      expect(stopped.signalSent, `the signal was sent\n${stopped.stderr}`).toBe(true);
      expect(stopped.status, stopped.stderr).toBe(status);
      const calls = callLines(stopped);
      expect(calls.filter((line) => line.startsWith(`docker rm -f orbit-update-${name}-`)).length, "the one-off container was removed").toBeGreaterThan(0);
      expect(stopped.hungAlive, "the one-off was stopped").toBe(false);
      expect(calls.findLastIndex(isStackStop), "the database was stopped again").toBeGreaterThan(calls.findLastIndex((line) => line.endsWith(" start orbit-db")));
      expectF4(stopped, "backup", built.dir);
      expect(eventLines(stopped.stdout).filter((line) => line.includes(" state=failed ")), "one terminal failed event").toHaveLength(1);
      expectForwardGuard(built.dir);
      const again = unattended(built.dir);
      expect(forwardSteps(again)[0], "carried on from the backup step").toBe("backup");
      expectForwardDone(again, built.dir, before, { runs: [stopped, again] });
    },
  );
});

// --- 5. the restore command --------------------------------------------------------------------

describe("install.sh --update, a forward run refused by the restore-pending marker alone, the backups elsewhere (#2028 review, the restore command)", () => {
  it.each([
    ["this run's ORBIT_BACKUP_DIR", REPRESENTATIVE, (_built, elsewhere) => ({ ORBIT_BACKUP_DIR: elsewhere })],
    [
      "the record's backup, this run started without ORBIT_BACKUP_DIR",
      FOLDERS.find((folder) => folder.id === "rollback-stopped"),
      (built, elsewhere) => {
        const backup = join(elsewhere, "orbit-20261127-101500.tar");
        writeFileSync(backup, "fake Orbit backup bundle\n", { mode: 0o600 });
        writeRecord(built, { backup });
        return {};
      },
    ],
  ])("the folder of %s: the command names it with ORBIT_BACKUP_DIR, nothing touched", (_label, folder, place) => {
    const built = folder.build();
    const elsewhere = scratchDir("backups-2028r");
    const env = place(built, elsewhere);
    writeFileSync(join(built.dir, ".orbit-restore-pending"), "restore in progress\n");
    const before = unchangedView(built.dir);
    const result = forward(built.dir, env);
    expectUnchanged(result, built.dir, before, { pulled: true });
    const command = `ORBIT_BACKUP_DIR=${elsewhere} ${RECOVER_LINE}`;
    expect(recoveryCommands(result.stdout)).toEqual([`recovery-command: ${command}`]);
    expect(result.stderr, "the command in the words too").toContain(command);
  });
});
