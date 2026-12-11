import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import {
  composeUpCalls,
  makeFixture,
  runRepair,
  runRepairBetweenPlanAndExecute,
  scratchDir,
  stderrLines,
} from "./repair-test-harness.mjs";

// #2102 (audit G): recreate-services must prove, as start-services does (#2054),
// that the app container was made from the image ORBIT_IMAGE names, before the
// lock and before any compose call; otherwise a moved-folder repair would
// recreate the app on another version and run its migrations with no backup.
// Written from the ruling alone. Repair guarantee 40: repair never changes
// which image a container runs.

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const EXECUTE = ["--execute", "--safe-only"];
const REFUSAL_FRAME = "Orbit repair: recreate-services refused, nothing was changed: ";
// start-services' image refusal words (scripts/repair.sh, do_start_services).
const IMAGE_WORDS =
  "the app container was not made from the image ORBIT_IMAGE in .env-orbit names, or repair could not compare the two; a start would switch Orbit to another version, so update instead";
const REFUSAL = `${REFUSAL_FRAME}${IMAGE_WORDS}.`;
const EXECUTE_REFUSED = "execute action=recreate-services resolves=folder-moved result=failed";
const EXECUTE_DONE = "execute action=recreate-services resolves=folder-moved result=done";

// A folder-moved world: the containers' folder label names a folder that is gone.
function movedDocker() {
  const scratch = scratchDir();
  const labelsPath = join(scratch, "labels");
  writeFileSync(labelsPath, `${join(scratch, "old-orbit-folder")}\n`);
  return { workingDirLabelsPath: labelsPath };
}
const refusalLines = (result) => stderrLines(result).filter((line) => line.startsWith(REFUSAL_FRAME));

describe("#2102: recreate-services proves the app container's image before it recreates", () => {
  it("the app container's image differs from ORBIT_IMAGE's: refused with start-services' words, no compose up", async () => {
    const targetDir = makeFixture();
    let planned = false;
    const result = await runRepairBetweenPlanAndExecute(
      targetDir,
      EXECUTE,
      { db: "running", app: "running", docker: movedDocker() },
      ({ stateDir }) => {
        writeFileSync(join(stateDir, "app-image-id"), `sha256:${"2".repeat(64)}\n`);
        planned = true;
      },
    );

    expect(planned).toBe(true);
    expect(result.stdout).toContain("plan action=recreate-services resolves=folder-moved");
    expect(refusalLines(result)).toEqual([REFUSAL]);
    expect(result.stdout).toContain(EXECUTE_REFUSED);
    expect(composeUpCalls(result)).toEqual([]);
    expect(result.status).toBe(4);
  });

  it("the proof cannot be made (docker image inspect fails): refused the same way, no compose up", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, EXECUTE, {
      db: "running",
      app: "running",
      docker: { ...movedDocker(), imageInspect: { present: false } },
    });

    expect(refusalLines(result)).toEqual([REFUSAL]);
    expect(result.stdout).toContain(EXECUTE_REFUSED);
    expect(composeUpCalls(result)).toEqual([]);
    expect(result.status).toBe(4);
  });

  it("the image matches: recreate runs as before, with one force-recreate up", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, EXECUTE, { db: "running", app: "running", docker: movedDocker() });

    expect(refusalLines(result)).toEqual([]);
    expect(result.stdout).toContain(EXECUTE_DONE);
    const ups = composeUpCalls(result);
    expect(ups).toHaveLength(1);
    expect(ups[0]).toMatch(/ up -d --no-build --force-recreate$/u);
    expect(result.status).toBe(0);
  });
});
