// #1988 / #2020 (audit C, finding O-F3), fix review: a break test.
//
// Aim: the fix marks the volume "known" at the take-over even when the resumed
// record's `database-volume=` line is EMPTY (`update_resume_volume_known=1`,
// install.sh update_read_earlier_records / update_take_over_record). Before the
// fix such a run had known=0, so update_roll_back's volume check (decision A)
// fell back to the engine outcome's `database-volume`. After it, known=1 with an
// empty value, so the check is skipped even though the apply run's outcome names
// a volume.
//
// Correct behaviour, by the finding and design: the fix must only ADD a line the
// rollback relies on; it must not make the rollback skip a check it made before.
// An empty line is "never learned" (design step 3: "when the volume is not known,
// take engine_outcome[database-volume]"), so a volume the apply run's outcome
// names and that is missing must still stop the rollback before `compose up`
// could create an empty one.

import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { callLines, update } from "./install-update-1987-fixture.mjs";
import { buildInterruptedTemplate, orbitLines, readRecord, stoppedFolder, writeRecord } from "./install-update-1988-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 3 });

beforeAll(buildInterruptedTemplate);

describe("a resumed record with an empty database-volume= line (#2020 O-F3 break)", () => {
  it("the rollback still checks the volume the apply run's outcome names, and stops when it is missing", () => {
    const folder = stoppedFolder();
    const volume = readRecord(folder)["database-volume"];
    expect(volume).toMatch(/_orbit-db-data$/u);
    writeRecord(folder, { "database-volume": "" });
    const outcome = `status=failed\nreason=failure\naction=retry\nmessage=The install engine failed.\ndatabase-volume=${volume}\n`;
    const result = update(folder.dir, { ORBIT_FINISH_ROLLBACK: "yes", FAKE_ENGINE_EXIT: "1", FAKE_ENGINE_OUTCOME: outcome, FAKE_VOLUME_GONE: "1" });
    expect(result.status).toBe(1);
    expect(orbitLines(result.stderr).join("\n")).toContain(`Orbit's database volume, ${volume}, is missing or could not be checked, and an empty one was not created`);
    expect(callLines(result).filter((line) => line.startsWith("docker volume create")), "no volume created").toEqual([]);
  });
});
