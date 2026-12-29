import { chmodSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { makeFakeBin, scratchDir } from "./install-test-support.mjs";
import { buildInterruptedTemplate, callLines, stoppedFolder, updateDetached } from "./install-update-1988-fixture.mjs";

// #1990, item 16 (shell half): a resumed update hands the engine the zone the backup's time is to be shown in, beside
// the time itself. Written from the specification alone, before the change.
//
// Choices made here:
// - The offset is the one at the backup's time, not at the run's: a July and a January backup under one zone.

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 2, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 3 });

beforeAll(buildInterruptedTemplate);

const ZONE = "ORBIT_INSTALL_RESUME_BACKUP_ZONE";
const TAKEN = "ORBIT_INSTALL_RESUME_BACKUP_TAKEN";
const JULY = Date.UTC(2026, 6, 1, 12) / 1000;
const JANUARY = Date.UTC(2026, 0, 1, 12) / 1000;

/** What a resumed update's one plan run was passed for `name`: each `-e <name>=<value>`'s value. */
function passed(result, name) {
  const plans = callLines(result).filter((line) => line.startsWith("docker run ") && line.includes(" --plan"));
  expect(plans, `one plan run\n${result.stderr}`).toHaveLength(1);
  return [...plans[0].matchAll(new RegExp(` -e ${name}(?:=(\\S*))?(?= )`, "gu"))].map((match) => match[1]);
}
function resumed(seconds, env, prepare = () => ({})) {
  const folder = stoppedFolder();
  utimesSync(folder.backup, seconds, seconds);
  return updateDetached(folder.dir, { ...env, ...prepare(folder) }, ["--plan"]);
}

describe("install.sh --update, a resumed update: the zone of its backup's time (#1990)", () => {
  it.each([
    ["Asia/Kolkata", JULY, "+0530"],
    ["Europe/Berlin", JULY, "+0200"],
    ["Europe/Berlin", JANUARY, "+0100"],
    ["America/New_York", JANUARY, "-0500"],
  ])("%s, a backup taken at %i: the plan run is passed %s", (zone, seconds, offset) => {
    const result = resumed(seconds, { TZ: zone });
    expect(result.status, result.stderr).toBe(0);
    expect(passed(result, TAKEN)).toEqual([String(seconds)]);
    expect(passed(result, ZONE)).toEqual([offset]);
  });

  it("the backup's time cannot be read: no zone is passed (control)", () => {
    const result = resumed(JULY, { TZ: "Asia/Kolkata" }, (folder) => {
      // A `stat` first on PATH that cannot tell the backup's time; every other call is the real one.
      const bin = scratchDir("bin-1990");
      writeFileSync(join(bin, "stat"), `#!/usr/bin/env bash\ncase "$*" in "-c %Y -- ${folder.backup}") exit 1 ;; esac\nexec /usr/bin/stat "$@"\n`);
      chmodSync(join(bin, "stat"), 0o755);
      return { PATH: `${bin}:${makeFakeBin()}:${process.env.PATH}` };
    });
    expect(passed(result, TAKEN), "the time could not be read").toEqual(["0"]);
    expect(passed(result, ZONE)).toEqual([]);
  });
});
