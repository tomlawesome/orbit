// #1990 (from the #2028 forward-run review, round 2): a forward run classifies
// the folder again under the deploy lock, before its first step. Two forward
// runs on one folder can both answer "forward"; if the first finishes before
// the second takes the lock, the second must see that nothing needs doing: it
// ends with a line saying so, changes nothing (no container stopped, no step
// record, no file moved) and exits 0. Written from the issue note alone,
// before the change; expected to fail until it is built.
//
// The race, with no real wait and no timer: the fake `ln` (the call that takes
// the lock, .orbit-engine.lock) first does what a finished forward run leaves
// (the earlier update's leftovers gone), then links as usual. The folder is
// the representative one (record-unusable): its signs are the garbled record
// and update-added.list; a finished run has moved both away.
//
// Choice made here: the line is pinned only as "nothing" and "to do" /
// "needs doing" (the note gives no exact wording).

import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard } from "./process-budget.mjs";
import { baseEnvironment, copyInstalledFolder, installScript, makeFakeBin, scratchDir } from "./install-test-support.mjs";
import { installed, updateEnv } from "./install-update-1987-fixture.mjs";
import { changesMade, readRecord, updateKilledAt, updateRecords } from "./install-update-1988-fixture.mjs";
import {
  FOLDERS,
  GUARD,
  REPRESENTATIVE,
  applyRuns,
  buildTemplates,
  callLines,
  clearStaleLock,
  garbled,
  isAppStart,
  forwardRecords,
  forwardWrites,
  isAppStop,
  said,
  unchangedView,
} from "./update-forward-2028-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 4, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 6 });

let committedTemplate;

/** The #2028 case 5 `committed` folder: the #1987 update killed before it writes `started`, then its backup removed. */
async function buildCommittedTemplate() {
  const dir = installed();
  const run = await updateKilledAt(dir, { FAKE_STATE_DIR: scratchDir("state-1990-gone"), FAKE_MV_HANG_RECORD_WRITE: "4" }, "hung-record-write");
  expect(run.signalSent, `the update was killed before writing \`started\`\n${run.stderr}`).toBe(true);
  clearStaleLock(dir);
  const records = updateRecords(dir);
  expect(records, "one update record left by the killed update").toHaveLength(1);
  const stamp = records[0].split("/")[0];
  committedTemplate = { dir, stamp };
}

beforeAll(async () => {
  await buildTemplates();
  await buildCommittedTemplate();
});

/**
 * A forward run (ORBIT_UPDATE_FORWARD=yes, no terminal) whose `ln` onto the deploy lock first removes `leftovers`
 * (absolute paths), once: the first run finished between this run's answer and its lock.
 */
function forwardRacing(dir, leftovers, alsoDo = "") {
  const binDir = makeFakeBin();
  const logDir = scratchDir("race-1990");
  const stateDir = scratchDir("race-state-1990");
  const lockTakes = join(stateDir, "lock-takes");
  writeFileSync(
    join(binDir, "ln"),
    `#!/bin/sh
for a in "$@"; do
  case "$a" in
    .orbit-engine.lock | */.orbit-engine.lock)
      printf 'take\\n' >> "${lockTakes}"
      if [ ! -e "${stateDir}/finished" ]; then
        : > "${stateDir}/finished"
        for path in ${leftovers.map((path) => `'${path}'`).join(" ")}; do /usr/bin/rm -rf -- "$path"; done
        ${alsoDo}
      fi ;;
  esac
done
exec /usr/bin/ln "$@"
`,
  );
  chmodSync(join(binDir, "ln"), 0o755);
  const result = failOnProcessDeadline(
    spawnSync("setsid", ["-w", "bash", installScript, "--plain", "--update"], {
      cwd: dir,
      encoding: "utf8",
      env: { ...baseEnvironment(binDir, logDir), ...updateEnv({ ORBIT_UPDATE_FORWARD: "yes", FAKE_MV_LOG: join(stateDir, "mv.jsonl") }) },
      ...processGuard(),
    }),
    { label: "forwardRacing" },
  );
  return { ...result, logDir, calls: existsSync(join(logDir, "calls.log")) ? readFileSync(join(logDir, "calls.log"), "utf8") : "", lockTakes, mvLog: join(stateDir, "mv.jsonl"), finished: existsSync(join(stateDir, "finished")) };
}

