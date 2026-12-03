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

import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard } from "./process-budget.mjs";
import { baseEnvironment, installScript, makeFakeBin, scratchDir } from "./install-test-support.mjs";
import { updateEnv } from "./install-update-1987-fixture.mjs";
import { changesMade } from "./install-update-1988-fixture.mjs";
import {
  FOLDERS,
  GUARD,
  REPRESENTATIVE,
  applyRuns,
  buildTemplates,
  callLines,
  forwardRecords,
  forwardWrites,
  isAppStop,
  said,
  unchangedView,
} from "./update-forward-2028-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 4, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 6 });

beforeAll(buildTemplates);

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
function expectStoppedUntouched(racing, dir) {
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
  expect(Object.keys(unchangedView(dir)).filter((path) => /set-aside|files\//u.test(path)), "no file moved into a set-aside or files copy").toEqual([]);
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