describe("install.sh --update, a forward run whose folder was finished by another run before it took the lock (#1990)", () => {
  it("ends with a nothing-to-do line, exit 0, changing nothing: no stop, no step record, no file moved", () => {
    const built = REPRESENTATIVE.build();
    const leftovers = [join(built.datedDir, "update-added.list"), built.recordPath];
    const racing = forwardRacing(built.dir, leftovers);
    expect(racing.finished, `the race happened: the leftovers went when the lock was taken\n${racing.stderr}`).toBe(true);
    // What the folder holds once the other run's finish is done: the folder before, less the leftovers.
    expect(racing.status, racing.stderr || racing.stdout).toBe(0);
    const lines = said(racing);
    expect(lines.filter((line) => /nothing/iu.test(line) && /(to do|needs doing)/iu.test(line)), `the nothing-to-do line in\n${lines.join("\n")}`).toHaveLength(1);
    expect(changesMade(racing), "no container started or stopped, no apply, backup or restore").toEqual([]);
    expect(callLines(racing).filter(isAppStop), "Orbit is not stopped").toEqual([]);
    expect(applyRuns(racing), "no apply run").toEqual([]);
    expect(forwardWrites(racing), "no step record written").toEqual([]);
    expect(forwardRecords(built.dir), "no forward record").toEqual([]);
    expect(Object.keys(unchangedView(built.dir)).filter((path) => /set-aside|files\//u.test(path)), "no file moved into a set-aside or files copy").toEqual([]);
    expect(said(racing).filter((line) => line.includes("is running. The unfinished update is closed")), "not the forward run's completion").toEqual([]);
  });
});

const CHANGED_LINE = "The folder changed while this run waited for the deploy lock, so the fresh install did not start; nothing was changed. Run the update again.";

/** The run stopped on the changed-folder sentence and touched nothing. */
function expectStoppedUntouched(racing, dir, { filesCopyStands = false } = {}) {
  expect(racing.finished, `the race happened\n${racing.stderr}`).toBe(true);
  expect(racing.status, racing.stderr || racing.stdout).not.toBe(0);
  const lines = said(racing);
  expect(lines.filter((line) => line.includes(CHANGED_LINE)), `the changed-folder line in\n${lines.join("\n")}`).toHaveLength(1);
  expect(changesMade(racing), "no container started or stopped, no apply, backup or restore").toEqual([]);
  expect(callLines(racing).filter(isAppStop), "Orbit is not stopped").toEqual([]);
  expect(applyRuns(racing), "no apply run").toEqual([]);
  expect(forwardWrites(racing), "no step record written").toEqual([]);
  expect(forwardRecords(dir), "no forward record").toEqual([]);
  expect(existsSync(racing.mvLog) ? readFileSync(racing.mvLog, "utf8").trim() : "", "no file moved").toBe("");
  // A committed folder already holds the previous files copy (files/); only a set-aside would be new.
  expect(Object.keys(unchangedView(dir)).filter((path) => (filesCopyStands ? /set-aside/u : /set-aside|files\//u).test(path)), "no file moved into a set-aside or files copy").toEqual([]);
}

describe("install.sh --update, a forward run whose folder became a different state before it took the lock (#1990)", () => {
  it("record-unusable that turns into guard-alone under the lock: stops with the changed-folder line, nothing changed", () => {
    const built = REPRESENTATIVE.build();
    const guardSource = join(FOLDERS.find((folder) => folder.id === "guard-alone").build().dir, GUARD);
    const leftovers = [join(built.datedDir, "update-added.list"), built.recordPath];
    // The other state: the leftovers gone and the forward guard standing, as a stopped rollback with its record removed.
    const racing = forwardRacing(built.dir, leftovers, `/usr/bin/cp -a -- '${guardSource}' '${join(built.dir, GUARD)}'`);
    expectStoppedUntouched(racing, built.dir);
  });

  it("record-unusable that turns into a refused shape (an unfinished restore) under the lock: stops with the changed-folder line, nothing changed", () => {
    const built = REPRESENTATIVE.build();
    // Nothing is removed: the folder keeps its signs and gains .orbit-restore-pending, which a forward run refuses.
    const racing = forwardRacing(built.dir, [], `printf 'restore in progress\\n' > '${join(built.dir, ".orbit-restore-pending")}'`);
    expectStoppedUntouched(racing, built.dir);
  });
});

const secretsSign = (dir) => readdirSync(dir).filter((name) => /^\.orbit-secrets\.orbit-rollback\.\d+$/u.test(name));

describe("install.sh --update, a forward run whose folder changed in what the person was shown, under the lock (#1990)", () => {
  it("the secrets folder swapped for exactly one staged copy under the lock: stops with the changed-folder line, the staged copy stays", () => {
    const built = REPRESENTATIVE.build();
    const secrets = join(built.dir, ".orbit-secrets");
    expect(existsSync(secrets), "secrets are present at consent").toBe(true);
    expect(secretsSign(built.dir), "no staged secrets copy at consent").toEqual([]);
    const copy = join(built.dir, ".orbit-secrets.orbit-rollback.424242");
    const racing = forwardRacing(built.dir, [], `/usr/bin/cp -a -- '${secrets}' '${copy}' && /usr/bin/rm -rf -- '${secrets}'`);
    expectStoppedUntouched(racing, built.dir);
    expect(secretsSign(built.dir), "the staged copy is still where it was").toEqual([basename(copy)]);
    expect(existsSync(copy), "the staged copy").toBe(true);
    expect(existsSync(secrets), "the secrets folder was not put back").toBe(false);
  });

  it("the record turned into a `committed` one whose backup is gone (the previous version must be put back): stops with the changed-folder line, not nothing-to-do", () => {
    const template = committedTemplate;
    const dir = copyInstalledFolder(template.dir);
    const datedDir = join(dir, "orbit-install-backups", template.stamp);
    const recordPath = join(datedDir, "update-record");
    const gone = readRecord({}, recordPath);
    const backup = join(dir, "backups", basename(gone.backup));
    rmSync(backup, { force: true });
    const goodRecord = readFileSync(recordPath, "utf8").replace(/^backup=.*$/mu, `backup=${backup}`);
    const folder = { dir, datedDir, recordPath };
    // At consent: the record garbled and update-added.list standing, as in the representative folder.
    garbled(folder);
    writeFileSync(join(datedDir, "update-added.list"), "", { mode: 0o600 });
    const good = join(scratchDir("good-record-1990"), "update-record");
    writeFileSync(good, goodRecord, { mode: 0o600 });
    const racing = forwardRacing(dir, [join(datedDir, "update-added.list")], `/usr/bin/cp -- '${good}' '${recordPath}'`);
    expectStoppedUntouched(racing, dir, { filesCopyStands: true });
    expect(said(racing).filter((line) => /nothing/iu.test(line) && /(to do|needs doing)/iu.test(line)), "not the nothing-to-do line").toEqual([]);
    expect(callLines(racing).filter(isAppStart), "the new version never started").toEqual([]);
  });

  it("the same no-way-back code but the record in the shown text is another one (a later dated folder): stops with the changed-folder line", () => {
    const built = REPRESENTATIVE.build();
    const other = join(dirname(built.datedDir), "29990101-000000");
    const racing = forwardRacing(built.dir, [], `/usr/bin/mv -- '${built.datedDir}' '${other}'`);
    expectStoppedUntouched(racing, built.dir);
    expect(existsSync(other), "the record folder stays where the other run put it").toBe(true);
  });
});

describe("install.sh --update, a forward run whose record vanished under the lock, leaving only a sign (#1990)", () => {
  it("no record, no staging entry, no guard, a staged copy standing: stops with the changed-folder line, the staged copy stays", () => {
    const built = REPRESENTATIVE.build();
    const copy = join(built.dir, ".env-orbit.orbit-rollback.1");
    const racing = forwardRacing(built.dir, [built.recordPath, join(built.datedDir, "update-added.list")], `/usr/bin/cp -a -- '${join(built.dir, ".env-orbit")}' '${copy}'`);
    expectStoppedUntouched(racing, built.dir);
    expect(said(racing).filter((line) => /nothing/iu.test(line) && /(to do|needs doing)/iu.test(line)), "not the nothing-to-do line").toEqual([]);
    expect(existsSync(copy), "the staged copy is where it was").toBe(true);
  });

  it("no record, no staged copy, a record-less dated folder holding update-added.list: stops with the changed-folder line", () => {
    const built = REPRESENTATIVE.build();
    const racing = forwardRacing(built.dir, [built.recordPath]);
    expectStoppedUntouched(racing, built.dir);
    expect(said(racing).filter((line) => /nothing/iu.test(line) && /(to do|needs doing)/iu.test(line)), "not the nothing-to-do line").toEqual([]);
    expect(existsSync(join(built.datedDir, "update-added.list")), "update-added.list stays").toBe(true);
  });
});

// #1990 L7: deploy_lock_take links a file to the lock's name. With a folder, or a link to one, there, the link used to
// land inside it and the run went on as if it held the lock.
describe("install.sh --update, a forward run when the lock's name is a folder, or a link to one (#1990 L7)", () => {
  const lockPlacedAs = {
    "a folder": (dir) => {
      mkdirSync(join(dir, ".orbit-engine.lock"), { mode: 0o700 });
      return join(dir, ".orbit-engine.lock");
    },
    "a link to a folder": (dir) => {
      const elsewhere = join(scratchDir("lock-folder-1990"), "lock-folder");
      mkdirSync(elsewhere, { mode: 0o700 });
      symlinkSync(elsewhere, join(dir, ".orbit-engine.lock"));
      return elsewhere;
    },
  };
  it.each(Object.keys(lockPlacedAs))("%s: the run stops without the lock, changes nothing, and the folder stays empty", (kind) => {
    const built = REPRESENTATIVE.build();
    const folder = lockPlacedAs[kind](built.dir);
    const racing = forwardRacing(built.dir, []);
    expect(racing.status, racing.stderr || racing.stdout).not.toBe(0);
    expect(readdirSync(folder), "nothing is left inside the folder").toEqual([]);
    expect(changesMade(racing), "no container started or stopped, no apply, backup or restore").toEqual([]);
    expect(forwardWrites(racing), "no step record written").toEqual([]);
    expect(forwardRecords(built.dir), "no forward record").toEqual([]);
  });
});
